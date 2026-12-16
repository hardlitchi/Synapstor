// 書き込みの核: 版を積む commit・ガバナンスの decide・冪等性・スナップショットと秘密の検査・索引の作り直し・change_log。
// 版と head を書くのは commit だけ（rev の照合もここ）。ドメインのファイルは複数の書き込みを 1 回にまとめるとき自分で repos.transaction を開くが、版は必ず commit を通す。
import {
  isUlid,
  LIMITS,
  RELATION_TYPES,
  REPO_KINDS,
  sponsorOf,
  SynapstorError,
  TagsSchema,
  TitleSchema,
  TldrSchema,
  UlidSchema,
  validateNodePath,
  type Actor,
  type ChangeKind,
  type NodeMeta,
  type NodeWithBody,
  type Principal,
  type Revision,
  type RevisionSnapshot,
  type ValidationIssue,
  extractFileIds,
  LIFECYCLES,
  LIFECYCLE_TAG_PREFIX,
  IMPORT_SOURCE_TAG,
  RETIRED_KINDS,
} from '@synapstor/shared'
import { z } from 'zod'
import { checkDocStructureWrite, checkSpecWrite, checkWriteVocabulary, DOC_STRUCTURE_DEFAULT_SETTINGS, DOC_STRUCTURE_KINDS, HEALTH_SETTINGS_PATH, projectSlugOfPath, resolveSpecLevel } from '@synapstor/shared'
import { internalLinkTarget } from '@synapstor/markdown-core'
import type { ExtractedLink } from '../markdown/analyzer.js'
import type { Diagnostic } from '../plugins/host.js'
import { sha256Hex, stableStringify, utf8Bytes } from '../util/text.js'
import { validationFailed } from './errors.js'
import type { GovernanceChange, GovernanceDecision } from './governance.js'
import { conflictDiff } from './ops.js'
import { maskSecret, newSecrets } from './secrets.js'
import type { MutationOutcome, WriteOptions } from './types.js'
import { nowIso, sourceOf, type CoreKernel } from './kernel.js'
import { leaseOf, retiredRun } from './resolve.js'
import { toMeta, toSummary, pathTaken, isUniqueViolation, isRepoTag } from './helpers.js'
import { loadResolvedHealthSettings } from './domains/health.js'
import { checkDesignSnapshot, designRejected, styleMarkWarnings } from './domains/designs.js'

export function decide(k: CoreKernel, principal: Principal, change: GovernanceChange, node: NodeWithBody, next: RevisionSnapshot): GovernanceDecision {
  // ノードの kind が後からプラグインごと外された場合も、慎重な既定で判定を続ける
  const governance = k.plugins.getKind(node.kind)?.governanceDefault ?? 'human_review'
  // repos の変更は、kind の既定に関わらずエージェントからは提案にする（作成時に付けられない理由と同じ。
  // 自分で作った下書きの project に後から付けて、人の project の報告を横取りできないように）
  if (
    principal.role !== 'human' &&
    change === 'mutate' &&
    (stableStringify(node.repos ?? []) !== stableStringify(next.repos ?? []) ||
      stableStringify(node.tags.filter(isRepoTag).sort()) !== stableStringify(next.tags.filter(isRepoTag).sort()))
  ) {
    return { action: 'propose', reason: 'repos decide where status reports go; a human must approve agent changes to repos' }
  }
  const lease = leaseOf(k, node)
  return k.governance.decide({
    retiredByHuman: node.status === 'deprecated' ? (retiredRun(k, node)?.humanInvolved ?? true) : false,
    principal,
    change,
    current: toMeta(node),
    next,
    kindGovernance: governance,
    lease: lease?.live ? { actor: lease.actor, expires_at: lease.expires_at } : null,
  })
}

/**
 * 一意制約（生きているノードの path、node_repos の repo_key）の違反を、いつもの VALIDATION_FAILED に直す。
 * 先にアプリ側で確かめているので通常は起きないが、確かめてから書くまでに別の接続（CLI・別プロセス）が
 * 書いた場合でも、INTERNAL ではなく「既にある」と既存ノードの id を返すため。
 */
