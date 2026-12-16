// ノードの書き込み: 作成・変更（propose_mutation）・保管・復元・完全に消す・保護・まとめて移す。
import {
  ArchiveNodeInput,
  CreateNodeInput,
  CreateQuickTodoInput,
  humanAssigneeTag,
  isUlid,
  LIMITS,
  PurgeNodeRequest,
  RestoreNodeRequest,
  SetProtectedRequest,
  MutateNodeRequest,
  ProposeMutationInput,
  MOVE_MAX_WRITES,
  MoveNodeRequest,
  type MoveNodeResponse,
  type MovePlan,
  type MoveWarning,
  sponsorOf,
  humanSlugOf,
  HUMAN_ASSIGNEE_TAG,
  QUICK_MEMO_TAG,
  TagSchema,
  validateNodePath,
  expandTemplate,
  isTemplate,
  templateValues,
  TEMPLATE_TAG,
  type PurgeNodeResponse,
  type PurgePlan,
  type NodeStatus,
  type NodeWithBody,
  type Principal,
  type Revision,
  type RevisionSnapshot,
  type TaskLease,
} from '@synapstor/shared'
import { z } from 'zod'
import { forbidden, notFound, parseInput, validationFailed } from '../errors.js'
import type { GovernanceDecision } from '../governance.js'
import { isEntryPath, movedPath, moveOrder, rewriteForMove } from '../move.js'
import { applyOps, FILE_OPS } from '../ops.js'
import { resolveTldr } from '../tldr.js'
import type { CreateNodeOptions, MutationOutcome, WriteOptions } from '../types.js'
import { nowIso, sourceOf, kindOf, type CoreKernel } from '../kernel.js'
import { decide, guardUnique, assertWritable, assertPathFree, conflict, validateSnapshot, commit, reindex, log, idempotent } from '../write-kernel.js'
import { resolveNode } from '../resolve.js'
import {
  assertPrincipal,
  toMeta,
  toSummary,
  snapshotOf,
  reposFrom,
  pathTaken,
  hasRepoTag,
  addMs,
  relationsFrom,
  sameSnapshot,
  pickDefined,
} from '../helpers.js'
import { withNearDuplicates } from './similar.js'
import { isOwner } from './users.js'
import { resolveLeaseSession } from './leases.js'

/** propose_mutation の入力。REST（reason 任意）と MCP（reason 必須）の両方を受ける。 */
export type MutationInput = z.input<typeof ProposeMutationInput> | (z.input<typeof MutateNodeRequest> & { ref: string })

/**
 * 人の一括の書き込み（共有の取り込み、decisions §26）の間だけ、レート制限を数えない。
 * レート制限は暴走したエージェントを止めるためのもので、人が計画を確かめてから流す取り込みの
 * 数百件を 30 回/分で止めると、取り込みが途中で失敗するだけになるため。work は同期で書く
 * （await を挟むと、その間に来た別の書き込みまで制限の外に出てしまう）。
 */
export function bulkWrite<T>(k: CoreKernel, principal: Principal, work: () => T): T {
  if (principal.role !== 'human') throw forbidden('一括の書き込みは人だけができます', 'Import is done by a human in the web UI or with the CLI.')
  k.bulkDepth++
  try {
    return work()
  } finally {
    k.bulkDepth--
  }
}

/**
 * エージェントが新たにノードを置けないパスを断る。作成（create_node）と、propose_mutation の move で
 * パスが変わるときの両方から呼ぶ。以前は作成にしか検査が無く、自分のノードを作ってから move すれば
 * 承認なしで /ops に置けた（作成者のノードへの変更はガバナンスで直接反映になるため）。
 *
 * - /ops 配下はチーム共通の規則置き場（decisions §7, §30）。空いているパスに置かれると、他のエージェントが
 *   規則として読んでしまう。単一ユーザーでも、注入を受けた 1 体が置いた規則を他のエージェントが読む。
 * - /users/<x>/ は人ごとの個人パス（§30）。別の人の配下のエージェントが置くと、その人の好みや取り決めに見せかけられる。
 *
 * - /manual 配下は製品が配るマニュアル（decisions §44）。同期だけが書き、エージェントが紛れ込ませたノードが
 *   公式の説明に見えないようにする。こちらは単一利用でも常に効かせる（持ち主の判定が要らないため）。
 *
 * /ops と /users はマルチユーザー環境（users 台帳があるか sponsor 付きの接続）でだけ効かせる。台帳の無い素の単一利用では
 * 所有者を判定できないため（以前の /ops の条件と同じ）。人は Web でいつでも作成・移動できる。
 */
