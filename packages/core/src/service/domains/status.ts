// 状況の画面: ダッシュボード・セッションの一覧・人宛ての ToDo・作業コピー（リポジトリ）。
import {
  listHumanTodos as filterHumanTodos,
  ListSessionsQuery,
  ListWorktreesQuery,
  sponsorOf,
  sessionLiveness,
  summarizeTodos,
  toTodoView,
  type Actor,
  type DashboardSummary,
  type ListSessionsResponse,
  type ListWorktreesResponse,
  type RepoWorkView,
  type WorktreeView,
  type Worktree,
  FORGE_TYPE_LABELS,
  type NodeMeta,
  type NodeStatus,
  type Principal,
  type Session,
  type SessionView,
  type StatusHostView,
  type StatusNodeView,
  type TodoSummary,
  type TodoView,
  lifecycleOf,
} from '@synapstor/shared'
import { z } from 'zod'
import { forbidden, notFound, parseInput } from '../errors.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { assertPrincipal } from '../helpers.js'
import { pinViews } from './pins.js'

/** 閉じた PR を画面に残す期間。 */
const CLOSED_PULL_DAYS = 14

export function listSessions(k: CoreKernel, principal: Principal, query: z.input<typeof ListSessionsQuery> = {}): ListSessionsResponse {
  assertPrincipal(principal)
  const parsed = parseInput(ListSessionsQuery, query, 'list_sessions')
  const sessions = k.repos.sessions.list({ state: parsed.state, host: parsed.host, limit: parsed.limit ?? 50 })
  return { items: sessions.map((session) => sessionView(k, session)) }
}

export function dashboardSummary(k: CoreKernel, principal: Principal): DashboardSummary {
  assertPrincipal(principal)
  // 引退（deprecated）は現役の一覧から外し、retired に分ける（decisions §28）
  const statuses: NodeStatus[] = ['draft', 'active']
  const viewer = sponsorOf(principal)
  return {
    generated_at: nowIso(k),
    projects: k.repos.nodes.listByKind('project', statuses).map((node) => statusNodeView(k, node, 'project')),
    apps: k.repos.nodes.listByKind('app', statuses).map((node) => statusNodeView(k, node, 'app')),
    retired: [
      ...k.repos.nodes.listByKind('project', ['deprecated']).map((node) => ({ ...statusNodeView(k, node, 'project'), lifecycle: lifecycleOf(node.tags) })),
      ...k.repos.nodes.listByKind('app', ['deprecated']).map((node) => ({ ...statusNodeView(k, node, 'app'), lifecycle: lifecycleOf(node.tags) })),
    ],
    sessions: k.repos.sessions.list({ limit: 50 }).map((session) => sessionView(k, session)),
    hosts: statusHosts(k),
    users: k.repos.users.list(),
    pending_proposals: k.repos.revisions.countPending({}),
    todos: todoSummary(k, viewer),
    pins: pinViews(k, principal),
    local_changes: k.repos.worktrees.listWithLocalChanges(20),
    failing_pulls: k.forge.configured ? k.repos.forge.countFailingOpen() : 0,
    recent_changes: k.repos.changeLog.listRecent(20),
  }
}

/**
 * 人間宛ての未完了 ToDo のうち、指定した人間（`viewerActor`）宛て＋人間共通（`assignee:human`）のものを返す。
 * `viewerActor` を省略した場合は全人間宛て ToDo を返す（decisions §30）。
 */
export function listHumanTodos(k: CoreKernel, viewerActor?: Actor | string | null): TodoView[] {
  return filterHumanTodos(todoSummary(k, viewerActor).items, viewerActor)
}

/**
 * 作業コピーをリポジトリごとに束ねて返す（decisions §29。Web の「リポジトリ」画面）。
 * 作業コピー → そこで作業中のセッション → そのセッションがリースで持っているタスク、の順にたどる。
 * task と作業コピーの結び付きを別に持たないのは、リース（task_leases.session_id）から導けるため。
 * repo_key から project を引くのは node_repos（人が決めた repos）だけで、推測はしない（decisions §21）。
 */