export function guardUnique<T>(k: CoreKernel, head: NodeWithBody, pathField: string, write: () => T): T {
  try {
    return write()
  } catch (error) {
    if (isUniqueViolation(error, 'nodes.path')) {
      const existing = k.repos.nodes.findByPath(head.path)
      if (existing && existing.id !== head.id) throw pathTaken(head.path, existing, pathField)
    }
    throw error
  }
}

export function assertWritable(node: NodeWithBody): void {
  if (node.status === 'archived') {
    throw validationFailed(
      `${node.path} は保管済み（archived）です`,
      [{ path: 'ref', message: 'node is archived' }],
      'Archived nodes are read-only. Create a new node (the path can be reused).',
    )
  }
}

export function assertPathFree(k: CoreKernel, path: string, selfId: string): void {
  const other = k.repos.nodes.findByPath(path)
  if (other && other.id !== selfId) throw pathTaken(path, other, 'ops.new_path')
}

/** 楽観ロックの衝突。やり直しに要る材料（head の rev・作者・tldr と base→head の diff）を全部添える。 */
export function conflict(k: CoreKernel, node: NodeWithBody, baseRev: number): SynapstorError {
  const base = k.repos.revisions.findByRev(node.id, baseRev)
  const diff = base ? conflictDiff(`${node.path}@r${baseRev}`, `${node.path}@r${node.rev}`, base.body, node.body) : undefined
  return new SynapstorError(
    'REVISION_CONFLICT',
    `base_rev r${baseRev} は最新ではありません。head は r${node.rev}（${node.author}）: ${node.tldr}`,
    `Head is r${node.rev} by ${node.author} (tldr: "${node.tldr}"). Re-read with fetch_node, reapply your change on top of it, and retry with base_rev=${node.rev}. diff_base_to_head shows what changed since your base.`,
    {
      conflict: {
        base_rev: baseRev,
        head_rev: node.rev,
        head_revision_id: node.head_revision_id,
        ...(diff !== undefined ? { diff_base_to_head: diff } : {}),
      },
    },
  )
}

/**
 * スナップショットの検査。path・tldr・tags・title の形、kind の存在と frontmatter スキーマ、
 * 関係の相手の存在、本文の大きさ、記法の検証。error は VALIDATION_FAILED、warning は返す。
 * previous は書き換える前の head（新規なら無し）。秘密の検査で「前からあったもの」を除くのに使う。
 */