function assertAgentMayPlaceAt(k: CoreKernel, principal: Principal, path: string): void {
  if (principal.role === 'human') return
  if (path === '/manual' || path.startsWith('/manual/')) {
    throw forbidden(
      'エージェントは /manual 配下にノードを置けません',
      'Nodes under /manual are the product manual, written only by `synapstor manual sync`. Write your notes elsewhere, or propose_mutation on an existing manual node.',
    )
  }
  if (principal.sponsor == null && k.repos.users.list().length === 0) return
  if (path === '/ops' || path.startsWith('/ops/')) {
    throw forbidden(
      'エージェントは /ops 配下にノードを置けません',
      'Nodes under /ops are team-wide rules and must be created or moved there by a human. Ask a human to do it, or propose_mutation on an existing /ops node.',
    )
  }
  const personal = /^\/users\/([^/]+)(?:\/|$)/.exec(path)
  if (personal && personal[1] !== humanSlugOf(principal.sponsor ?? null)) {
    throw forbidden(
      'エージェントはほかの人の個人パスにノードを置けません',
      `/users/${personal[1]}/ belongs to another person. Use your owner's personal path or a shared path instead.`,
    )
  }
}

type CreateNodeFields = z.infer<typeof CreateNodeInput> & { path: string; kind: string; tldr: string; body: string }

/**
 * from_template を雛形の中身で埋め、path / kind / tldr / body がそろった入力にする（decisions §59）。
 * 渡された項目が勝つ（タグも、渡せば雛形のタグは使わない）。雛形の読み取りに権限は要らない
 * （読めるノードを写すだけで、写した先は書き手のノードとしてふつうのガバナンスを通る）。
 */
function completeCreateInput(k: CoreKernel, parsed: z.infer<typeof CreateNodeInput>): CreateNodeFields {
  let filled = parsed
  if (parsed.from_template !== undefined) {
    const source = resolveNode(k, parsed.from_template)
    if (source.status === 'archived' || !isTemplate(source.tags)) {
      throw validationFailed(
        `${source.path} はテンプレートではありません`,
        [{ path: 'from_template', message: `${source.path} has no ${TEMPLATE_TAG} tag` }],
        `Only nodes tagged ${TEMPLATE_TAG} can be copied. Find them with search_index tags=["${TEMPLATE_TAG}"], or add the tag to ${source.path} first.`,
      )
    }
    const expanded = expandTemplate(source, templateValues(new Date(nowIso(k))))
    filled = {
      ...parsed,
      path: parsed.path ?? expanded.path,
      kind: parsed.kind ?? expanded.kind,
      tldr: parsed.tldr ?? expanded.tldr,
      body: parsed.body ?? expanded.body,
      title: parsed.title ?? expanded.title,
      tags: parsed.tags ?? expanded.tags,
    }
  }
  const missing = (['path', 'kind', 'tldr', 'body'] as const).filter((key) => filled[key] === undefined)
  if (missing.length > 0) {
    throw validationFailed(
      `${missing.join(', ')} が要ります`,
      missing.map((key) => ({ path: key, message: parsed.from_template !== undefined && key === 'path' ? 'the template has no template-path mark' : 'required' })),
      parsed.from_template !== undefined
        ? 'Pass path explicitly (the template body has no <!-- template-path: ... --> line).'
        : `Pass ${missing.join(', ')}, or from_template with a node tagged ${TEMPLATE_TAG}.`,
    )
  }
  return filled as CreateNodeFields
}

