/**
 * 画面を本物と同じ interface で動かす見本の API（createMockApi）。状態はメモリだけ。
 *
 * 節の一覧（createMockApi の中の見出しと同じ語）:
 *   状態の引き当てと補助 / 内容の近さ / 見本の印・ログイン・ユーザー・接続 / ノード / 版・差分・提案 /
 *   状況・作業コピー / 添付ファイル / 変更の購読 / 衝突の画面を試すための裏口
 */
import { createTwoFilesPatch, rewriteLinks } from '@synapstor/markdown-core'
import {
  expandTemplate,
  isTemplate,
  templateValues,
  type PurgeBlocker,
  type Lifecycle,
  type PurgePlan,
  type PurgeRecord,
  ACTOR_PATTERN,
  type MovePlan,
  EDGE_TYPES,
  extractFileIds,
  fileMarkdown,
  fileUrl,
  humanAssigneeTag,
  humanSlugOf,
  lifecycleOf,
  LIMITS,
  PIN_LIMIT,
  type PinView,
  type PinsResponse,
  type LinkCardView,
  normalizeHostName,
  selectGraph,
  sessionLiveness,
  summarizeTodos,
  toTodoView,
  worktreeHasLocalChanges,
  type RepoWorkView,
  type ForgePull,
  type PullView,
  type Actor,
  type ArchiveLogEntry,
  type ActivityAction,
  type ActivityItem,
  type ChangeKind,
  type DiffResponse,
  type DesignsResponse,
  DEFAULT_DESIGN_NAME,
  designNameFromPath,
  HEALTH_SETTINGS_PATH,
  runHealth,
  summarizeHealth,
  type HealthResponse,
  validateDesignBody,
  type FileKind,
  type FileRecord,
  type GraphEdge,
  type GraphNode,
  type GetNodeResponse,
  type MergePreviewResponse,
  type MetaChange,
  type MutationResult,
  type NodeMeta,
  type NodeSummary,
  type OutlineEntry,
  type ProposalSummary,
  type ReviewResult,
  type Revision,
  type RevisionSummary,
  type SessionView,
  type StatusHostView,
  type StatusNodeView,
  type SynapstorErrorShape,
  type TodoView,
  type FilePurgeBlocker,
  type FilePurgePlan,
  type FilePurgeRecord,
  ListNodesQuery,
  type UploadSettingsResponse,
} from '@synapstor/shared'

import { ApiError } from '../client'
import type { ChangeSignal, SynapstorApi } from '../types'
import { buildMockState, type MockNode, type MockSession, type MockState } from './data'
import { createMockSharing } from './sharing'
import { createMockSimilarity } from './similarity'
import { createMockUsage } from './usage'
import { mockUlid } from './ulid'

/**
 * =============================================================================
 * 見本の API（VITE_SYNAPSTOR_MOCK=1）
 * =============================================================================
 * serve ができる（M2）までのあいだ、画面を本物と同じ interface で動かすための実装。
 * 楽観ロック・TLDR_STALE・提案の承認時の conflicted といった「画面が分岐する
 * 振る舞い」はここでも再現する。見本で通った画面が本物で初めて壊れる、を避けるため。
 *
 * 状態はメモリにだけ持つ。再読み込みで見本の初期状態に戻る。
 * 衝突の画面を試すときは、開発者ツールで `__synapstorMock.bump('<node id>')` を呼ぶと
 * 別の誰かが先に書いたことにできる。
 */

/** Web から書く人。本物では Cookie から決まる（decisions §8）。 */
const WEB_ACTOR: Actor = 'human:synaps'

/** 通信らしい間。読み込み中の表示を見本でも確かめられるように。 */
const LATENCY_MS = 120

const delay = <T>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), LATENCY_MS))

function fail(status: number, shape: Omit<SynapstorErrorShape, 'severity'> & { severity?: SynapstorErrorShape['severity'] }): never {
  throw new ApiError(status, { severity: 'error', ...shape })
}

async function passkeyUnavailable(): Promise<never> {
  await delay(null)
  return fail(403, { code: 'FORBIDDEN', message: '見本のデータではパスキーを使えません', hint: '`synapstor serve` の Web 画面で試してください' })
}

/**
 * `/ops/design/` 直下の書き込みの検査（本物は core の checkDesignSnapshot）。編集画面は先に同じ検査をするが、
 * 見本でも断る分岐を通せるように置く。引退・保管にする書き込みは見ない（本物と同じ）。
 */
function checkDesign(path: string, status: string, body: string): void {
  if (designNameFromPath(path) === null || status === 'deprecated' || status === 'archived') return
  const result = validateDesignBody(body)
  if (result.ok) return
  fail(400, {
    code: 'VALIDATION_FAILED',
    message: `design: ${result.errors[0] ?? 'invalid design'}`,
    hint: 'Fix the synapstor-design JSON in the body (see decisions §42) and save again.',
    issues: result.errors.map((message) => ({ path: 'body', message: `design: ${message}` })),
  })
}

const summaryOf = (revision: Revision): RevisionSummary => {
  const { body: _body, ...rest } = revision
  return rest
}

function outlineOf(body: string): OutlineEntry[] {
  const entries: OutlineEntry[] = []
  let inFence = false
  for (const line of body.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence
    if (inFence) continue
    const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (match) {
      const text = match[2] ?? ''
      entries.push({
        depth: match[1]?.length ?? 1,
        text,
        anchor: text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-'),
      })
    }
  }
  return entries
}

function unifiedDiff(path: string, before: string, after: string): string {
  return createTwoFilesPatch(`a${path}.md`, `b${path}.md`, before, after, '', '', { context: 3 })
}

const META_FIELDS: MetaChange['field'][] = ['path', 'kind', 'title', 'tldr', 'tags', 'status', 'relations', 'protected']

function metaChanges(from: Revision, to: Revision): MetaChange[] {
  return META_FIELDS.filter((field) => JSON.stringify(from[field]) !== JSON.stringify(to[field])).map((field) => ({
    field,
    before: from[field],
    after: to[field],
  }))
}

function matches(node: NodeMeta, body: string, query: string): boolean {
  const needle = query.toLowerCase()
  return [node.path, node.title ?? '', node.tldr, node.tags.join(' '), body].some((text) => text.toLowerCase().includes(needle))
}