export function validateSnapshot(k: CoreKernel, snapshot: RevisionSnapshot, selfId: string | null, previous?: Pick<RevisionSnapshot, 'body' | 'tldr' | 'title'> & Partial<Pick<RevisionSnapshot, 'path' | 'tags'>>): Diagnostic[] {
  assertNoNewSecrets(snapshot, previous)
  const issues: ValidationIssue[] = []
  const pathProblem = validateNodePath(snapshot.path)
  if (pathProblem) issues.push({ path: 'path', message: pathProblem })
  const check = (field: string, schema: z.ZodTypeAny, value: unknown) => {
    const result = schema.safeParse(value)
    if (!result.success) for (const issue of result.error.issues) issues.push({ path: [field, ...issue.path].join('.'), message: issue.message })
  }
  check('tldr', TldrSchema, snapshot.tldr)
  check('tags', TagsSchema, snapshot.tags)
  if (snapshot.title !== undefined) check('title', TitleSchema, snapshot.title)
  if (utf8Bytes(snapshot.body) > LIMITS.bodyMaxBytes) {
    issues.push({ path: 'body', message: `body exceeds ${LIMITS.bodyMaxBytes} bytes (UTF-8)` })
  }
  if (snapshot.repos && snapshot.repos.length > 0) {
    if (!(REPO_KINDS as readonly string[]).includes(snapshot.kind)) {
      issues.push({ path: 'repos', message: `repos is only for ${REPO_KINDS.join(' / ')} nodes` })
    } else if (snapshot.status !== 'archived') {
      snapshot.repos.forEach((key, index) => {
        if (key.length > LIMITS.repoKeyMaxChars) return void issues.push({ path: `repos.${index}`, message: `longer than ${LIMITS.repoKeyMaxChars} chars` })
        const owner = k.repos.nodes.findByRepoKey(key)
        if (owner && owner.id !== selfId) issues.push({ path: `repos.${index}`, message: `${key} already belongs to ${owner.path} (${owner.id})` })
      })
    }
  }

  const kind = k.plugins.getKind(snapshot.kind)
  if (!kind) {
    issues.push({ path: 'kind', message: `unknown kind. Known: ${k.plugins.listKinds().map((k) => k.name).join(', ')}` })
  } else if (selfId === null && (RETIRED_KINDS as readonly string[]).includes(snapshot.kind)) {
    // 引退した kind は既にあるノードのためだけに残している（decisions §46）
    issues.push({ path: 'kind', message: `${snapshot.kind} is retired; use spec or memory and draw diagrams with \`\`\`mermaid` })
  } else if (kind.frontmatterSchema) {
    check('frontmatter', kind.frontmatterSchema, {
      path: snapshot.path,
      kind: snapshot.kind,
      title: snapshot.title,
      tldr: snapshot.tldr,
      tags: snapshot.tags,
      status: snapshot.status,
      relations: snapshot.relations,
    })
  }

  for (const type of RELATION_TYPES) {
    ;(snapshot.relations[type] ?? []).forEach((id, index) => {
      const at = `${type}.${index}`
      if (!UlidSchema.safeParse(id).success) return void issues.push({ path: at, message: 'not a node id (ULID)' })
      if (id === selfId) return void issues.push({ path: at, message: 'a node cannot relate to itself' })
      const target = k.repos.nodes.findById(id)
      if (!target) issues.push({ path: at, message: 'no such node' })
    })
  }

  const warnings: Diagnostic[] = []
  for (const block of k.analyzer.fences(snapshot.body)) {
    const notation = block.lang ? k.plugins.getNotation(block.lang) : undefined
    if (!notation?.validate) continue
    for (const diagnostic of notation.validate(block.content, { inline: block.inline === true })) {
      // 記法の中の行番号を本文全体の行番号に直す（開きフェンスの次の行が 0。文中の数式は段の行のまま）
      const line = diagnostic.line !== undefined && !block.inline ? block.line + 1 + diagnostic.line : block.line
      if (diagnostic.severity === 'error') issues.push({ path: 'body', message: `${notation.fence} (line ${line + 1}): ${diagnostic.message}` })
      else warnings.push({ ...diagnostic, line })
    }
  }

  warnings.push(...lifecycleWarnings(k, snapshot, selfId))
  warnings.push(...taskStateWarnings(snapshot, selfId))
  // デザイン（decisions §42）。`/ops/design/` 直下だけを見る（記法として全ノードに掛けない）
  const design = checkDesignSnapshot(k, snapshot, selfId)
  warnings.push(...design.warnings)
  // 本文の型の印（decisions §43）。warning だけ
  warnings.push(...styleMarkWarnings(k, snapshot))
  // タグの語彙・パスの規約（decisions §52）。/ops/health に語彙があるときだけ。設定ノード自身の編集は見ない
  if (snapshot.path !== HEALTH_SETTINGS_PATH) warnings.push(...checkWriteVocabulary(snapshot, loadResolvedHealthSettings(k), previous?.path !== undefined && previous.tags ? { path: previous.path, tags: previous.tags } : undefined))
  // 仕様の要件 ID と受け入れ条件（decisions §55）。kind spec で反映レベルが off でないときだけ。拒否はしない
  if (snapshot.kind === 'spec') warnings.push(...specWarnings(k, snapshot))
  // spec・adr の構造の崩れ（decisions §56）。見出しと字数だけを見る。拒否はしない
  warnings.push(...docStructureWarnings(k, snapshot, selfId, previous))
  if (issues.length > 0) throw validationFailed('入力が規則に合いません', [...issues, ...design.issues])
  // デザインだけの誤りは専用の hint で返す（JSON の書きかたを示さないと、エージェントも人も直しかたが分からない）
  if (design.issues.length > 0) throw designRejected(design.issues)
  return warnings
}