export function createNode(k: CoreKernel, principal: Principal, input: z.input<typeof CreateNodeInput>, options: CreateNodeOptions = {}): MutationOutcome {
  assertPrincipal(principal)
  const parsed = completeCreateInput(k, parseInput(CreateNodeInput, input, 'create_node'))
  if (options.protected && principal.role !== 'human') {
    throw forbidden('protected を立てられるのは人だけです', 'Create the node without protected; a human can protect it later.')
  }
  if (options.allowReservedPath !== true) assertAgentMayPlaceAt(k, principal, parsed.path)
  const outcome = idempotent(k, principal, 'create_node', parsed.idempotency_key, { ...parsed }, () => {
    const repos = reposFrom(parsed.repos, undefined)
    // repos は report_status の報告をどの project に寄せるかを決めるので、エージェントは作成時に付けられない
    // （先に付けたもの勝ちで、人の project に来るはずの報告を横取りできてしまうため）。作ってから
    // propose_mutation で足せば、人の承認を経て効く。自動作成（設定で人が有効にしたもの）だけは例外
    // 0007 より前の書きかた（`repo:` タグ）も照合に使うので、同じ扱いにする
    if ((repos || hasRepoTag(parsed.tags)) && principal.role !== 'human' && options.allowAgentRepos !== true) {
      throw forbidden(
        'エージェントは作成時に repos を付けられません',
        'Create the node without repos (or repo: tags), then add them with propose_mutation (a human approves repo changes).',
      )
    }
    const snapshot: RevisionSnapshot = {
      path: parsed.path,
      kind: parsed.kind,
      tldr: parsed.tldr.trim(),
      tags: parsed.tags ?? [],
      status: parsed.status ?? 'draft',
      relations: relationsFrom(parsed, {}),
      protected: options.protected === true,
      body: parsed.body,
      ...(parsed.title !== undefined && parsed.title.trim() !== '' ? { title: parsed.title.trim() } : {}),
      ...(repos ? { repos } : {}),
    }
    const warnings = validateSnapshot(k, snapshot, null)
    // claim の検査は書く前に済ませる（ノードだけできて担当が付かない、という半端な結果を残さないため）
    if ((parsed.claim === true || parsed.lease_minutes !== undefined) && snapshot.kind !== 'task') {
      throw validationFailed('claim は task にだけ使えます', [{ path: 'claim', message: `kind is ${snapshot.kind}` }], 'Omit claim / lease_minutes, or create a node of kind task.')
    }
    const claimSession = parsed.claim === true ? resolveLeaseSession(k, principal, undefined, options.host) : null
    const existing = k.repos.nodes.findByPath(snapshot.path)
    if (existing) throw pathTaken(snapshot.path, existing, 'path')
    const kind = kindOf(k, snapshot.kind)
    const decision = k.governance.decide({ principal, change: 'create', current: null, next: snapshot, kindGovernance: kind.governanceDefault })
    if (options.id !== undefined && (!isUlid(options.id) || k.repos.nodes.findById(options.id))) {
      throw validationFailed('id が使えません', [{ path: 'id', message: 'not a ULID, or already used' }], 'Let the server assign the id.')
    }
    const nodeId = options.id ?? k.newId()
    const now = nowIso(k)
    const sponsor = sponsorOf(principal)
    const revision: Revision = {
      ...snapshot,
      id: k.newId(),
      node_id: nodeId,
      rev: 1,
      parent_revision_id: null,
      state: 'applied',
      author: principal.actor,
      sponsor,
      source: sourceOf(principal, options),
      message: claimSession ? `create_node: created and claimed by ${principal.actor} (session ${claimSession.id})` : (options.message ?? null),
      idempotency_key: parsed.idempotency_key ?? null,
      created_at: now,
    }
    const head: NodeWithBody = {
      ...snapshot,
      id: nodeId,
      rev: 1,
      head_revision_id: revision.id,
      author: principal.actor,
      created_by: principal.actor,
      sponsor,
      created_at: now,
      updated_at: now,
    }
    // 版と head は循環参照（外部キーは遅延検査）なので、どちらを先に入れてもコミット時に揃っていればよい
    guardUnique(k, head, 'path', () => k.repos.nodes.insertHead(head))
    k.repos.revisions.insert(revision)
    reindex(k, head)
    let lease: TaskLease | undefined
    if (claimSession) {
      // 作ったばかりのノードにリースは無いので必ず取れる。同じトランザクションなので、作成と取得の間に割り込まれない
      const leaseMs = (parsed.lease_minutes ?? LIMITS.leaseMinutesDefault) * 60_000
      k.repos.leases.claim({ nodeId, sessionId: claimSession.id, actor: principal.actor, leaseMs, now, expiresAt: addMs(now, leaseMs) })
      lease = k.repos.leases.find(nodeId, now) ?? undefined
    }
    log(k, 'created', head, revision.id, principal.actor, { kind: head.kind, ...(claimSession ? { lease: 'claimed', session_id: claimSession.id } : {}) })
    return {
      outcome: 'applied',
      node: toMeta(head),
      revision: toSummary(revision),
      governance: decision,
      warnings,
      replayed: false,
      ...(lease ? { lease } : {}),
    }
  })
  return withNearDuplicates(k, principal, outcome)
}