export function createMockApi(): SynapstorApi {
  const state: MockState = buildMockState(Date.now())
  /** 完全に消した記録（本物の purge_log）。見本は読み込み直すと消える。 */
  const purges: PurgeRecord[] = []
  /** 見本の人のピン（本物の node_pins）。置いた新しい順。 */
  const pinned: Array<{ id: string; at: string }> = []
  /** 見本のアップロードの上限（本物の instance_settings、decisions §62）。 */
  let uploads: UploadSettingsResponse = {
    file_max_mb: null,
    tool_max_mb: null,
    effective: { file_max_bytes: LIMITS.fileMaxBytesDefault, tool_max_bytes: LIMITS.fileToolUploadMaxBytes },
    defaults: { file_max_bytes: LIMITS.fileMaxBytesDefault, tool_max_bytes: LIMITS.fileToolUploadMaxBytes },
    ceilings: { file_max_mb: LIMITS.fileMaxCeilingMb, tool_max_mb: LIMITS.fileToolUploadCeilingMb },
    updated_by: null,
    updated_at: null,
  }
  const listeners = new Set<(signal: ChangeSignal) => void>()
  /** 見本の読まれ方（本物の node_reads、decisions §57）。 */
  const usage = createMockUsage(state, WEB_ACTOR)

  // --- 状態の引き当てと補助 ---
  const findNode = (id: string): MockNode =>
    state.nodes.find((node) => node.meta.id === id) ??
    fail(404, { code: 'NOT_FOUND', message: `ノード ${id} が見つかりません`, hint: '一覧から選び直してください', did_you_mean: [] })

  const pinViews = (): PinView[] =>
    pinned.flatMap(({ id, at }) => {
      const node = state.nodes.find((n) => n.meta.id === id)
      if (!node || node.meta.status === 'archived') return []
      const m = node.meta
      const tag = m.tags.find((t) => t.startsWith('state:'))?.slice(6)
      const taskState = m.kind !== 'task' ? null : tag === 'blocked' || tag === 'doing' || tag === 'done' ? tag : 'todo'
      return [{ id: m.id, path: m.path, kind: m.kind, title: m.title ?? null, tldr: m.tldr, status: m.status, lifecycle: m.status === 'deprecated' ? lifecycleOf(m.tags) : null, state: taskState, updated_at: m.updated_at, pinned_at: at }]
    })
  const pinsResponse = (): PinsResponse => ({ items: pinViews(), limit: PIN_LIMIT })

  const findRevision = (revisionId: string): [MockNode, Revision] => {
    for (const node of state.nodes) {
      const revision = node.revisions.find((rev) => rev.id === revisionId)
      if (revision) return [node, revision]
    }
    return fail(404, { code: 'NOT_FOUND', message: `版 ${revisionId} が見つかりません`, hint: '一覧を読み直してください' })
  }

  const headOf = (node: MockNode): Revision => node.revisions.find((rev) => rev.id === node.meta.head_revision_id) as Revision
  const nextRev = (node: MockNode) => Math.max(...node.revisions.map((rev) => rev.rev)) + 1

  const record = (kind: ChangeKind, node: MockNode, actor: Actor, revisionId: string | null) => {
    state.seq += 1
    state.changes.push({ seq: state.seq, at: new Date().toISOString(), kind, node_id: node.meta.id, path: node.meta.path, actor, revision_id: revisionId })
    for (const listener of listeners) listener({ seq: state.seq, kind: 'change' })
  }

  /** 新しい版を head にする。web の人の書き込みは常に直接入る（ガバナンスはエージェントにだけ掛かる）。 */
  const applyRevision = (node: MockNode, revision: Revision) => {
    node.meta = {
      ...node.meta,
      path: revision.path,
      kind: revision.kind,
      title: revision.title,
      tldr: revision.tldr,
      tags: revision.tags,
      status: revision.status,
      relations: revision.relations,
      protected: revision.protected,
      author: revision.author,
      rev: revision.rev,
      head_revision_id: revision.id,
      updated_at: revision.created_at,
    }
  }

  /** 生きている見本のセッションは、見るたびに少しずつ last_seen_at が進む。 */
  const tickSessions = () => {
    const now = Date.now()
    for (const session of state.sessions) {
      if (session.alive && session.state === 'active' && now - Date.parse(session.last_seen_at) > 60_000) {
        session.last_seen_at = new Date(now - Math.floor(Math.random() * 30_000)).toISOString()
      }
    }
  }

  const sessionView = (session: MockSession): SessionView => {
    const { events, alive: _alive, ...rest } = session
    const worktree = state.worktrees.find((w) => w.id === session.worktree_id) ?? null
    return { ...rest, liveness: sessionLiveness(session, new Date()), last_event: events[events.length - 1] ?? null, worktree }
  }

  /** 見本の端末は、セッションに付いた host から組む（トークンは見本に無いので tokens は 0）。 */
  const mockHosts = (sessions: SessionView[]): StatusHostView[] => {
    const hosts = new Map<string, StatusHostView>()
    for (const session of sessions) {
      if (!session.host) continue
      const view = hosts.get(session.host) ?? { host: session.host, working_sessions: 0, stalled_sessions: 0, last_seen_at: null, tokens: 0, vendors: [] }
      if (session.liveness === 'working') view.working_sessions += 1
      if (session.liveness === 'stalled') view.stalled_sessions += 1
      if (session.liveness !== 'ended' && session.vendor && !view.vendors.includes(session.vendor)) view.vendors.push(session.vendor)
      if (!view.last_seen_at || session.last_seen_at > view.last_seen_at) view.last_seen_at = session.last_seen_at
      hosts.set(session.host, view)
    }
    return [...hosts.values()].sort((a, b) => b.working_sessions + b.stalled_sessions - (a.working_sessions + a.stalled_sessions))
  }

  const statusView = (node: MockNode): StatusNodeView => {
    const related = state.sessions.filter((session) => session.project_ref === node.meta.id || node.meta.tags.includes(`project:${node.meta.path.split('/').pop()}`))
    const active = related.filter((session) => session.state === 'active')
    const lastEvent = related
      .flatMap((session) => session.events)
      .sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0]
    return {
      id: node.meta.id,
      path: node.meta.path,
      kind: node.meta.kind as 'project' | 'app',
      title: node.meta.title ?? null,
      tldr: node.meta.tldr,
      status: node.meta.status,
      updated_at: node.meta.updated_at,
      active_sessions: active.length,
      last_message: lastEvent?.message ?? null,
    }
  }

  const proposalOf = (node: MockNode, revision: Revision): ProposalSummary => {
    const parent = node.revisions.find((rev) => rev.id === revision.parent_revision_id)
    return {
      revision: summaryOf(revision),
      node: {
        id: node.meta.id,
        path: node.meta.path,
        kind: node.meta.kind,
        title: node.meta.title,
        rev: node.meta.rev,
        status: node.meta.status,
        created_by: node.meta.created_by,
        author: node.meta.author,
        sponsor: node.meta.sponsor ?? null,
      },
      base_rev: parent?.rev ?? 0,
      stale: revision.parent_revision_id !== node.meta.head_revision_id,
    }
  }

  // 内容の近さ（見本）。つながっているかは relations と本文のパスの有無で見る（graph の見本と同じ）
  const dismissedPairs = new Set<string>()
  const similarity = createMockSimilarity(() => {
    const live = state.nodes.filter((node) => node.meta.status !== 'archived')
    const linked = (a: string, b: string) => {
      const x = live.find((node) => node.meta.id === a)
      const y = live.find((node) => node.meta.id === b)
      if (!x || !y) return false
      const relates = (from: MockNode, to: MockNode) =>
        EDGE_TYPES.some((type) => type !== 'link' && (from.meta.relations[type] ?? []).includes(to.meta.id)) || headOf(from).body.includes(to.meta.path)
      return relates(x, y) || relates(y, x)
    }
    return live.map((node) => ({ meta: node.meta, body: headOf(node).body, linked }))
  })

  const api: SynapstorApi = {
    async similarStatus() {
      return delay(similarity.status())
    },
    async similar(node, params = {}) {
      const found = similarity.similar(node, params.limit ?? LIMITS.similarLimitDefault)
      if (!found) fail(404, { code: 'NOT_FOUND', message: `${node} が見つかりません`, hint: '一覧から選び直してください' })
      if (params.measure === 'semantic') fail(400, { code: 'VALIDATION_FAILED', message: '見本では意味の近さは使えません', hint: 'Omit measure.' })
      return delay({ ...found, measure: 'lexical' as const, model: 'ngram-hash-v1 (mock)' })
    },
    async similarPairs(params = {}) {
      return delay({ measure: 'lexical' as const, model: 'ngram-hash-v1 (mock)', ...similarity.pairs(dismissedPairs, params.include_dismissed === true) })
    },
    async similarMap(params = {}) {
      return delay(similarity.map(params.dims === 3 ? 3 : 2, params.kind, params.member))
    },
    async dismissSimilar(body) {
      const key = body.a < body.b ? `${body.a}|${body.b}` : `${body.b}|${body.a}`
      if (body.undo) dismissedPairs.delete(key)
      else dismissedPairs.add(key)
      return delay(undefined)
    },
    async mergeNodes(body) {
      const keep = findNode(body.keep)
      const drop = findNode(body.drop)
      const text = body.body ?? `${headOf(keep).body.trimEnd()}\n\n## ${drop.meta.title ?? drop.meta.path} からまとめた内容\n\n> まとめ元: [${drop.meta.path}](${drop.meta.path})\n\n${headOf(drop).body.trim()}\n`
      const kept = await api.mutateNode(keep.meta.id, {
        base_rev: body.keep_base_rev,
        ops: [{ op: 'replace_body', text }],
        supersedes: [...new Set([...(keep.meta.relations.supersedes ?? []), drop.meta.id])],
        ...(body.tldr ? { tldr: body.tldr } : { tldr_unchanged_ack: true }),
      })
      const dropped = await api.archiveNode(drop.meta.id, { base_rev: body.drop_base_rev, reason: `merged into ${keep.meta.path}` })
      return { keep: kept, drop: dropped }
    },
    // --- 見本の印・ログイン・ユーザー・接続 ---
    label: '見本のデータ',
    isMock: true,

    // 見本は常にログイン済みのオーナーとして動く（serve が無いのでログインの案内を出す相手がいない）
    me: () =>
      delay({
        actor: WEB_ACTOR,
        role: 'human' as const,
        via: 'cookie' as const,
        display_name: 'synaps',
        user_role: 'owner' as const,
        is_owner: true,
        sponsor: WEB_ACTOR,
      }),
    logout: () => delay(undefined),
    issueLoginUrl: (body) =>
      delay({
        login_url: `${location.origin}/login?ticket=mock${body?.actor ? `&actor=${encodeURIComponent(body.actor)}` : ''}`,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        handoff: 'passkey' as const,
      }),
    listUsers: () => delay({ items: state.users }),
    registerUser: async (body) => {
      const raw = body.actor.trim()
      const actor = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
      if (!ACTOR_PATTERN.test(actor) || !actor.startsWith('human:')) {
        fail(400, { code: 'VALIDATION_FAILED', message: 'メンバーの名前が規則に合いません', hint: 'Pass a lowercase name like "alice".' })
      }
      if (state.users.some((u) => u.actor === actor)) {
        fail(400, { code: 'VALIDATION_FAILED', message: `メンバー ${actor} は既に登録されています`, hint: 'Use another name.' })
      }
      const now = new Date().toISOString()
      const user = {
        actor,
        display_name: body.display_name?.trim() || humanSlugOf(actor) || actor,
        role: body.role ?? 'member',
        status: 'active' as const,
        created_at: now,
        created_by: WEB_ACTOR,
        suspended_at: null,
      }
      state.users.push({ ...user, passkeys: 0, active_sessions: 0, active_tokens: 0, active_grants: 0 })
      return delay({
        user,
        login_url: `${location.origin}/login?ticket=mock-invite-${encodeURIComponent(actor)}`,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        handoff: 'passkey' as const,
      })
    },
    suspendUser: async (actor) => {
      const target = state.users.find((u) => u.actor === actor)
      if (!target) fail(404, { code: 'NOT_FOUND', message: `メンバー ${actor} が見つかりません`, hint: '一覧を読み直してください' })
      if (target.role === 'owner' && state.users.filter((u) => u.role === 'owner' && u.status === 'active').length <= 1) {
        fail(403, { code: 'FORBIDDEN', message: '最後のオーナーは停止できません', hint: 'Add another owner first.' })
      }
      const revoked = { passkeys: target.passkeys, web_sessions: target.active_sessions, api_tokens: target.active_tokens, oauth_grants: target.active_grants }
      target.status = 'suspended'
      target.suspended_at = new Date().toISOString()
      target.passkeys = 0
      target.active_sessions = 0
      target.active_tokens = 0
      target.active_grants = 0
      state.tokens = state.tokens.filter((t) => t.actor !== actor && t.issued_by !== actor)
      return delay({ user: target, revoked })
    },
    activateUser: async (actor) => {
      const target = state.users.find((u) => u.actor === actor)
      if (!target) fail(404, { code: 'NOT_FOUND', message: `メンバー ${actor} が見つかりません`, hint: '一覧を読み直してください' })
      target.status = 'active'
      target.suspended_at = null
      return delay({ user: target })
    },
    listTokens: () => delay({ items: state.tokens.map((t) => ({ ...t })) }),
    updateTokenOwner: async (id, ownerInput) => {
      const token = state.tokens.find((t) => t.id === id)
      if (!token) fail(404, { code: 'NOT_FOUND', message: `接続トークン「${id}」が見つかりません`, hint: 'Reload the token list.' })
      if (token.role !== 'agent') {
        fail(400, { code: 'VALIDATION_FAILED', message: '人のトークンの所有者は変更できません', hint: 'Only agent tokens have an assignable owner.' })
      }
      const raw = ownerInput.trim()
      const owner = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
      const targetUser = state.users.find((u) => u.actor === owner)
      if (!targetUser) fail(400, { code: 'VALIDATION_FAILED', message: `メンバー ${owner} が見つかりません`, hint: 'Choose an active registered member.' })
      if (targetUser.status !== 'active') {
        fail(400, { code: 'VALIDATION_FAILED', message: `停止中のメンバー ${owner} は所有者に設定できません`, hint: 'Choose an active member.' })
      }
      token.issued_by = owner
      for (const user of state.users) {
        user.active_tokens = state.tokens.filter((t) => t.actor === user.actor || t.issued_by === user.actor).length
      }
      return delay({ token: { ...token } })
    },
    // 見本には OAuth の接続も記録も無い（serve の publicUrl が要る機能なので）
    listOAuthGrants: () => delay({ enabled: false, items: [] }),
    revokeOAuthGrant: () => delay(undefined),
    listAuthEvents: () => delay({ items: [], next_before: null }),
    createConnectCode: (host) =>
      delay({
        code: 'MOCK-CODE-2345',
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        command: `synapstor connect ${location.origin} --code MOCK-CODE-2345`,
        script_command: `curl -fsSLo synapstor-hook.sh ${location.origin}/oauth/connect/hook.sh && sh synapstor-hook.sh connect ${location.origin} --code MOCK-CODE-2345`,
        script_sha256: '0'.repeat(64),
        host: normalizeHostName(host),
      }),
    // パスキーは本物の認証器と serve が要るので、見本では一覧が空なだけ（登録・ログインは断る）
    passkeyLoginOptions: () => passkeyUnavailable(),
    passkeyLoginVerify: () => passkeyUnavailable(),
    passkeyRegisterOptions: () => passkeyUnavailable(),
    passkeyRegisterVerify: () => passkeyUnavailable(),
    listPasskeys: () => delay({ items: [], rp_id: 'localhost', local: true, handoff: 'passkey' as const }),
    renamePasskey: () => passkeyUnavailable(),
    revokePasskey: () => passkeyUnavailable(),
    // 見本にはほかの端末のログインが無い
    revokeOtherSessions: () => delay({ ended: 0 }),

    // --- ノード（一覧・木・読み取り・書き込み・移動・保管・完全削除・活動の記録） ---
    async listNodes(params = {}) {
      // 本物の GET /api/nodes と同じ形の検査（ListNodesQuery）。見本で通って本番で 400 になる呼び出しを見本の段階で落とす
      const parsedQuery = ListNodesQuery.safeParse({ ...params, status: params.status?.join(','), tags: params.tags?.join(',') })
      if (!parsedQuery.success) {
        fail(400, { code: 'VALIDATION_FAILED', message: 'list_nodes の入力が不正です', hint: parsedQuery.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') })
      }
      const statuses = params.status ?? ['draft', 'active']
      let items = state.nodes.filter((node) => statuses.includes(node.meta.status))
      if (params.kind) items = items.filter((node) => node.meta.kind === params.kind)
      if (params.path_prefix) items = items.filter((node) => node.meta.path.startsWith(params.path_prefix ?? ''))
      if (params.tags?.length) items = items.filter((node) => params.tags?.every((tag) => node.meta.tags.includes(tag)))
      if (params.query) items = items.filter((node) => matches(node.meta, headOf(node).body, params.query ?? ''))
      const limit = params.limit ?? 100
      const summaries: NodeSummary[] = items
        .slice(0, limit)
        .map(({ meta }) => nodeSummaryOf(meta))
      return delay({ items: summaries, next_cursor: null, total_est: items.length })
    },

    // 本物（core.listTree）と同じ段の切り出しと並び。保管済みは出さない
    async tree(parent = '', status = ['draft', 'active', 'deprecated']) {
      const base = `${parent.replace(/\/+$/, '')}/`
      const live = state.nodes.filter((node) => node.meta.status !== 'archived' && (status as readonly string[]).includes(node.meta.status))
      const groups = new Map<string, { node: NodeSummary | null; descendants: number }>()
      for (const { meta } of live) {
        if (!meta.path.startsWith(base) || meta.path === base) continue
        const rest = meta.path.slice(base.length)
        const cut = rest.indexOf('/')
        const name = cut < 0 ? rest : rest.slice(0, cut)
        const group = groups.get(name) ?? { node: null, descendants: 0 }
        if (cut < 0) group.node = nodeSummaryOf(meta)
        else group.descendants++
        groups.set(name, group)
      }
      const children = [...groups].map(([name, group]) => ({ name, path: `${base}${name}`, ...group }))
      children.sort((a, b) => (a.descendants > 0 ? 0 : 1) - (b.descendants > 0 ? 0 : 1) || a.name.localeCompare(b.name, 'ja'))
      return delay({ parent: base.slice(0, -1), children, total: live.length })
    },

    async lookupNodes({ paths = [], ids = [] }) {
      const items = state.nodes
        .filter(({ meta }) => meta.status !== 'archived' && (paths.includes(meta.path) || ids.includes(meta.id)))
        .map(({ meta }) => nodeSummaryOf(meta))
      return delay({ items })
    },

    async resolveNode(path) {
      // 見本は移動の記録（change_log の from_path）を持たないので、生きたもの → 保管済みの順だけ引く
      const live = state.nodes.find(({ meta }) => meta.path === path && meta.status !== 'archived')
      const archived = state.nodes.filter(({ meta }) => meta.path === path && meta.status === 'archived').at(-1)
      const found = live ?? archived
      if (!found) fail(404, { code: 'NOT_FOUND', message: `ノード「${path}」が見つかりません`, hint: '一覧から選び直してください', did_you_mean: [] })
      return delay({ node: nodeSummaryOf(found!.meta) })
    },

    async getNode(id, rev) {
      const node = findNode(id)
      const revision = rev ? node.revisions.find((candidate) => candidate.rev === rev) : headOf(node)
      if (!revision) fail(404, { code: 'NOT_FOUND', message: `r${rev} はありません`, hint: '版の一覧から選んでください' })
      const response: GetNodeResponse = {
        node: node.meta,
        body: revision.body,
        outline: outlineOf(revision.body),
        backlinks: state.nodes
          .filter((other) => other !== node && headOf(other).body.includes(node.meta.path))
          .map((other) => ({ node_id: other.meta.id, path: other.meta.path, type: 'link' as const })),
        pending_proposals: node.revisions.filter((candidate) => candidate.state === 'proposed').length,
        lease: node.lease ?? null,
      }
      if (node.meta.status === 'deprecated') {
        // 本物は head から deprecated が続く間さかのぼった最初の版を記録にする。見本は head の版で足りる
        const head = headOf(node)
        const tag = node.meta.tags.find((t) => t.startsWith('lifecycle:'))?.slice('lifecycle:'.length) as Lifecycle | undefined
        response.deprecated = { rev: head.rev, revision_id: head.id, at: head.created_at, by: head.author, reason: head.message, lifecycle: tag ?? null, successors: [] }
      }
      if (node.meta.status === 'archived') {
        const head = headOf(node)
        response.archived = { rev: head.rev, revision_id: head.id, at: head.created_at, by: head.author, reason: head.message }
      }
      return delay(response)
    },

    // 本物（core.healthReport）と同じ判定の関数（runHealth）を使う。辺・本文のリンク・秘密の形は見本では数えない（索引を持たないため）
    async healthReport(params = {}) {
      const live = state.nodes.filter((node) => node.meta.status !== 'archived')
      const settings = live.find((node) => node.meta.path === HEALTH_SETTINGS_PATH)
      const nodes = live.map((node) => ({
        id: node.meta.id,
        path: node.meta.path,
        kind: node.meta.kind,
        status: node.meta.status as 'draft' | 'active' | 'deprecated',
        tags: node.meta.tags,
        updated_at: node.meta.updated_at,
      }))
      const settingsNode = settings ? { id: settings.meta.id, status: settings.meta.status as 'draft' | 'active' | 'deprecated', body: headOf(settings).body } : null
      const result = runHealth({ nodes, edges: [], linkTargets: [] }, settingsNode, new Date())
      const response: HealthResponse = summarizeHealth(result.findings, params, { generated_at: new Date().toISOString(), nodes: nodes.length, settings: result.settings })
      return delay(response)
    },
    // 本物（core.listDesigns）と同じく、直下の active を毎回同じ検査に通し、通らないものは invalid に分ける
    async listDesigns() {
      const response: DesignsResponse = { designs: [], invalid: [] }
      for (const node of state.nodes) {
        const name = designNameFromPath(node.meta.path)
        if (name === null || node.meta.status !== 'active') continue
        const result = validateDesignBody(headOf(node).body)
        if (!result.ok) response.invalid.push({ name, path: node.meta.path, errors: result.errors })
        else response.designs.push({ name, path: node.meta.path, id: node.meta.id, rev: node.meta.rev, title: node.meta.title ?? null, status: node.meta.status, design: result.design })
      }
      const order = (name: string) => (name === DEFAULT_DESIGN_NAME ? '' : name)
      response.designs.sort((a, b) => order(a.name).localeCompare(order(b.name)))
      return delay(response)
    },

    async graph(params = {}) {
      const live = state.nodes.filter((node) => node.meta.status !== 'archived')
      const toGraphNode = ({ meta }: MockNode): GraphNode => ({
        id: meta.id,
        kind: meta.kind,
        path: meta.path,
        status: meta.status,
        rev: meta.rev,
        tags: meta.tags,
        tldr: meta.tldr,
        ...(meta.title !== undefined ? { title: meta.title } : {}),
      })
      // 本物は本文を markdown-core で解析してリンクを拾う。見本は被リンク（getNode）と同じく、パスを含むかで見る
      const edges: GraphEdge[] = []
      for (const node of live) {
        for (const type of EDGE_TYPES) {
          if (type === 'link') continue
          for (const dst of node.meta.relations[type] ?? []) edges.push({ src: node.meta.id, dst, type })
        }
        const body = headOf(node).body
        for (const other of live) {
          if (other !== node && body.includes(other.meta.path)) edges.push({ src: node.meta.id, dst: other.meta.id, type: 'link' })
        }
      }
      let root: GraphNode | undefined
      if (params.ref) {
        const found = state.nodes.find((node) => node.meta.id === params.ref || node.meta.path === params.ref)
        if (!found) fail(404, { code: 'NOT_FOUND', message: `${params.ref} が見つかりません`, hint: '木から選び直してください' })
        root = toGraphNode(found)
      }
      return delay(
        selectGraph(
          { nodes: live.map(toGraphNode), edges },
          {
            ...(root ? { root } : {}),
            depth: params.depth,
            direction: params.direction,
            types: params.types,
            kind: params.kind,
            tags: params.tags,
            pathPrefix: params.path_prefix,
            ...(params.member ? { only: new Set(live.filter(({ meta }) => (meta.sponsor ?? meta.created_by) === params.member).map(({ meta }) => meta.id)) } : {}),
            limit: Math.min(params.limit ?? LIMITS.graphNodesWebDefault, LIMITS.graphNodesWebMax),
          },
        ),
      )
    },

    async createQuickTodo(body) {
      const now = new Date().toISOString()
      const title = body.text.split('\n')[0]?.trim() ?? '無題'
      const id = mockUlid(Date.now())
      const tags = ['state:todo', 'quick-memo']
      if (body.prio) tags.push(`prio:${body.prio}`)
      if (body.assignee) tags.push(humanAssigneeTag(body.assignee))
      else if (body.for_human) tags.push('assignee:human')
      return this.createNode({
        path: `/tasks/inbox/${now.slice(0, 10).replace(/-/g, '')}-${id.slice(-6).toLowerCase()}`,
        kind: 'task',
        title,
        tldr: title,
        tags,
        status: 'draft',
        body: `# ${title}\n\n${body.text}\n`,
      })
    },

    async createNode(request) {
      // from_template（decisions §59）は core と同じ shared の置き換えで埋める
      const source = request.from_template ? state.nodes.find((node) => node.meta.id === request.from_template || node.meta.path === request.from_template) : undefined
      if (request.from_template && (!source || !isTemplate(source.meta.tags))) {
        fail(400, { code: 'VALIDATION_FAILED', message: `${request.from_template} はテンプレートではありません`, hint: 'タグ template のノードを選んでください', issues: [{ path: 'from_template', message: 'not a template' }] })
      }
      const expanded = source
        ? expandTemplate({ ...source.meta, body: source.revisions[source.revisions.length - 1]!.body }, templateValues(new Date()))
        : undefined
      const body = {
        ...request,
        path: request.path ?? expanded?.path ?? '',
        kind: request.kind ?? expanded?.kind ?? '',
        tldr: request.tldr ?? expanded?.tldr ?? '',
        body: request.body ?? expanded?.body ?? '',
        title: request.title ?? expanded?.title,
        tags: request.tags ?? expanded?.tags,
      }
      if (!body.path || !body.kind || !body.tldr) {
        fail(400, { code: 'VALIDATION_FAILED', message: 'path・kind・tldr が要ります', hint: 'path・kind・tldr を渡してください', issues: [{ path: 'path', message: 'required' }] })
      }
      checkDesign(body.path, body.status ?? 'draft', body.body)
      if (state.nodes.some((node) => node.meta.path === body.path)) {
        fail(400, { code: 'VALIDATION_FAILED', message: `${body.path} は既にあります`, hint: '別のパスにしてください', issues: [{ path: 'path', message: '重複しています' }] })
      }
      const now = new Date().toISOString()
      const id = mockUlid(Date.now())
      const revision: Revision = {
        id: mockUlid(Date.now()),
        node_id: id,
        rev: 1,
        parent_revision_id: null,
        state: 'applied',
        author: WEB_ACTOR,
        sponsor: WEB_ACTOR,
        source: 'web',
        message: null,
        idempotency_key: body.idempotency_key ?? null,
        created_at: now,
        path: body.path,
        kind: body.kind,
        title: body.title,
        tldr: body.tldr,
        tags: body.tags ?? [],
        status: body.status ?? 'draft',
        relations: {},
        protected: false,
        body: body.body,
      }
      const node: MockNode = {
        revisions: [revision],
        meta: { id, path: body.path, kind: body.kind, title: body.title, tldr: body.tldr, tags: body.tags ?? [], status: body.status ?? 'draft', author: WEB_ACTOR, created_by: WEB_ACTOR, sponsor: WEB_ACTOR, relations: {}, rev: 1, head_revision_id: revision.id, protected: false, created_at: now, updated_at: now },
      }
      state.nodes.push(node)
      record('created', node, WEB_ACTOR, revision.id)
      const result: MutationResult = { outcome: 'applied', node: node.meta, revision: summaryOf(revision) }
      return delay(result)
    },

    async mutateNode(id, body) {
      const node = findNode(id)
      const head = headOf(node)
      if (body.base_rev !== node.meta.rev) {
        const base = node.revisions.find((rev) => rev.rev === body.base_rev)
        fail(409, {
          code: 'REVISION_CONFLICT',
          message: `r${body.base_rev} を土台にした変更ですが、いまは r${node.meta.rev} です`,
          hint: '最新の版を読み直し、差分を見て変更を合わせてから保存し直してください',
          conflict: {
            base_rev: body.base_rev,
            head_rev: node.meta.rev,
            head_revision_id: head.id,
            diff_base_to_head: base ? unifiedDiff(node.meta.path, base.body, head.body).slice(0, 2000) : undefined,
          },
        })
      }

      let text = head.body
      let path = head.path
      for (const op of body.ops ?? []) {
        if (op.op === 'replace_body') text = op.text ?? ''
        else if (op.op === 'append') text = `${text.replace(/\n*$/, '\n\n')}${op.text ?? ''}`
        else if (op.op === 'move') path = op.new_path ?? path
        else fail(400, { code: 'VALIDATION_FAILED', message: `見本の API は ${op.op} を扱いません`, hint: 'replace_body か append を使ってください' })
      }
      checkDesign(path, body.status ?? head.status, text)
      const bodyChanged = text !== head.body
      if (bodyChanged && body.tldr === undefined && !body.tldr_unchanged_ack) {
        fail(422, {
          code: 'TLDR_STALE',
          message: '本文を変えましたが、要約（tldr）が前のままです',
          hint: '要約を書き直すか、「要約はこのままでよい」を選んでください',
        })
      }

      const revision: Revision = {
        ...head,
        id: mockUlid(Date.now()),
        rev: nextRev(node),
        parent_revision_id: head.id,
        state: 'applied',
        author: WEB_ACTOR,
        sponsor: WEB_ACTOR,
        source: 'web',
        message: body.reason ?? null,
        idempotency_key: body.idempotency_key ?? null,
        created_at: new Date().toISOString(),
        path,
        title: body.title ?? head.title,
        tldr: body.tldr ?? head.tldr,
        tags: body.tags ?? head.tags,
        status: body.status ?? head.status,
        body: text,
      }
      node.revisions.push(revision)
      applyRevision(node, revision)
      record(path !== head.path ? 'moved' : 'updated', node, WEB_ACTOR, revision.id)
      const result: MutationResult = { outcome: 'applied', node: node.meta, revision: summaryOf(revision) }
      return delay(result)
    },

    // 移動（見本）。本物（core.moveNode）と同じ形の計画を返すが、相対リンクと警告は簡略化している
    async moveNode(id, body) {
      const root = findNode(id)
      if (body.base_rev !== root.meta.rev) {
        fail(409, { code: 'REVISION_CONFLICT', message: '先に別の変更が入りました', hint: '読み直してから移してください', conflict: { base_rev: body.base_rev, head_rev: root.meta.rev, head_revision_id: root.meta.head_revision_id } })
      }
      const from = root.meta.path
      const to = body.new_path
      const withChildren = body.with_children ?? true
      if (to === from) fail(400, { code: 'VALIDATION_FAILED', message: '移動先が今のパスと同じです', hint: '別のパスにしてください' })
      if (withChildren && to.startsWith(`${from}/`)) fail(400, { code: 'VALIDATION_FAILED', message: '自分の下へは移せません', hint: '別のパスにするか、下のノードを残してください' })
      const live = state.nodes.filter((node) => node.meta.status !== 'archived')
      const under = live.filter((node) => node.meta.path.startsWith(`${from}/`)).sort((a, b) => (a.meta.path < b.meta.path ? -1 : 1))
      const moving = [root, ...(withChildren ? under : [])]
      const moved = new Map(moving.map((node) => [node.meta.path, node.meta.path === from ? to : `${to}${node.meta.path.slice(from.length)}`]))
      const movedIds = new Set(moving.map((node) => node.meta.id))
      const plan: MovePlan = { from, to, moves: [], rewrites: [], blocked: [], warnings: [], too_many: false, children_left: withChildren ? 0 : under.length }
      const bodies = new Map<string, { body: string; links: number }>()
      if (body.rewrite_links ?? true) {
        for (const node of live) {
          const result = rewriteLinks(headOf(node).body, { path: (path) => moved.get(path) ?? path })
          if (result.rewritten > 0) bodies.set(node.meta.id, { body: result.body, links: result.rewritten })
        }
      }
      for (const node of moving) {
        const next = moved.get(node.meta.path)!
        const existing = live.find((other) => other.meta.path === next && !movedIds.has(other.meta.id))
        if (existing) plan.blocked.push({ from: node.meta.path, to: next, existing_id: existing.meta.id })
        plan.moves.push({ id: node.meta.id, from: node.meta.path, to: next, rev: node.meta.rev, links: bodies.get(node.meta.id)?.links ?? 0 })
        if (/\/index$/.test(node.meta.path) || /^\/projects\/[^/]+$/.test(node.meta.path) || node.meta.path.startsWith('/ops')) {
          plan.warnings.push({ code: 'entry_path', id: node.meta.id, path: node.meta.path, message: '入口のパスです。リポジトリの AGENTS.md などが今のパスを指していると、古いパスからの転送は無いので辿れなくなります', confirm: true })
        }
      }
      for (const node of live) {
        const entry = bodies.get(node.meta.id)
        if (entry && !movedIds.has(node.meta.id)) plan.rewrites.push({ id: node.meta.id, path: node.meta.path, rev: node.meta.rev, links: entry.links })
      }
      if (body.dry_run) return delay({ plan, applied: false, rev: root.meta.rev })
      if (plan.blocked.length > 0) fail(400, { code: 'VALIDATION_FAILED', message: '移動先のパスが既に使われています', hint: '別のパスにしてください' })
      if (plan.warnings.some((w) => w.confirm) && !body.confirm) fail(400, { code: 'VALIDATION_FAILED', message: '確かめが要る警告があります', hint: '警告を確かめてから実行してください' })
      const reason = body.reason?.trim() || `移動: ${from} → ${to}`
      for (const node of moving) {
        const entry = bodies.get(node.meta.id)
        await api.mutateNode(node.meta.id, {
          base_rev: node.meta.rev,
          reason,
          ops: [...(entry ? [{ op: 'replace_body' as const, text: entry.body }] : []), { op: 'move' as const, new_path: moved.get(node.meta.path)! }],
          ...(entry ? { tldr_unchanged_ack: true } : {}),
        })
      }
      for (const item of plan.rewrites) {
        await api.mutateNode(item.id, { base_rev: item.rev, reason: `リンクの書き換え（${from} → ${to} の移動に合わせて）`, ops: [{ op: 'replace_body', text: bodies.get(item.id)!.body }], tldr_unchanged_ack: true })
      }
      return delay({ plan, applied: true, rev: root.meta.rev })
    },

    async archiveNode(id, body) {
      const node = findNode(id)
      if (body.base_rev !== node.meta.rev) {
        fail(409, { code: 'REVISION_CONFLICT', message: '先に別の変更が入りました', hint: '読み直してから保管してください', conflict: { base_rev: body.base_rev, head_rev: node.meta.rev, head_revision_id: node.meta.head_revision_id } })
      }
      const head = headOf(node)
      const revision: Revision = { ...head, id: mockUlid(Date.now()), rev: nextRev(node), parent_revision_id: head.id, author: WEB_ACTOR, source: 'web', message: body.reason, created_at: new Date().toISOString(), status: 'archived' }
      node.revisions.push(revision)
      applyRevision(node, revision)
      record('archived', node, WEB_ACTOR, revision.id)
      return delay({ outcome: 'applied' as const, node: node.meta, revision: summaryOf(revision) })
    },

    async restoreNode(id, body) {
      const node = findNode(id)
      if (node.meta.status !== 'archived') fail(400, { code: 'VALIDATION_FAILED', message: '保管済みではありません', hint: '削除したノードだけ戻せます' })
      if (body.base_rev !== node.meta.rev) {
        fail(409, { code: 'REVISION_CONFLICT', message: '先に別の変更が入りました', hint: '読み直してから戻してください', conflict: { base_rev: body.base_rev, head_rev: node.meta.rev, head_revision_id: node.meta.head_revision_id } })
      }
      const head = headOf(node)
      const before = node.revisions.find((rev) => rev.id === head.parent_revision_id)
      const status = before && before.status !== 'archived' ? before.status : 'active'
      const revision: Revision = { ...head, id: mockUlid(Date.now()), rev: nextRev(node), parent_revision_id: head.id, author: WEB_ACTOR, source: 'web', message: body.reason, created_at: new Date().toISOString(), status }
      node.revisions.push(revision)
      applyRevision(node, revision)
      record('updated', node, WEB_ACTOR, revision.id)
      return delay({ outcome: 'applied' as const, node: node.meta, revision: summaryOf(revision) })
    },

    async setProtected(id, body) {
      const node = findNode(id)
      if (node.meta.status === 'archived') fail(400, { code: 'VALIDATION_FAILED', message: '保管済みのノードは保護できません', hint: '元に戻してから保護してください' })
      if (body.base_rev !== node.meta.rev) {
        fail(409, { code: 'REVISION_CONFLICT', message: '先に別の変更が入りました', hint: '読み直してから保護してください', conflict: { base_rev: body.base_rev, head_rev: node.meta.rev, head_revision_id: node.meta.head_revision_id } })
      }
      const head = headOf(node)
      // 本物と同じく、既にその状態なら版を積まない（待っている変更提案を無駄に衝突させない）
      if (node.meta.protected === body.protected) return delay({ outcome: 'applied' as const, node: node.meta, revision: summaryOf(head) })
      const revision: Revision = { ...head, id: mockUlid(Date.now()), rev: nextRev(node), parent_revision_id: head.id, author: WEB_ACTOR, source: 'web', message: body.reason ?? null, created_at: new Date().toISOString(), protected: body.protected }
      node.revisions.push(revision)
      applyRevision(node, revision)
      record('updated', node, WEB_ACTOR, revision.id)
      return delay({ outcome: 'applied' as const, node: node.meta, revision: summaryOf(revision) })
    },

    async purgeNode(id, body) {
      const node = findNode(id)
      if (body.base_rev !== node.meta.rev) {
        fail(409, { code: 'REVISION_CONFLICT', message: '先に別の変更が入りました', hint: '読み直してください', conflict: { base_rev: body.base_rev, head_rev: node.meta.rev, head_revision_id: node.meta.head_revision_id } })
      }
      const { path } = node.meta
      const blockers: PurgeBlocker[] = []
      if (node.meta.status !== 'deprecated' && node.meta.status !== 'archived') {
        blockers.push({ kind: 'status', message: '完全に消せるのは引退・保管済みのノードだけです。先に引退にするか削除してください' })
      }
      // 本物は関係と link_targets で見る。見本は被リンク（getNode）と同じく、本文がパスを含むかで見る
      for (const other of state.nodes) {
        if (other === node || other.meta.status === 'archived' || !headOf(other).body.includes(`(${path})`)) continue
        blockers.push({ kind: 'link', node_id: other.meta.id, path: other.meta.path, message: `${other.meta.path} の本文がリンクしています` })
      }
      const { kind, title, status, rev } = node.meta
      const plan: PurgePlan = {
        node: { id, path, kind, ...(title !== undefined ? { title } : {}), status, rev },
        revisions: node.revisions.length,
        proposals: node.revisions.filter((revision) => revision.state === 'proposed').length,
        attachments: 0,
        blockers,
      }
      if (body.dry_run) return delay({ dry_run: true, plan })
      if (body.confirm_path !== path) fail(400, { code: 'VALIDATION_FAILED', message: '確認のパスがノードのパスと違います', hint: `${path} と打ち込んでください` })
      if (!body.reason?.trim()) fail(400, { code: 'VALIDATION_FAILED', message: '理由を書いてください', hint: '理由は記録に残ります' })
      if (blockers.length > 0) fail(400, { code: 'VALIDATION_FAILED', message: `${path} は完全に消せません: ${blockers.map((b) => b.message).join('、')}`, hint: '先にリンク・関係を外してください' })
      const record: PurgeRecord = {
        seq: purges.length + 1,
        node_id: id,
        path,
        ...(title !== undefined ? { title } : {}),
        kind,
        status_before: status as 'deprecated' | 'archived',
        revisions: node.revisions.length,
        purged_by: WEB_ACTOR,
        reason: body.reason!.trim(),
        purged_at: new Date().toISOString(),
      }
      purges.push(record)
      state.nodes = state.nodes.filter((other) => other !== node)
      state.changes = state.changes.filter((change) => change.node_id !== id)
      return delay({ dry_run: false, plan, record })
    },

    async listPurgeLog(params = {}) {
      const before = params.before ?? Number.MAX_SAFE_INTEGER
      const limit = params.limit ?? 50
      const after = [...purges].reverse().filter((record) => record.seq < before)
      const page = after.slice(0, limit)
      return delay({ items: page, next_before: after.length > limit ? (page[page.length - 1]?.seq ?? null) : null })
    },

    async listArchiveLog(params = {}) {
      const entries: ArchiveLogEntry[] = []
      for (const node of state.nodes) {
        for (const revision of node.revisions) {
          if (revision.state !== 'applied') continue
          const parent = node.revisions.find((rev) => rev.id === revision.parent_revision_id)
          const action = revision.status === 'archived' ? 'archived' : parent?.status === 'archived' ? 'restored' : null
          if (!action) continue
          const { id, path, kind, title, rev, status } = node.meta
          entries.push({ action, revision: summaryOf(revision), node: { id, path, kind, ...(title !== undefined ? { title } : {}), rev, status } })
        }
      }
      entries.sort((x, y) => (x.revision.id < y.revision.id ? 1 : -1))
      const after = params.cursor ? entries.filter((entry) => entry.revision.id < (params.cursor ?? '')) : entries
      const limit = params.limit ?? 50
      const page = after.slice(0, limit)
      return delay({ items: page, next_cursor: after.length > limit ? (page[page.length - 1]?.revision.id ?? null) : null })
    },

    async listActivity(params = {}) {
      // 見本の change_log は payload を持たないので、担当（lease）は出ない。呼びわけは版の status の比較で本物に合わせる
      const groups = params.groups ?? ['edit', 'review', 'retire']
      const groupOf = (action: ActivityAction) =>
        action === 'lease' ? 'lease' : ['retired', 'archived', 'restored'].includes(action) ? 'retire' : ['created', 'updated', 'moved'].includes(action) ? 'edit' : 'review'
      const items: ActivityItem[] = []
      for (const change of [...state.changes].sort((x, y) => y.seq - x.seq)) {
        const node = state.nodes.find((n) => n.meta.id === change.node_id)
        if (!node) continue
        const revision = node.revisions.find((rev) => rev.id === change.revision_id) ?? null
        const parent = revision ? node.revisions.find((rev) => rev.id === revision.parent_revision_id) : undefined
        let action: ActivityAction = change.kind
        if (change.kind === 'updated' && revision && parent?.status === 'archived' && revision.status !== 'archived') action = 'restored'
        else if (change.kind === 'updated' && revision?.status === 'deprecated' && parent?.status !== 'deprecated') action = 'retired'
        if (!groups.includes(groupOf(action))) continue
        const owner = change.actor.startsWith('human:') ? change.actor : revision?.author === change.actor ? revision.sponsor : null
        if (params.member && owner !== params.member) continue
        const { id, path, kind, title, tldr, rev, status } = node.meta
        items.push({
          seq: change.seq,
          at: change.at,
          action,
          actor: change.actor,
          sponsor: (revision?.sponsor ?? null) as Actor | null,
          ...(revision && ['approved', 'rejected', 'conflicted'].includes(action) && revision.author !== change.actor ? { proposer: revision.author as Actor } : {}),
          path: change.path,
          revision: revision ? { id: revision.id, rev: revision.rev, state: revision.state, title: revision.title, tldr: revision.tldr, message: revision.message } : null,
          node: { id, path, kind, ...(title !== undefined ? { title } : {}), tldr, rev, status },
        })
      }
      const limit = params.limit ?? 50
      if (params.view === 'all') {
        const after = params.cursor ? items.filter((item) => item.seq < Number(params.cursor)) : items
        const page = after.slice(0, limit)
        return delay({ items: page, next_cursor: after.length > limit ? String(page[page.length - 1]?.seq) : null })
      }
      const seen = new Set<string>()
      return delay({ items: items.filter((item) => !seen.has(item.node.id) && seen.add(item.node.id)).slice(0, limit), next_cursor: null })
    },

    async releaseTask(id) {
      const node = findNode(id)
      const meta = { id: node.meta.id, path: node.meta.path, rev: node.meta.rev }
      if (!node.lease?.live) return delay({ outcome: 'already_free' as const, node: meta, lease: node.lease ?? null, forced: false, revision_rev: null })
      const now = new Date().toISOString()
      node.lease = { ...node.lease, released_at: now, released_by: WEB_ACTOR, live: false, free_reason: 'released' }
      return delay({ outcome: 'released' as const, node: meta, lease: node.lease, forced: true, revision_rev: null })
    },

    // --- 版・差分・提案 ---
    async listRevisions(nodeId, params = {}) {
      const node = findNode(nodeId)
      let items = [...node.revisions].sort((x, y) => y.rev - x.rev)
      if (params.state) items = items.filter((rev) => rev.state === params.state)
      if (params.before_rev) items = items.filter((rev) => rev.rev < (params.before_rev ?? 0))
      const limit = params.limit ?? 50
      const page = items.slice(0, limit)
      return delay({ items: page.map(summaryOf), next_before_rev: items.length > limit ? (page[page.length - 1]?.rev ?? null) : null })
    },

    async getRevision(revisionId) {
      const [, revision] = findRevision(revisionId)
      return delay({ revision })
    },

    async diff(nodeId, from, to) {
      const node = findNode(nodeId)
      const target = to ?? node.meta.rev
      const a = node.revisions.find((rev) => rev.rev === from)
      const b = node.revisions.find((rev) => rev.rev === target)
      if (!a || !b) fail(404, { code: 'NOT_FOUND', message: `r${from} か r${target} がありません`, hint: '版の一覧から選んでください' })
      const response: DiffResponse = { node_id: nodeId, from_rev: from, to_rev: target, diff: unifiedDiff(node.meta.path, a.body, b.body), meta_changes: metaChanges(a, b) }
      return delay(response)
    },

    async listProposals(params = {}) {
      const wanted = params.state ?? 'proposed'
      const items = state.nodes
        .flatMap((node) => node.revisions.filter((rev) => rev.state === wanted).map((rev) => proposalOf(node, rev)))
        .filter((item) => !params.node_id || item.node.id === params.node_id)
        .filter((item) => !params.author || item.revision.author === params.author)
        .sort((x, y) => Date.parse(y.revision.created_at) - Date.parse(x.revision.created_at))
      const pending_total = state.nodes
        .flatMap((node) => node.revisions.filter((rev) => rev.state === 'proposed').map((rev) => ({ node, rev })))
        .filter(({ node }) => !params.node_id || node.meta.id === params.node_id)
        .filter(({ rev }) => !params.author || rev.author === params.author).length
      return delay({ items, next_cursor: null, pending_total })
    },

    async mergePreview(revisionId) {
      // モックは 3 方向マージを持たない（core の merge.ts は Node 側）。土台が古い提案はいつも衝突として見せ、
      // 画面の「衝突の箇所」と「従来の承認」の分岐を確かめられるようにする
      const [node, revision] = findRevision(revisionId)
      const parent = node.revisions.find((rev) => rev.id === revision.parent_revision_id)
      const head = headOf(node)
      const stale = revision.parent_revision_id !== node.meta.head_revision_id
      const response: MergePreviewResponse = {
        revision_id: revision.id,
        state: revision.state,
        base_rev: parent?.rev ?? 0,
        head_rev: node.meta.rev,
        stale,
        mergeable: revision.state === 'proposed' && !stale,
        unchanged: false,
        merged_diff: !stale ? unifiedDiff(node.meta.path, head.body, revision.body) : '',
        meta_changes: !stale ? metaChanges(head, revision) : [],
        conflicts: stale ? [{ field: 'body', reason: 'overlap', base_from: 1, base_to: 2, message: '同じところを両側が変えています' }] : [],
        warnings: [],
      }
      return delay(response)
    },

    async approveProposal(revisionId, body) {
      const [node, revision] = findRevision(revisionId)
      if (revision.state !== 'proposed') fail(400, { code: 'VALIDATION_FAILED', message: 'この変更提案は処理済みです', hint: '受信箱を読み直してください' })
      if (body.head_rev !== undefined && body.head_rev !== node.meta.rev) {
        fail(409, { code: 'REVISION_CONFLICT', message: `確認したあとに r${node.meta.rev} に進みました`, hint: 'マージの結果を見直してください' })
      }
      if (revision.parent_revision_id !== node.meta.head_revision_id) {
        // decisions §7: 土台が head でなければ conflicted。人が手で合わせ直す
        revision.state = 'conflicted'
        record('conflicted', node, WEB_ACTOR, revision.id)
      } else {
        revision.state = 'applied'
        applyRevision(node, revision)
        record('approved', node, WEB_ACTOR, revision.id)
      }
      if (body.comment) revision.message = `${revision.message ?? ''}（承認時のコメント: ${body.comment}）`
      const result: ReviewResult = { outcome: revision.state === 'applied' ? 'applied' : 'conflicted', revision: summaryOf(revision), node: node.meta }
      return delay(result)
    },

    async rejectProposal(revisionId) {
      const [node, revision] = findRevision(revisionId)
      if (revision.state !== 'proposed') fail(400, { code: 'VALIDATION_FAILED', message: 'この変更提案は処理済みです', hint: '受信箱を読み直してください' })
      revision.state = 'rejected'
      record('rejected', node, WEB_ACTOR, revision.id)
      const result: ReviewResult = { outcome: 'rejected', revision: summaryOf(revision), node: node.meta }
      return delay(result)
    },

    // --- 状況・作業コピー（decisions §29） ---
    async listSessions(params = {}) {
      tickSessions()
      let items = state.sessions.map(sessionView)
      if (params.state) items = items.filter((session) => session.state === params.state)
      if (params.host) items = items.filter((session) => session.host === params.host)
      return delay({ items: items.slice(0, params.limit ?? 50) })
    },

    async dashboard() {
      tickSessions()
      const live = state.nodes.filter((node) => node.meta.status !== 'archived')
      return delay({
        generated_at: new Date().toISOString(),
        projects: live.filter((node) => node.meta.kind === 'project').map(statusView),
        apps: live.filter((node) => node.meta.kind === 'app').map(statusView),
        sessions: state.sessions.map(sessionView).sort((x, y) => Date.parse(y.last_seen_at) - Date.parse(x.last_seen_at)),
        hosts: mockHosts(state.sessions.map(sessionView)),
        users: state.users.map(({ passkeys: _p, active_sessions: _s, active_tokens: _t, active_grants: _g, ...u }) => u),
        pending_proposals: state.nodes.reduce((sum, node) => sum + node.revisions.filter((rev) => rev.state === 'proposed').length, 0),
        todos: summarizeTodos(
          live.map((node) => toTodoView(node.meta, node.lease ?? null)).filter((view): view is TodoView => view !== null),
          { viewer: WEB_ACTOR },
        ),
        pins: pinViews(),
        local_changes: state.worktrees.filter((w) => !w.gone_at && worktreeHasLocalChanges(w)),
        failing_pulls: state.pulls.filter((p) => p.state === 'open' && p.ci === 'failure').length,
        recent_changes: [...state.changes].sort((x, y) => y.seq - x.seq).slice(0, 20),
      })
    },

    // ピン（decisions §45）。本物と同じく二度押しは何もせず、上限で断る
    async listPins() {
      return delay(pinsResponse())
    },
    async pinNode(id) {
      const node = findNode(id)
      if (!pinned.some((p) => p.id === node.meta.id)) {
        if (pinned.length >= PIN_LIMIT) {
          fail(400, { code: 'VALIDATION_FAILED', message: `ピンは ${PIN_LIMIT} 件までです。どれかを外してから置いてください`, hint: `Unpin one of your ${PIN_LIMIT} pins first.` })
        }
        pinned.unshift({ id: node.meta.id, at: new Date().toISOString() })
      }
      return delay(pinsResponse())
    },
    async unpinNode(id) {
      const index = pinned.findIndex((p) => p.id === id)
      if (index >= 0) pinned.splice(index, 1)
      return delay(pinsResponse())
    },

    // 読まれ方（decisions §57）
    async usage(params) {
      return delay(usage.usage(params))
    },
    async nodeUsage(id, params) {
      findNode(id)
      return delay(usage.nodeUsage(id, params))
    },
    async recordRead(id) {
      findNode(id)
      return delay(usage.recordRead(id))
    },

    // リンクカード（decisions §48）。見本は外へ行かず、知っているホストだけ控えがあることにする
    async listLinkCards(urls) {
      const items: LinkCardView[] = []
      for (const url of urls) {
        let host: string
        try {
          host = new URL(url).hostname
        } catch {
          continue
        }
        const at = new Date().toISOString()
        const matchesDomain = (domain: string) => host === domain || host.endsWith(`.${domain}`)
        if (host === 'x.com' || host === 'twitter.com') {
          // 見本の画像の URL（本物と同じ形。見本の dev サーバーは配らないので、画面の確認では差し替える）
          const img = (n: number, width: number, height: number, video: number | null = null) => ({
            url: `/api/link-cards/images/${String(n).repeat(64)}`,
            width,
            height,
            video_url: video === null ? null : `/api/link-cards/videos/${String(video).repeat(64)}`,
            loop: false,
          })
          items.push({ url, state: 'ok', provider: 'x', site_name: 'X', title: null, description: 'リンクカードの見本です。投稿の写真と動画も並べて出します。', author: 'synapstor', fetched_at: at, images: [img(1, 1200, 900), img(2, 1280, 720, 4)], media: 'video' })
        } else if (host === 'youtu.be' || matchesDomain('youtube.com')) {
          items.push({ url, state: 'ok', provider: 'youtube', site_name: 'YouTube', title: '動画の題名（見本）', description: null, author: 'チャンネル名', fetched_at: at, images: [{ url: `/api/link-cards/images/${'5'.repeat(64)}`, width: 480, height: 360, video_url: null, loop: false }], media: 'video' })
        } else if (matchesDomain('qiita.com') || matchesDomain('example.com')) {
          const isQiita = matchesDomain('qiita.com')
          items.push({ url, state: 'ok', provider: 'og', site_name: isQiita ? 'Qiita' : null, title: `${host} の記事の題名（見本）`, description: '取得したページの説明文がここに入ります。長い説明は 2 行で省きます。', author: null, fetched_at: at, images: isQiita ? [{ url: `/api/link-cards/images/${'3'.repeat(64)}`, width: 1200, height: 630, video_url: null, loop: false }] : [], media: isQiita ? 'photo' : null })
        } else if (host.endsWith('.local')) {
          items.push({ url, state: 'blocked', provider: 'og', site_name: null, title: null, description: null, author: null, fetched_at: at, images: [], media: null })
        }
      }
      return delay({ items, enabled: true })
    },
    async refreshLinkCards(id) {
      findNode(id)
      return delay({ queued: 0 })
    },

    // 作業コピー（decisions §29）。本物と同じく repo_key で束ね、project は repos に入っているものだけ結ぶ
    async listWorktrees(params = {}) {
      const groups = new Map<string, RepoWorkView>()
      for (const worktree of state.worktrees) {
        if (worktree.gone_at && params.include_gone !== 'true') continue
        if (params.host && worktree.host !== params.host) continue
        const key = worktree.repo_key ?? `\0${worktree.id}`
        let group = groups.get(key)
        if (!group) {
          // 見本の project は repos を持たないので、見本のリポジトリだけ path で結ぶ
          const MOCK_REPOS: Record<string, string> = { 'github.com/hardlitchi/synapstor': '/projects/synapstor', 'github.com/hardlitchi/vellum': '/projects/vellum' }
          const node = worktree.repo_key
            ? state.nodes.find((n) => n.meta.status !== 'archived' && ((n.meta.repos ?? []).includes(worktree.repo_key!) || MOCK_REPOS[worktree.repo_key!] === n.meta.path))
            : undefined
          group = {
            repo_key: worktree.repo_key,
            project: node && (node.meta.kind === 'project' || node.meta.kind === 'app') ? { id: node.meta.id, path: node.meta.path, kind: node.meta.kind, title: node.meta.title ?? null } : null,
            worktrees: [],
          }
          groups.set(key, group)
        }
        const mine = state.sessions.filter((s) => s.worktree_id === worktree.id && s.state === 'active').map(sessionView)
        const tasks = state.nodes
          .filter((n) => n.lease && n.lease.live && mine.some((s) => s.id === n.lease!.session_id))
          .map((n) => ({ id: n.meta.id, path: n.meta.path, title: n.meta.title ?? null, tldr: n.meta.tldr }))
        group.worktrees.push({
          ...worktree,
          sessions: mine.map((s) => ({ id: s.id, actor: s.actor, vendor: s.vendor, title: s.title, liveness: s.liveness, last_seen_at: s.last_seen_at, remote_session_id: s.remote_session_id ?? null, sponsor: s.sponsor ?? null })),
          tasks,
        })
      }
      // フォージの見本: github.com の 2 つのリポジトリを取り込んでいることにする
      const FORGE_REPOS = new Set(['github.com/hardlitchi/synapstor', 'github.com/hardlitchi/vellum'])
      const fetchedAt = new Date(Date.now() - 3 * 60_000).toISOString()
      const view = (p: ForgePull): PullView => ({ ...p, url: `https://${p.repo_key}/pull/${p.number}` })
      const attach = (group: RepoWorkView): RepoWorkView => {
        if (!group.repo_key || !FORGE_REPOS.has(group.repo_key)) return { ...group, forge: null, pulls: [] }
        const pulls = state.pulls.filter((p) => p.repo_key === group.repo_key).sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.updated_at.localeCompare(a.updated_at)).map(view)
        return {
          ...group,
          forge: { id: 'github', type: 'github', label: 'GitHub', fetched_at: fetchedAt, error: null },
          pulls,
          worktrees: group.worktrees.map((w) => ({ ...w, pull: (w.branch && pulls.find((p) => p.source_branch === w.branch)) || null })),
        }
      }
      const repos = [...groups.values()].map(attach)
      const remoteOnly = [...FORGE_REPOS]
        .filter((key) => !groups.has(key))
        .map((key) => attach({ repo_key: key, project: null, worktrees: [] }))
        .filter((r) => r.forge?.error || r.pulls?.some((p) => p.state === 'open'))
      return delay({ generated_at: new Date().toISOString(), repos, remote_only: params.host ? [] : remoteOnly, forge_configured: true })
    },

    async refreshForge() {
      return delay({ repos: 2, failed: 0 })
    },

    async markWorktreeGone(id) {
      const worktree = state.worktrees.find((w) => w.id === id)
      if (!worktree) fail(404, { code: 'NOT_FOUND', message: `作業コピー「${id}」が見つかりません`, hint: '一覧を読み直してください' })
      worktree!.gone_at = new Date().toISOString()
      return delay({ worktree: worktree! })
    },

    // --- 添付ファイル（decisions §22） ---
    // 添付。中身は blob: URL で手もとに持つだけ（再読み込みで消える）。種類はブラウザの申告から決めるが、
    // 本物はサーバーが中身から決める（decisions §22）。画面の分岐（415 の理由・保管済み）を試せる程度に留める
    uploadSettings: () => delay({ ...uploads }),
    async updateUploadSettings(body) {
      const file = body.file_max_mb === null ? uploads.defaults.file_max_bytes : body.file_max_mb * 1024 * 1024
      const tool = body.tool_max_mb === null ? uploads.defaults.tool_max_bytes : body.tool_max_mb * 1024 * 1024
      if (body.tool_max_mb !== null && tool > file) {
        fail(400, { code: 'VALIDATION_FAILED', message: 'MCP の上限は、1 ファイルの上限以下にしてください', hint: 'Lower tool_max_mb.' })
      }
      uploads = { ...uploads, ...body, effective: { file_max_bytes: file, tool_max_bytes: Math.min(tool, file) }, updated_by: WEB_ACTOR, updated_at: new Date().toISOString() }
      return delay({ ...uploads })
    },

    async uploadFile(file, name) {
      await delay(null)
      if (file.size > uploads.effective.file_max_bytes) {
        fail(413, { code: 'VALIDATION_FAILED', message: `${name} は大きすぎます（上限 ${uploads.effective.file_max_bytes / 1024 / 1024} MB）`, hint: '小さくしてから上げ直してください' })
      }
      if (/image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(name)) {
        fail(415, { code: 'VALIDATION_FAILED', message: `${name} は受け付けない種類です`, hint: 'HEIC は多くのブラウザで表示できません。JPEG か PNG に書き出してから上げてください' })
      }
      const kind = mockKind(file.type)
      const record: FileRecord = {
        id: mockUlid(Date.now()),
        sha256: '',
        size: file.size,
        mime: kind === 'download' ? 'application/octet-stream' : file.type,
        kind,
        name,
        width: null,
        height: null,
        // 本物（core/src/files/sniff.ts）と同じ規則: 剥がすのは JPEG・PNG・WebP だけ
        metadata_kept: !['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || kind === 'download',
        created_by: WEB_ACTOR,
        created_at: new Date().toISOString(),
        status: 'active',
      }
      state.files.set(record.id, { record, href: URL.createObjectURL(file) })
      return { file: structuredClone(record), url: fileUrl(record.id, record.name), markdown: fileMarkdown(record) }
    },
    listFiles: (ids) => delay({ items: ids.flatMap((id) => state.files.get(id)?.record ?? []) }),
    nodeFiles: async (nodeId) => {
      const node = findNode(nodeId)
      return delay({ items: extractFileIds(headOf(node).body).flatMap((id) => state.files.get(id)?.record ?? []) })
    },
    async archiveFile(id) {
      const entry = state.files.get(id) ?? fail(404, { code: 'NOT_FOUND', message: `ファイル ${id} が見つかりません`, hint: '一覧を読み直してください' })
      entry.record.status = 'archived'
      return delay({ file: entry.record })
    },
    listUnusedFiles: async () => {
      const used = new Set(state.nodes.filter((node) => node.meta.status !== 'archived').flatMap((node) => extractFileIds(headOf(node).body)))
      const items = [...state.files.values()].map((entry) => entry.record).filter((record) => record.status !== 'purged' && !used.has(record.id))
      return delay({ items: structuredClone(items).reverse() })
    },
    async purgeFile(id, body) {
      const entry = state.files.get(id)
      if (!entry || entry.record.status === 'purged') fail(404, { code: 'NOT_FOUND', message: `ファイル ${id} が見つかりません`, hint: '一覧を読み直してください' })
      const record = entry!.record
      // 本物と同じく、保管済みのノードの head と承認待ちの提案も数える
      const blockers: FilePurgeBlocker[] = []
      for (const node of state.nodes) {
        if (headOf(node).body.includes(`/files/${id}`)) blockers.push({ kind: 'node', node_id: node.meta.id, path: node.meta.path, message: `${node.meta.path} の本文が指しています` })
        for (const revision of node.revisions) {
          if (revision.state === 'proposed' && revision.body.includes(`/files/${id}`)) {
            blockers.push({ kind: 'proposal', node_id: node.meta.id, path: node.meta.path, message: `${node.meta.path} への承認待ちの変更提案が指しています` })
          }
        }
      }
      const oldRevisions = state.nodes.flatMap((node) => node.revisions.filter((revision) => revision.state !== 'proposed' && revision !== headOf(node) && revision.body.includes(`/files/${id}`))).length
      const plan: FilePurgePlan = { file: structuredClone(record), blockers, same_content: 0, old_revisions: oldRevisions }
      if (body.dry_run) return delay({ dry_run: true, plan })
      if (body.confirm_name !== record.name) fail(400, { code: 'VALIDATION_FAILED', message: '確認のファイル名が違います', hint: `${record.name} と打ち込んでください` })
      if (!body.reason?.trim()) fail(400, { code: 'VALIDATION_FAILED', message: '理由を書いてください', hint: '理由は記録に残ります' })
      if (blockers.length > 0) fail(400, { code: 'VALIDATION_FAILED', message: `${record.name} はまだ使われているので消せません`, hint: '先に本文から外してください' })
      const now = new Date().toISOString()
      record.status = 'purged'
      const log: FilePurgeRecord = {
        seq: 1,
        file_id: id,
        name: record.name,
        sha256: record.sha256,
        size: record.size,
        kind: record.kind,
        created_by: record.created_by,
        removed_content: true,
        purged_by: WEB_ACTOR,
        reason: body.reason!.trim(),
        purged_at: now,
      }
      return delay({ dry_run: false, plan: { ...plan, file: structuredClone(record) }, record: log })
    },
    fileHref: (file, options = {}) => state.files.get(file.id)?.href ?? `${fileUrl(file.id, file.name)}${options.download ? '?download=1' : ''}`,

    // 書き出し・取り込み（docs/design/sharing.md）。createNode は下の api を後から引く（取り込みも人の書き込み）
    ...createMockSharing({
      state,
      actor: WEB_ACTOR,
      headOf,
      nextRev,
      applyRevision,
      recordChange: (node, revisionId) => record('updated', node, WEB_ACTOR, revisionId),
      createNode: (body) => api.createNode(body),
      delay,
    }),

    // --- 変更の購読 ---
    subscribe(onChange, { pollMs, onMode }) {
      // 見本には SSE が無いので、手もとの書き込みは即時に、ほかは poll で届ける
      listeners.add(onChange)
      onMode?.('poll')
      const timer = setInterval(() => onChange({ seq: null, kind: 'poll' }), pollMs)
      return () => {
        listeners.delete(onChange)
        clearInterval(timer)
      }
    },
  }

  // 衝突の画面を試すための裏口（見本のときだけ）
  ;(globalThis as Record<string, unknown>).__synapstorMock = {
    state,
    stallMs: LIMITS.sessionStallMs,
    /** 別の誰か（エージェント）が先に本文を書いたことにする。 */
    bump(nodeId: string) {
      const node = findNode(nodeId)
      const head = headOf(node)
      const revision: Revision = {
        ...head,
        id: mockUlid(Date.now()),
        rev: nextRev(node),
        parent_revision_id: head.id,
        author: 'agent:claude-code',
        source: 'mcp',
        message: '見本: 別のエージェントが先に書いた',
        created_at: new Date().toISOString(),
        body: `${head.body.replace(/\n*$/, '\n\n')}> [!NOTE]\n> claude-code が追記しました（${new Date().toLocaleTimeString('ja-JP')}）。\n`,
      }
      node.revisions.push(revision)
      applyRevision(node, revision)
      record('updated', node, 'agent:claude-code', revision.id)
      return revision.rev
    },
  }

  return api
}

function mockKind(type: string): FileKind {
  if (/^image\/(png|jpeg|gif|webp|avif)$/.test(type)) return 'image'
  if (/^video\/(mp4|webm|quicktime)$/.test(type)) return 'video'
  if (/^audio\//.test(type)) return 'audio'
  if (type === 'application/pdf') return 'pdf'
  return 'download'
}

function nodeSummaryOf(meta: NodeMeta): NodeSummary {
  return { id: meta.id, kind: meta.kind, path: meta.path, status: meta.status, rev: meta.rev, tags: meta.tags, tldr: meta.tldr, title: meta.title, author: meta.author, updated_at: meta.updated_at }
}