/**
 * 鍵・トークンの形をした文字列を含む書き込みを断る（./secrets.ts、2026-11-20 利用者の判断）。
 * 版は追記のみで、一度書くと消せないため、入口で止める。他の検査より先に、別の hint で投げる
 * （「規則に合わない」と並べると、直すべきものが秘密だと読まれにくい）。
 */
export function assertNoNewSecrets(snapshot: RevisionSnapshot, previous?: Pick<RevisionSnapshot, 'body' | 'tldr' | 'title'>): void {
  const issues: ValidationIssue[] = []
  const fields: Array<[string, string | undefined, string | undefined]> = [
    ['body', snapshot.body, previous?.body],
    ['tldr', snapshot.tldr, previous?.tldr],
    ['title', snapshot.title, previous?.title],
  ]
  for (const [field, next, before] of fields) {
    for (const found of newSecrets(next ?? '', before)) {
      issues.push({ path: field, message: `possible ${found.kind}: ${maskSecret(found.match)}` })
    }
  }
  if (issues.length === 0) return
  throw validationFailed(
    '鍵やトークンらしい文字列が含まれています。版は消せないので保存しません',
    issues,
    'Remove the secret and send again. Never store secrets: revisions are kept forever. Refer to where it lives instead (e.g. "set in .env as X").',
  )
}

/**
 * 引退の理由タグ（lifecycle:*、decisions §28）の点検。拒否ではなく warning にするのは、既存のデータに
 * 規則より前に付けたタグがあり、関係の無い編集まで止めると直す機会そのものを奪うため。
 */
export function lifecycleWarnings(k: CoreKernel, snapshot: RevisionSnapshot, selfId: string | null): Diagnostic[] {
  const tags = snapshot.tags.filter((tag) => tag.startsWith(LIFECYCLE_TAG_PREFIX))
  const values = tags.map((tag) => tag.slice(LIFECYCLE_TAG_PREFIX.length))
  const known = values.filter((value) => (LIFECYCLES as readonly string[]).includes(value))
  const out: Diagnostic[] = []
  const allowed = LIFECYCLES.map((value) => `${LIFECYCLE_TAG_PREFIX}${value}`).join('|')
  for (const value of values) {
    if (!(LIFECYCLES as readonly string[]).includes(value)) out.push({ severity: 'warning', message: `unknown lifecycle tag lifecycle:${value}; use one of ${allowed}` })
  }
  if (known.length > 1) out.push({ severity: 'warning', message: `more than one lifecycle tag (${tags.join(', ')}); keep exactly one` })
  if (snapshot.status === 'deprecated') {
    if (known.length === 0) out.push({ severity: 'warning', message: `status deprecated (retired) without a reason tag; add one of ${allowed}` })
    if (known[0] === 'superseded' && selfId && !k.repos.nodes.listBacklinks(selfId).some((link) => link.type === 'supersedes')) {
      out.push({ severity: 'warning', message: 'lifecycle:superseded but no node supersedes this one; set supersedes=[this id] on the successor so readers can find it' })
    }
  } else if (tags.length > 0 && snapshot.status !== 'archived') {
    out.push({ severity: 'warning', message: `lifecycle tag on a ${snapshot.status} node; remove it (it marks retired nodes) or set status deprecated` })
  }
  return out
}

/**
 * state: タグの無い task を作ったときの点検（2026-12-03、状況画面の作り直し）。state の無い task は
 * 状況画面で「未着手」に数えられ、state:done が付くまで残り続ける。終わりの無い引き継ぎ文書や台帳を
 * task で作った例が実際に積み上がりの原因になったので、作成時だけ知らせる（既存の task の編集のたびに
 * 出すとノイズになり、取り込み（source:import）は ToDo に数えないので対象外）。拒否はしない。
 */