/**
 * ダッシュボードから素早く ToDo（クイックメモ）を作成する。
 * パスは `/tasks/inbox/YYYYMMDD-<slug>` に配置し、タグに `state:todo` と `quick-memo` を付与する。
 */
export function createQuickTodo(k: CoreKernel, principal: Principal, input: z.input<typeof CreateQuickTodoInput>): MutationOutcome {
  assertPrincipal(principal)
  const parsed = parseInput(CreateQuickTodoInput, input, 'create_quick_todo')
  const lines = parsed.text.split('\n')
  const title = (lines[0]?.trim() ?? '').slice(0, LIMITS.titleMaxChars)
  const rest = lines.slice(1).join('\n').trim()
  const body = rest ? `# ${title}\n\n${rest}\n` : `# ${title}\n`
  const dateStr = nowIso(k).slice(0, 10).replace(/-/g, '')
  const rawSlug = title.toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30)
  const slug = rawSlug || k.newId().slice(-8).toLowerCase()
  let path = `/tasks/inbox/${dateStr}-${slug}`
  if (validateNodePath(path) !== null || k.repos.nodes.findByPath(path)) {
    path = `/tasks/inbox/${dateStr}-${k.newId().slice(-8).toLowerCase()}`
  }
  const tags = ['state:todo', QUICK_MEMO_TAG]
  if (parsed.prio) tags.push(`prio:${parsed.prio}`)
  if (parsed.assignee) {
    const tag = humanAssigneeTag(parsed.assignee)
    if (!TagSchema.safeParse(tag).success) {
      throw validationFailed('assignee が不正です', [{ path: 'assignee', message: 'must be "human", "human:<name>", or "<name>"' }])
    }
    tags.push(tag)
  } else if (parsed.for_human) {
    tags.push(HUMAN_ASSIGNEE_TAG)
  }

  return createNode(k, principal, {
    path,
    kind: 'task',
    title,
    tldr: title.slice(0, LIMITS.tldrMaxChars),
    tags,
    status: 'draft',
    body,
  })
}

export function proposeMutation(k: CoreKernel, principal: Principal, input: MutationInput, options: WriteOptions = {}): MutationOutcome {
  assertPrincipal(principal)
  // エージェントには理由を必須にする（人のレビューで「なぜ」が要るため）。Web の人は省略してよい
  const parsed =
    principal.role === 'agent'
      ? parseInput(ProposeMutationInput, input, 'propose_mutation')
      : parseInput(MutateNodeRequest.extend({ ref: ProposeMutationInput.shape.ref }), input, 'propose_mutation')

  return idempotent(k, principal, 'propose_mutation', parsed.idempotency_key, { ...parsed }, () => {
    const node = resolveNode(k, parsed.ref)
    assertWritable(node)
    if (parsed.base_rev !== node.rev) throw conflict(k, node, parsed.base_rev)

    const ops = applyOps(node.body, node.path, parsed.ops ?? [], k.analyzer, (id) => {
      const file = k.repos.files.findById(id)
      return file && file.status !== 'purged' ? file : null
    })
    if (ops.issues.length > 0) throw validationFailed('ops を当てられません', ops.issues)

    // 本文の変更が添付の付け替え・外すだけなら要約は変わらないので、tldr の出し直しを求めない（decisions §40）
    const onlyFileOps = (parsed.ops ?? []).length > 0 && (parsed.ops ?? []).every((op) => FILE_OPS.has(op.op) || op.op === 'move')
    const tldr = resolveTldr({
      previousTldr: node.tldr,
      previousBody: node.body,
      nextBody: ops.body,
      tldr: parsed.tldr,
      ack: parsed.tldr_unchanged_ack === true || onlyFileOps,
      analyzer: k.analyzer,
    })
    const title = parsed.title === undefined ? node.title : parsed.title.trim() === '' ? undefined : parsed.title.trim()
    const repos = reposFrom(parsed.repos, node.repos)
    const snapshot: RevisionSnapshot = {
      path: ops.path,
      kind: node.kind,
      tldr,
      tags: parsed.tags ?? node.tags,
      status: parsed.status ?? node.status,
      relations: relationsFrom(parsed, node.relations),
      protected: node.protected,
      body: ops.body,
      ...(title !== undefined ? { title } : {}),
      ...(repos ? { repos } : {}),
    }
    if (sameSnapshot(snapshot, node)) {
      throw validationFailed('変更がありません', [{ path: '(root)', message: 'nothing to change' }], 'Send at least one op or a changed field.')
    }
    const warnings = validateSnapshot(k, snapshot, node.id, node)
    // 添付の参照がコードの中・裸の URL に残ると、外したつもりでも索引（node_files）に残る。Web と同じく残数を知らせる
    for (const file of ops.files) {
      if (file.remaining > 0) {
        warnings.push({ severity: 'warning', message: `${file.op}: ${file.remaining} reference(s) to ${file.file_id} left inside code or bare URLs (still linked)` })
      }
    }
    if (snapshot.path !== node.path) {
      assertAgentMayPlaceAt(k, principal, snapshot.path)
      assertPathFree(k, snapshot.path, node.id)
    }

    const decision = decide(k, principal, 'mutate', node, snapshot)
    return commit(k, { principal, node, snapshot, decision, warnings, message: parsed.reason ?? null, options, key: parsed.idempotency_key })
  })
}