export function listWorktrees(k: CoreKernel, principal: Principal, query: z.input<typeof ListWorktreesQuery> = {}): ListWorktreesResponse {
  assertPrincipal(principal)
  const parsed = parseInput(ListWorktreesQuery, query, 'list_worktrees')
  const now = nowIso(k)
  const worktrees = k.repos.worktrees.list({ host: parsed.host, includeGone: parsed.include_gone === 'true', limit: 500 })
  const sessions = k.repos.sessions.listActiveByWorktrees(worktrees.map((w) => w.id))
  const leases = k.repos.leases.listLiveBySessions(sessions.map((s) => s.id), now)
  const tasksBySession = new Map<string, WorktreeView['tasks']>()
  for (const lease of leases) {
    const node = k.repos.nodes.findById(lease.node_id)
    if (!node || node.status === 'archived') continue
    const list = tasksBySession.get(lease.session_id) ?? []
    list.push({ id: node.id, path: node.path, title: node.title ?? null, tldr: node.tldr })
    tasksBySession.set(lease.session_id, list)
  }
  const at = k.clock.now()
  const views: WorktreeView[] = worktrees.map((worktree) => {
    const mine = sessions.filter((s) => s.worktree_id === worktree.id)
    return {
      ...worktree,
      sessions: mine.map((s) => ({
        id: s.id,
        actor: s.actor,
        vendor: s.vendor,
        title: s.title,
        liveness: sessionLiveness(s, at),
        last_seen_at: s.last_seen_at,
        remote_session_id: s.remote_session_id ?? null,
        sponsor: resolveActorSponsor(k, s.actor),
      })),
      tasks: mine.flatMap((s) => tasksBySession.get(s.id) ?? []),
    }
  })
  // remote の無い作業コピーは、それぞれ 1 つのリポジトリとして並べる（フォルダ名が同じでも別物かもしれない）
  const groups = new Map<string, RepoWorkView>()
  for (const view of views) {
    const key = view.repo_key ?? `\0${view.id}`
    let group = groups.get(key)
    if (!group) {
      const node = view.repo_key ? k.repos.nodes.findByRepoKey(view.repo_key) : null
      group = {
        repo_key: view.repo_key,
        project: node && (node.kind === 'project' || node.kind === 'app') ? { id: node.id, path: node.path, kind: node.kind, title: node.title ?? null } : null,
        worktrees: [],
      }
      groups.set(key, group)
    }
    group.worktrees.push(view)
  }
  const repos = [...groups.values()]
  if (!k.forge.configured) return { generated_at: now, repos, remote_only: [], forge_configured: false }

  // フォージの写しを添える。対象は取り込みの対象（repos に入っているもの）だけ
  const targets = new Map(k.forge.targets().map((t) => [t.repoKey, t]))
  const remoteOnly: RepoWorkView[] = []
  if (parsed.host === undefined) {
    for (const repoKey of targets.keys()) {
      if (groups.has(repoKey)) continue
      const node = k.repos.nodes.findByRepoKey(repoKey)
      const project = node && (node.kind === 'project' || node.kind === 'app') ? { id: node.id, path: node.path, kind: node.kind as 'project' | 'app', title: node.title ?? null } : null
      remoteOnly.push({ repo_key: repoKey, project, worktrees: [] })
    }
  }
  const all = [...repos, ...remoteOnly]
  const keys = all.flatMap((r) => (r.repo_key && targets.has(r.repo_key) ? [r.repo_key] : []))
  const closedSince = new Date(at.getTime() - CLOSED_PULL_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const pulls = k.repos.forge.listPulls(keys, closedSince).map((p) => k.forge.view(p))
  const statuses = new Map(k.repos.forge.listRepoStatus(keys).map((s) => [s.repo_key, s]))
  for (const repo of all) {
    const target = repo.repo_key ? targets.get(repo.repo_key) : undefined
    if (!target) {
      repo.forge = null
      repo.pulls = []
      continue
    }
    const status = statuses.get(target.repoKey)
    const mine = pulls.filter((p) => p.repo_key === target.repoKey)
    repo.forge = { id: target.forge.id, type: target.forge.type, label: FORGE_TYPE_LABELS[target.forge.type], fetched_at: status?.fetched_at ?? null, error: status?.error ?? null }
    repo.pulls = mine
    for (const worktree of repo.worktrees) {
      // 同じブランチの PR。開いているものを先に、無ければいちばん新しい閉じたもの（listPulls の並び）
      worktree.pull = worktree.branch ? (mine.find((p) => p.source_branch === worktree.branch) ?? null) : null
    }
  }
  // 作業コピーの無いリポジトリは、開いている PR があるものと、読めなかったものだけを出す（閉じたものだけなら静かにしておく）。
  // 読めなかったものを落とすと、トークンの期限切れや権限の不足の理由がどこにも出ず、「PR が無い」ように見えてしまう
  return { generated_at: now, repos, remote_only: remoteOnly.filter((r) => r.forge?.error || r.pulls?.some((p) => p.state === 'open')), forge_configured: true }
}

/** 作業コピーを片付け済みにする（人だけ）。また報告が来たら戻る。 */
export function markWorktreeGone(k: CoreKernel, principal: Principal, id: string): { worktree: Worktree } {
  assertPrincipal(principal)
  if (principal.role !== 'human') throw forbidden('作業コピーを片付け済みにできるのは人だけです', 'Ask a human to tidy it up in the web UI.')
  const found = k.repos.worktrees.findById(id)
  if (!found) throw notFound('worktree', id, [])
  k.repos.worktrees.markGone(id, nowIso(k))
  return { worktree: k.repos.worktrees.findById(id)! }
}

/**
 * 端末ごとのまとめ。報告のあった端末と、端末名付きのトークンがある端末を合わせる。
 * 作業中・停止? の数は作業中のセッションから数える（ダッシュボードの 50 件に入らない古いものも含めるため別に引く）。
 */
export function statusHosts(k: CoreKernel): StatusHostView[] {
  const now = k.clock.now()
  const hosts = new Map<string, StatusHostView>()
  const entry = (host: string): StatusHostView => {
    let view = hosts.get(host)
    if (!view) {
      view = { host, working_sessions: 0, stalled_sessions: 0, last_seen_at: null, tokens: 0, vendors: [] }
      hosts.set(host, view)
    }
    return view
  }
  const later = (a: string | null, b: string | null) => (a === null ? b : b === null ? a : a > b ? a : b)
  for (const row of k.repos.sessions.lastSeenByHost()) entry(row.host).last_seen_at = row.last_seen_at
  for (const row of k.repos.tokens.activeByHost()) {
    const view = entry(row.host)
    view.tokens = row.tokens
    view.last_seen_at = later(view.last_seen_at, row.last_used_at)
  }
  for (const session of k.repos.sessions.list({ state: 'active', limit: 500 })) {
    if (!session.host) continue
    const view = entry(session.host)
    if (sessionLiveness(session, now) === 'working') view.working_sessions += 1
    else view.stalled_sessions += 1
    if (session.vendor && !view.vendors.includes(session.vendor)) view.vendors.push(session.vendor)
  }
  // 動いているものが上、次に最近見えたもの。スマホで開いて最初に目に入る順
  return [...hosts.values()].sort(
    (a, b) =>
      b.working_sessions + b.stalled_sessions - (a.working_sessions + a.stalled_sessions) ||
      (b.last_seen_at ?? '').localeCompare(a.last_seen_at ?? '') ||
      a.host.localeCompare(b.host),
  )
}

export function sessionView(k: CoreKernel, session: Session): SessionView {
  const worktree = session.worktree_id ? k.repos.worktrees.findById(session.worktree_id) : null
  return {
    ...session,
    sponsor: resolveActorSponsor(k, session.actor),
    liveness: sessionLiveness(session, k.clock.now()),
    last_event: k.repos.sessions.lastEvent(session.id),
    worktree: worktree
      ? {
          id: worktree.id,
          label: worktree.label,
          repo_key: worktree.repo_key,
          branch: worktree.branch,
          upstream: worktree.upstream,
          ahead: worktree.ahead,
          behind: worktree.behind,
          dirty: worktree.dirty,
          last_seen_at: worktree.last_seen_at,
        }
      : null,
  }
}

/**
 * セッションなどの actor からスポンサー（`human:<name>`）を引く。
 * 人間ならそのまま、エージェントなら発行済みトークンまたは OAuth grant の承認者から解決する。
 */
export function resolveActorSponsor(k: CoreKernel, actor: string): Actor | null {
  if (actor.startsWith('human:')) return actor as Actor
  const all = k.repos.tokens.list()
  // 有効なトークンの所有者を優先する（古い取り消し済みトークンの所有者に引きずられないように）
  const active = all.find((t) => t.actor === actor && t.revoked_at === null && t.issued_by)
  if (active?.issued_by) return active.issued_by
  const token = all.find((t) => t.actor === actor && t.issued_by)
  if (token?.issued_by) return token.issued_by
  const grant = k.repos.oauth.listActiveGrants(nowIso(k)).find((g) => g.actor === actor)
  if (grant?.approved_by) return grant.approved_by
  return null
}

/**
 * その人のエージェント（今の接続から）。持ち主の記録（sponsor 列、0017）が無い古い版・ノードを人で絞るときの補い。
 * 記録のある行には使わない: 接続の持ち主を変えても、過去の版の持ち主は変えない決まりのため（decisions §30）。
 */
export function agentsOwnedBy(k: CoreKernel, member: Actor): Actor[] {
  const known = new Set<Actor>([...k.repos.tokens.list(), ...k.repos.oauth.listActiveGrants(nowIso(k))].map((item) => item.actor))
  return [...known].filter((actor) => actor.startsWith('agent:') && resolveActorSponsor(k, actor) === member)
}

/** その人が作ったノード（本人かその人のエージェント。保管済みを除く）の id。 */
export function ownedNodeIds(k: CoreKernel, member: Actor): Set<string> {
  return new Set(k.repos.nodes.listOwnedIds(member, [member, ...agentsOwnedBy(k, member)]))
}

/** 「最近終わった」に出す期間。完了の累計は数えない（引退させるほど減り、増えるだけの数は状況を語らないため。decisions §13）。 */
const RECENT_DONE_DAYS = 7

/**
 * 終わっていない task（画面に出すのは最大 100 件、総数は別に数える）と、直近 7 日に終わった task（最大 5 件）。
 */
export function todoSummary(k: CoreKernel, viewer?: Actor | string | null): TodoSummary {
  const now = nowIso(k)
  const views: TodoView[] = []
  for (const node of k.repos.nodes.listOpenTasks(100)) {
    const view = toTodoView(node, k.repos.leases.find(node.id, now))
    if (view) views.push(view)
  }
  const since = new Date(k.clock.now().getTime() - RECENT_DONE_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const recent_done: TodoView[] = []
  for (const node of k.repos.nodes.listRecentDoneTasks(5, since)) {
    const view = toTodoView(node, null, { allowDone: true })
    if (view) recent_done.push(view)
  }
  return summarizeTodos(views, { open: k.repos.nodes.countOpenTasks(), recent_done, viewer })
}

export function statusNodeView(k: CoreKernel, node: NodeMeta, kind: 'project' | 'app'): StatusNodeView {
  const sessions = k.repos.sessions.list({ projectRef: node.id, limit: 100 })
  const latest = sessions[0]
  return {
    id: node.id,
    path: node.path,
    kind,
    title: node.title ?? null,
    tldr: node.tldr,
    status: node.status,
    updated_at: node.updated_at,
    active_sessions: sessions.filter((s) => s.state === 'active').length,
    last_message: latest ? (k.repos.sessions.lastEvent(latest.id)?.message ?? null) : null,
  }
}