export function taskStateWarnings(snapshot: RevisionSnapshot, selfId: string | null): Diagnostic[] {
  if (selfId !== null || snapshot.kind !== 'task' || snapshot.status === 'archived' || snapshot.status === 'deprecated') return []
  if (snapshot.tags.some((tag) => tag.startsWith('state:')) || snapshot.tags.includes(IMPORT_SOURCE_TAG)) return []
  return [
    {
      severity: 'warning',
      message:
        "task without a state: tag shows as not started on the owner's dashboard until it gets state:done. Add state:todo|doing|blocked. Handoff notes, ledgers or docs with no end belong in memory, not task.",
    },
  ]
}

/**
 * spec・adr の構造の崩れ（decisions §56）の warning。経過・変更履歴の見出しの追記、保護した節（不変制約・却下案・見直し条件）の消失、
 * 大きな縮み（要約で数値や理由が蒸発する）、draft の adr の積み上がり。判定は shared の checkDocStructureWrite（点検と同じ見出しの読み）。
 * 同梱のマニュアルは利用者が直せないので見ない。draft adr の数は adr を新しく作るときだけ数える（書き込みのたびに数えない）。
 */
function docStructureWarnings(k: CoreKernel, snapshot: RevisionSnapshot, selfId: string | null, previous?: Pick<RevisionSnapshot, 'body'>): Diagnostic[] {
  if (!DOC_STRUCTURE_KINDS.includes(snapshot.kind) || snapshot.tags.includes('manual:synapstor')) return []
  const settings = loadResolvedHealthSettings(k)?.docStructure ?? DOC_STRUCTURE_DEFAULT_SETTINGS
  const headingsOf = (body: string) => k.analyzer.outline(body).map((item) => item.text)
  let draftAdrsInProject: number | undefined
  if (selfId === null && snapshot.kind === 'adr') {
    const slugOf = (node: { path: string; tags: readonly string[] }) => projectSlugOfPath(node.path) ?? node.tags.find((tag) => tag.startsWith('project:'))?.slice('project:'.length) ?? null
    const slug = slugOf(snapshot)
    if (slug) draftAdrsInProject = k.repos.nodes.listByKind('adr', ['draft']).filter((node) => slugOf(node) === slug).length
  }
  return checkDocStructureWrite(
    {
      kind: snapshot.kind,
      status: snapshot.status,
      path: snapshot.path,
      headings: headingsOf(snapshot.body),
      length: snapshot.body.length,
      ...(previous ? { previous: { headings: headingsOf(previous.body), length: previous.body.length } } : {}),
      ...(draftAdrsInProject !== undefined ? { draftAdrsInProject } : {}),
    },
    settings,
  )
}