export function archiveNode(k: CoreKernel, principal: Principal, input: z.input<typeof ArchiveNodeInput>, options: WriteOptions = {}): MutationOutcome {
  assertPrincipal(principal)
  const parsed = parseInput(ArchiveNodeInput, input, 'archive_node')
  return idempotent(k, principal, 'archive_node', parsed.idempotency_key, { ...parsed }, () => {
    const node = resolveNode(k, parsed.ref)
    assertWritable(node)
    if (parsed.base_rev !== node.rev) throw conflict(k, node, parsed.base_rev)
    const snapshot: RevisionSnapshot = { ...snapshotOf(node), status: 'archived' }
    const decision = decide(k, principal, 'archive', node, snapshot)
    return commit(k, { principal, node, snapshot, decision, warnings: [], message: parsed.reason, options, key: parsed.idempotency_key })
  })
}

/**
 * 保管済みのノードを、保管の直前の状態（status）に戻す。人だけ（Web のみ）。
 *
 * 保管は「消す」操作なので、取り消しも版として積む（保管の版は消さない）。こうすると履歴には
 * 「誰が消し、誰が戻したか」が両方残る。エージェントに出さないのは、承認・却下と同じく、
 * エージェントの判断で消されたものを戻すかどうかは人が決めることだから（decisions §7）。
 * パスが別のノードに使われていれば戻せない（パスは生きたノードで一意）。
 */
export function restoreNode(k: CoreKernel, principal: Principal, id: string, request: z.input<typeof RestoreNodeRequest>): MutationOutcome {
  assertPrincipal(principal)
  if (principal.role !== 'human') {
    throw forbidden('保管済みのノードを戻せるのは人だけです', 'Ask a human to restore it in the web UI, or create a new node.')
  }
  const parsed = parseInput(RestoreNodeRequest, request, 'restore')
  k.limiter?.take(principal.actor)
  return k.repos.transaction(() => {
    const node = k.repos.nodes.findById(id)
    if (!node) throw notFound('ノード', id, [])
    if (node.status !== 'archived') {
      throw validationFailed(`${node.path} は保管済みではありません`, [{ path: 'status', message: `status is ${node.status}` }], 'Only archived nodes can be restored.')
    }
    if (parsed.base_rev !== node.rev) throw conflict(k, node, parsed.base_rev)
    const before = k.repos.revisions.findById(node.head_revision_id)
    const parent = before?.parent_revision_id ? k.repos.revisions.findById(before.parent_revision_id) : null
    const status: NodeStatus = parent && parent.status !== 'archived' ? parent.status : 'active'
    assertPathFree(k, node.path, node.id)
    const snapshot: RevisionSnapshot = { ...snapshotOf(node), status }
    const warnings = validateSnapshot(k, snapshot, node.id, node)
    const decision: GovernanceDecision = { action: 'apply', reason: 'human restore' }
    return commit(k, { principal, node, snapshot, decision, warnings, message: parsed.reason, options: {}, key: undefined })
  })
}

/**
 * 完全に消す（POST /api/nodes/:id/purge、decisions §35、0020_purge.sql）。人の Web とチームのオーナーだけ。
 *
 * §6・§23 の「物理削除はしない」の、この 1 つの操作だけの例外。消せるのは引退（deprecated）と保管済み（archived）だけで、
 * 現役・下書きは先に引退か削除をさせる（いきなり消せると、取り違えたときに戻す道が無い）。
 * 生きたノードが関係・本文のリンクで指していれば断る（警告で通さない。消したあとでは相手のリンクを直す手がかりも消えるため）。
 * 消したことは中身を持たない墓標（purge_log）に残し、消したパスを引かれたら誰が・いつ・なぜ消したかを伝える。
 *
 * 秘密の除去の手段ではない（§32）。バックアップ・書き出したファイル・ミラーの写しの履歴・エージェントの手元と、
 * ほかのノードの版の本文に書かれた文字は残る。
 */
export function purgeNode(k: CoreKernel, principal: Principal, id: string, request: z.input<typeof PurgeNodeRequest>): PurgeNodeResponse {
  assertPrincipal(principal)
  if (principal.role !== 'human' || !isOwner(k, principal)) {
    throw forbidden('完全に消せるのはチームのオーナーだけです', 'Ask a team owner to purge it in the web UI. Agents cannot purge nodes; retire (status deprecated) or archive instead.')
  }
  const parsed = parseInput(PurgeNodeRequest, request, 'purge')
  k.limiter?.take(principal.actor)
  return k.repos.transaction((repos) => {
    const node = repos.nodes.findById(id)
    if (!node) throw notFound('ノード', id, [])
    if (parsed.base_rev !== node.rev) throw conflict(k, node, parsed.base_rev)
    if (!parsed.dry_run && parsed.confirm_path !== node.path) {
      throw validationFailed('確認のパスがノードのパスと違います', [{ path: 'confirm_path', message: 'must equal the node path' }], `Type the node path exactly: ${node.path}`)
    }
    const reason = parsed.reason?.trim() ?? ''
    if (!parsed.dry_run && !reason) {
      throw validationFailed('理由を書いてください', [{ path: 'reason', message: 'required' }], 'Give a reason; it is kept in the purge log.')
    }
    const blockers = repos.purges.blockers(node.id, node.path)
    if (node.status !== 'deprecated' && node.status !== 'archived') {
      blockers.unshift({ kind: 'status', message: '完全に消せるのは引退・保管済みのノードだけです。先に引退にするか削除してください' })
    }
    const counts = repos.purges.counts(node.id)
    const plan: PurgePlan = {
      node: pickDefined({ id: node.id, path: node.path, title: node.title, kind: node.kind, status: node.status, rev: node.rev }),
      ...counts,
      blockers,
    }
    if (parsed.dry_run) return { dry_run: true, plan }
    if (blockers.length > 0) {
      throw validationFailed(
        `${node.path} は完全に消せません: ${blockers.map((b) => b.message).join('、')}`,
        blockers.map((b) => ({ path: b.kind, message: b.message })),
        'Remove the links and relations from the live nodes first (or retire / archive them), then try again.',
      )
    }
    const record = repos.purges.purge({
      node_id: node.id,
      path: node.path,
      ...(node.title !== undefined ? { title: node.title } : {}),
      kind: node.kind,
      status_before: node.status as 'deprecated' | 'archived',
      revisions: counts.revisions,
      purged_by: principal.actor,
      reason,
      purged_at: nowIso(k),
    })
    return { dry_run: false, plan, record }
  })
}

/**
 * 既にあるノードの protected を立てる・外す。人だけ（Web のみ。REST は Cookie に限る）。
 *
 * nodes を直接 UPDATE せず、protected だけを変えた applied の版を積んで head を進める。提案は作った時点の
 * `protected` をスナップショットに持ち、承認はそのスナップショットをそのまま head に書くので、head を
 * 進めずに旗だけ書き換えると、保護する前に出ていた提案を承認したときに保護が黙って外れる。版を積めば
 * head_revision_id が変わり、reviewProposal の土台の照合で古い提案は conflicted になる。
 * 既に頼まれた状態なら版を積まない（中身の無い版で、待っている提案を無駄に衝突させないため）。
 * エージェントに出さないのは、保護が「エージェントの変更を人の承認の下に置く」ためのものだから（decisions §7）。
 */