/** 版を積み、反映なら head と索引も更新する。change_log は同じトランザクションで 1 行。 */
export function commit(k: CoreKernel, args: {
  principal: Principal
  node: NodeWithBody
  snapshot: RevisionSnapshot
  decision: GovernanceDecision
  warnings: Diagnostic[]
  message: string | null
  options: WriteOptions
  key: string | undefined
}): MutationOutcome {
  // 呼び出し側は今どれも transaction の中だが、版の INSERT・head の更新・索引・change_log を
  // 「1 回の書き込み = 1 トランザクション」の単位として commit() 自身にも持たせる（入れ子は
  // db/sqlite-repositories.ts の depth で外側に合流するので二重に BEGIN しない）。将来 transaction の外から
  // 呼ばれても、衝突の throw で版だけが残る半端な状態にならないため。戻り値・例外はそのまま伝わる。
  return k.repos.transaction(() => {
    const { principal, node, snapshot, decision } = args
    const now = nowIso(k)
    const sponsor = sponsorOf(principal)
    const revision: Revision = {
      ...snapshot,
      id: k.newId(),
      node_id: node.id,
      // 提案も rev を消費する（承認は state を変えるだけで済むように、decisions §6）
      rev: k.repos.revisions.nextRev(node.id),
      parent_revision_id: node.head_revision_id,
      state: decision.action === 'apply' ? 'applied' : 'proposed',
      author: principal.actor,
      sponsor,
      source: sourceOf(principal, args.options),
      message: args.message,
      idempotency_key: args.key ?? null,
      created_at: now,
    }
    k.repos.revisions.insert(revision)

    if (decision.action === 'propose') {
      log(k, 'proposed', node, revision.id, principal.actor, { rev: revision.rev })
      return { outcome: 'proposed', node: toMeta(node), revision: toSummary(revision), governance: decision, warnings: args.warnings, replayed: false }
    }

    const head: NodeWithBody = {
      ...snapshot,
      id: node.id,
      rev: revision.rev,
      head_revision_id: revision.id,
      author: principal.actor,
      created_by: node.created_by,
      sponsor: node.sponsor ?? (node.created_by === principal.actor ? sponsor : null),
      created_at: node.created_at,
      updated_at: now,
    }
    // 読んでから書くまでの間に誰かが書いていたら 0 行になる。トランザクションごと戻して衝突を返す
    if (!guardUnique(k, head, 'ops.new_path', () => k.repos.nodes.updateHead(head, node.rev))) {
      throw conflict(k, k.repos.nodes.findById(node.id) ?? node, node.rev)
    }
    reindex(k, head)
    const kind: ChangeKind = snapshot.status === 'archived' ? 'archived' : snapshot.path !== node.path ? 'moved' : 'updated'
    // 復元は change_log の kind を増やさず（CHECK 制約の作り直しを避ける）、updated の payload に印を付ける
    const base = kind === 'moved' ? { from_path: node.path, to_path: head.path } : node.status === 'archived' ? { rev: head.rev, restored: true } : { rev: head.rev }
    log(k, kind, head, revision.id, principal.actor, base)
    return { outcome: 'applied', node: toMeta(head), revision: toSummary(revision), governance: decision, warnings: args.warnings, replayed: false }
  })
}

/**
 * head から導く索引（node_tags・relations・link_targets）を作り直す。本文のリンクはここで解決する。
 *
 * パスで書かれたリンクは、解決できたかどうかに関わらず link_targets に残す。まだ無いパスへのリンクを
 * 捨てると、後からそのパスにノードを作っても書き手を書き直すまで被リンクに出ないため。
 * 逆向きに、このノードのパスを指していた他のノードからのリンクもここで張る（作成・移動・移動の承認の
 * どれも reindex を通るので、ここ 1 か所で足りる）。
 */
export function reindex(k: CoreKernel, head: NodeWithBody): void {
  k.repos.nodes.replaceTags(head.id, head.tags)
  // 保管済みのノードはリポジトリも手放す（同じリポジトリを別の project に付け直せるように）
  try {
    k.repos.nodes.replaceRepos(head.id, head.status === 'archived' ? [] : (head.repos ?? []))
  } catch (error) {
    if (!isUniqueViolation(error, 'node_repos.repo_key')) throw error
    throw validationFailed('リポジトリが別のノードに属しています', [{ path: 'repos', message: 'one of repos already belongs to another live node' }], 'Remove the repo from the other project first, or drop it from repos.')
  }
  const links = new Set<string>()
  const paths = new Set<string>()
  for (const link of k.analyzer.extractLinks(head.body)) {
    const target = linkTarget(k, link, head.path)
    if (!target) continue
    if (target.path !== undefined) paths.add(target.path)
    const id = target.id ?? (target.path !== undefined ? k.repos.nodes.findByPath(target.path)?.id : undefined)
    if (id && id !== head.id) links.add(id)
  }
  k.repos.nodes.replaceRelations(head.id, head.relations, [...links])
  k.repos.nodes.replaceLinkTargets(head.id, [...paths])
  // 保管済みのノードの添付は「このノードの添付」にも未参照の判定にも数えない（保管は一覧から外すこと）
  k.repos.files.replaceNodeFiles(head.id, head.status === 'archived' ? [] : extractFileIds(head.body))
  // 保管済みのノードはパスを手放している（同じパスに別のノードを作れる）ので、リンクを引き寄せない
  if (head.status !== 'archived') k.repos.nodes.linkReferrers(head.path, head.id)
}