export function setProtected(k: CoreKernel, principal: Principal, id: string, request: z.input<typeof SetProtectedRequest>): MutationOutcome {
  assertPrincipal(principal)
  if (principal.role !== 'human') {
    throw forbidden('保護を立てる・外すのは人だけです', 'Ask a human to protect or unprotect this node in the web UI.')
  }
  const parsed = parseInput(SetProtectedRequest, request, 'protect')
  k.limiter?.take(principal.actor)
  return k.repos.transaction(() => {
    const node = k.repos.nodes.findById(id)
    if (!node) throw notFound('ノード', id, [])
    assertWritable(node)
    if (parsed.base_rev !== node.rev) throw conflict(k, node, parsed.base_rev)
    if (node.protected === parsed.protected) {
      const head = k.repos.revisions.findById(node.head_revision_id)
      if (!head) throw new Error(`ノード ${node.id} の head の版 ${node.head_revision_id} がありません`)
      const reason = parsed.protected ? 'already protected' : 'already unprotected'
      return { outcome: 'applied', node: toMeta(node), revision: toSummary(head), governance: { action: 'apply', reason }, warnings: [], replayed: false }
    }
    const snapshot: RevisionSnapshot = { ...snapshotOf(node), protected: parsed.protected }
    const decision: GovernanceDecision = { action: 'apply', reason: parsed.protected ? 'human protect' : 'human unprotect' }
    return commit(k, { principal, node, snapshot, decision, warnings: [], message: parsed.reason ?? null, options: {}, key: undefined })
  })
}

/**
 * 人が Web でノードを移す（decisions §31）。下のノードもまとめて移し、移したノードを指すリンクを書き換えられる。
 * エージェントには出さない（MCP は従来の propose_mutation の move。ほかの人のノードの本文までまとめて書き換える操作は、
 * プロンプトインジェクションに乗ったエージェントに渡すと被害が大きいため）。
 *
 * 全部を 1 トランザクションで書く（途中で止まって半分だけ移った木や、リンクだけ古いままのノードを残さない）。
 * そのぶん書く版の数を MOVE_MAX_WRITES で絞る（書き手は 1 プロセスで、その間は MCP も Web も待たされる）。
 * レート制限は bulkWrite で数えない（30 回/分で 31 件目に全体が巻き戻るだけになるため）。
 */