/**
 * リンクの宛先をノードの id かパスに読み替える。規則は markdown-core の internalLinkTarget
 * （Web の描画と同じ）に、ULID だけを書いたリンク（`[x](01J…)`）を id として足したもの。
 * id のリンクは存在するものだけを返す（id は作成時に払い出すので、後から現れることはない）。
 */
export function linkTarget(k: CoreKernel, link: ExtractedLink, fromPath: string): { id?: string; path?: string } | null {
  if (isUlid(link.target)) {
    const node = k.repos.nodes.findById(link.target)
    return node ? { id: node.id } : null
  }
  const kind = link.origin === 'markdown' ? 'md' : link.origin
  const target = internalLinkTarget(link.target, kind, fromPath)
  if (!target) return null
  if (target.kind === 'node') {
    if (!isUlid(target.value)) return null
    return k.repos.nodes.findById(target.value) ? { id: target.value } : null
  }
  return validateNodePath(target.value) === null ? { path: target.value } : null
}

export function log(k: CoreKernel, kind: ChangeKind, node: Pick<NodeMeta, 'id' | 'path'>, revisionId: string | null, actor: Actor, payload?: unknown): void {
  k.repos.changeLog.append({ at: nowIso(k), kind, node_id: node.id, revision_id: revisionId, path: node.path, actor, payload })
}

/**
 * 冪等キーつきの書き込み。同じ key・同じ要求なら最初の応答を返し直し、
 * 同じ key で中身が違えば VALIDATION_FAILED（取り違えた再送を黙って通さないため）。
 * 保存は書き込みと同じトランザクションで行い、「書けたのに key が残らない」状態を作らない。
 * 失敗（エラー）は保存しない: 直して同じ key で送り直せるようにするため。
 */
export function idempotent(k: CoreKernel, principal: Principal, tool: string, key: string | undefined, request: Record<string, unknown>, work: () => MutationOutcome): MutationOutcome {
  const { idempotency_key: _ignored, ...rest } = request
  const requestHash = sha256Hex(stableStringify({ tool, request: rest }))
  if (key !== undefined) {
    const saved = k.repos.idempotency.find(principal.actor, key)
    if (saved) {
      if (saved.tool !== tool || saved.request_sha256 !== requestHash) {
        throw validationFailed(
          'この idempotency_key は別の要求で使われています',
          [{ path: 'idempotency_key', message: `already used for a different ${saved.tool} request` }],
          'Use a new idempotency_key for a different change.',
        )
      }
      return { ...(saved.response as MutationOutcome), replayed: true }
    }
  }
  // 再送（上）はレート制限に数えない。数えると、制限で失敗した書き込みの再試行がさらに制限に掛かる
  if (k.bulkDepth === 0) k.limiter?.take(principal.actor)
  return k.repos.transaction((repos) => {
    const outcome = work()
    if (key !== undefined) {
      repos.idempotency.save({ actor: principal.actor, key, tool, request_sha256: requestHash, response: outcome, created_at: nowIso(k) })
    }
    return outcome
  })
}

/**
 * 仕様の反映レベル（ノードの spec: タグ → project ノードの spec: タグ → /ops/health の既定 → off）を決め、要件の warning を返す。
 * project ノードは active のものだけを見る（引退・保管したものの設定を効かせない）。
 */
function specWarnings(k: CoreKernel, snapshot: RevisionSnapshot): Diagnostic[] {
  const slug = projectSlugOfPath(snapshot.path) ?? snapshot.tags.find((tag) => tag.startsWith('project:'))?.slice('project:'.length) ?? null
  const project = slug ? k.repos.nodes.findByPath(`/projects/${slug}`) : null
  const projectTags = project && project.status === 'active' ? project.tags : null
  const level = resolveSpecLevel(snapshot.tags, projectTags, loadResolvedHealthSettings(k)?.specDefaultLevel ?? null)
  return checkSpecWrite({ kind: snapshot.kind, status: snapshot.status, body: snapshot.body }, level)
}