export function moveNode(k: CoreKernel, principal: Principal, ref: string, request: z.input<typeof MoveNodeRequest>): MoveNodeResponse {
  assertPrincipal(principal)
  if (principal.role !== 'human') {
    throw forbidden('まとめて移す操作は人だけができます', 'Move one node with propose_mutation (op move, new_path).')
  }
  const parsed = parseInput(MoveNodeRequest, request, 'move_node')
  return k.repos.transaction(() => {
    const root = resolveNode(k, ref)
    assertWritable(root)
    if (parsed.base_rev !== root.rev) throw conflict(k, root, parsed.base_rev)
    const from = root.path
    const to = parsed.new_path
    if (to === from) throw validationFailed('移動先が今のパスと同じです', [{ path: 'new_path', message: 'same as the current path' }], 'Choose another new_path.')
    const withChildren = parsed.with_children ?? true
    if (withChildren && to.startsWith(`${from}/`)) {
      throw validationFailed('自分の下へは移せません', [{ path: 'new_path', message: 'new_path is under the node itself' }], 'Move it elsewhere, or uncheck with_children.')
    }
    const under = k.repos.nodes.listLiveUnder(from, MOVE_MAX_WRITES)
    const children = withChildren ? under : []
    const plan: MovePlan = { from, to, moves: [], rewrites: [], blocked: [], warnings: [], too_many: under.length > MOVE_MAX_WRITES && withChildren, children_left: withChildren ? 0 : under.length }

    const moving = [root, ...children]
    const moved = new Map(moving.map((node) => [node.path, movedPath(node.path, from, to)]))
    const movedIds = new Set(moving.map((node) => node.id))
    const issues: Array<{ path: string; message: string }> = []
    for (const node of moving) {
      const next = moved.get(node.path)!
      // 下のノードは prefix を付け替えるので、長さ・段の上限をここで初めて超えうる
      const problem = validateNodePath(next)
      if (problem) issues.push({ path: 'new_path', message: `${node.path} → ${next}: ${problem}` })
      const existing = k.repos.nodes.findByPath(next)
      if (existing && !movedIds.has(existing.id)) plan.blocked.push({ from: node.path, to: next, existing_id: existing.id })
    }
    if (issues.length > 0) throw validationFailed('移した後のパスが規則に合いません', issues, 'Choose a shorter or shallower new_path.')

    // リンクを書き換える相手: 移すノードを指しているノードと、移すノード自身（相対リンクがずれうる）
    const bodies = new Map<string, { node: NodeWithBody; body: string; links: number }>()
    if (parsed.rewrite_links ?? true) {
      const sources = new Set([
        ...movedIds,
        ...k.repos.nodes.listLinkSources([...movedIds], [...moved.keys()]),
      ])
      for (const id of sources) {
        const node = moving.find((n) => n.id === id) ?? k.repos.nodes.findById(id)
        if (!node || node.status === 'archived') continue
        const self = { from: node.path, to: moved.get(node.path) ?? node.path }
        const result = rewriteForMove(node.body, self, moved)
        if (result.links > 0) bodies.set(node.id, { node, body: result.body, links: result.links })
      }
    }
    for (const node of moving) plan.moves.push({ id: node.id, from: node.path, to: moved.get(node.path)!, rev: node.rev, links: bodies.get(node.id)?.links ?? 0 })
    for (const entry of bodies.values()) {
      if (!movedIds.has(entry.node.id)) plan.rewrites.push({ id: entry.node.id, path: entry.node.path, rev: entry.node.rev, links: entry.links })
    }
    plan.rewrites.sort((a, b) => (a.path < b.path ? -1 : 1))
    if (plan.moves.length + plan.rewrites.length > MOVE_MAX_WRITES) plan.too_many = true

    const now = nowIso(k)
    const touched = [...moving, ...plan.rewrites.map((r) => bodies.get(r.id)!.node)]
    for (const node of touched) {
      const isMoving = movedIds.has(node.id)
      const warn = (code: MoveWarning['code'], message: string, confirm: boolean) => plan.warnings.push({ code, id: node.id, path: node.path, message, confirm })
      const pending = k.repos.revisions.countPending({ nodeId: node.id })
      if (pending > 0) warn('pending_proposals', `承認待ちの変更提案が ${pending} 件あります。版が進むので、承認しても反映されず衝突になります`, false)
      const lease = node.kind === 'task' ? k.repos.leases.find(node.id, now) : null
      if (lease?.live) warn('live_lease', `${lease.actor} が担当中です。エージェントが今のパスで読み書きすると見つからないか衝突します`, true)
      if (isMoving && isEntryPath(node.path)) warn('entry_path', '入口のパスです。リポジトリの AGENTS.md などが今のパスを指していると、古いパスからの転送は無いので辿れなくなります', true)
      if (isMoving && node.protected) warn('protected', '保護されたノードです', false)
    }

    const rev = root.rev
    if (parsed.dry_run === true) return { plan, applied: false, rev }
    if (plan.blocked.length > 0) {
      throw validationFailed(
        '移動先のパスが既に使われています',
        plan.blocked.map((b) => ({ path: 'new_path', message: `${b.to} is taken by ${b.existing_id}` })),
        'Choose another new_path, or move or delete the existing nodes first.',
      )
    }
    if (plan.too_many) {
      throw validationFailed(`一度に書けるのは ${MOVE_MAX_WRITES} 件までです`, [{ path: 'new_path', message: 'too many nodes to move or rewrite' }], 'Move a smaller subtree, or uncheck rewrite_links.')
    }
    if (plan.warnings.some((w) => w.confirm) && parsed.confirm !== true) {
      throw validationFailed('確かめが要る警告があります', plan.warnings.filter((w) => w.confirm).map((w) => ({ path: 'confirm', message: `${w.path}: ${w.code}` })), 'Review the warnings with dry_run, then send confirm: true.')
    }

    const reason = parsed.reason?.trim() || `移動: ${from} → ${to}`
    let rootRev = rev
    bulkWrite(k, principal, () => {
      for (const node of moveOrder(moving, from, to)) {
        const body = bodies.get(node.id)
        const outcome = proposeMutation(k, principal, {
          ref: node.id,
          base_rev: k.repos.nodes.findById(node.id)!.rev,
          reason,
          ops: [...(body ? [{ op: 'replace_body' as const, text: body.body }] : []), { op: 'move' as const, new_path: moved.get(node.path)! }],
          ...(body ? { tldr_unchanged_ack: true } : {}),
        })
        if (node.id === root.id) rootRev = outcome.node.rev
      }
      for (const item of plan.rewrites) {
        const body = bodies.get(item.id)!
        proposeMutation(k, principal, {
          ref: item.id,
          base_rev: item.rev,
          reason: `リンクの書き換え（${from} → ${to} の移動に合わせて）`,
          ops: [{ op: 'replace_body', text: body.body }],
          tldr_unchanged_ack: true,
        })
      }
    })
    return { plan, applied: true, rev: rootRev }
  })
}
