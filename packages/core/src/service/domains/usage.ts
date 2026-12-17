// 読まれ方（decisions §57）: ノードが誰に何回読まれ・変えられたかを数え、確認されていない・忘れられた・
// 書かれるだけのノードを人に見せる。数えるのは MCP の fetch_node と、人が Web でノードを開いたときだけ。
// 一覧（search_index・木・状況画面）や GET /api/nodes/:id（編集・版の画面も使う）は「読んだ」に数えない。
import {
  lifecycleOf,
  parseHumanAssignee,
  USAGE_LIST_LIMIT,
  USAGE_LISTS,
  USAGE_READ_GAP_MINUTES,
  USAGE_WAITING_DAYS,
  type Actor,
  type NodeUsageResponse,
  type Principal,
  type UsageActorCount,
  type UsageList,
  type UsageListName,
  type UsageNodeItem,
  type UsageQuery,
  type UsageResponse,
} from '@synapstor/shared'
import type { UsageCountRow, UsageNodeRow } from '../../repositories.js'
import { forbidden, notFound } from '../errors.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { assertPrincipal } from '../helpers.js'

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_DAYS = 30
const DEFAULT_STALE_DAYS = 90

/** 同梱のマニュアル（§44）は製品が配るもので、利用者が育てる記録ではないので一覧から外す。 */
function isManual(path: string): boolean {
  return path === '/manual' || path.startsWith('/manual/')
}

const isHuman = (actor: string): boolean => actor.startsWith('human:')

/**
 * 読んだことを記録する。読む操作を失敗させないよう、記録の失敗（DB が混んでいる・読み取り専用など）は飲み込む。
 * 数え漏れは知らせの精度が少し落ちるだけだが、読めないのは作業が止まるため。
 */
export function recordRead(k: CoreKernel, principal: Principal, nodeId: string): void {
  try {
    k.repos.usage.recordRead(nodeId, principal.actor, nowIso(k), USAGE_READ_GAP_MINUTES * 60 * 1000)
  } catch {
    // 上のとおり、数えられなくても読む操作は続ける
  }
}

/** 人の Web がノードを開いたとき（POST /api/nodes/:id/read）。 */
export function recordWebRead(k: CoreKernel, principal: Principal, nodeId: string): { counted: true } {
  assertPrincipal(principal)
  if (!k.repos.nodes.findById(nodeId)) throw notFound('ノード', nodeId, [])
  recordRead(k, principal, nodeId)
  return { counted: true }
}

/** 読まれ方は人の振り返りの道具。エージェントには見せない（自分の読み方を最適化する対象にさせない）。 */
function assertHuman(principal: Principal): void {
  if (principal.role !== 'human') {
    throw forbidden('読まれ方を見られるのは人だけです', 'Usage counts are a human-only review screen on the web. Just read the nodes you need.')
  }
}

interface Window {
  days: number
  staleDays: number
  now: number
  sinceIso: string
  sinceDay: string
}

function windowOf(k: CoreKernel, query: UsageQuery): Window {
  const days = query.days ?? DEFAULT_DAYS
  const staleDays = query.stale_days ?? DEFAULT_STALE_DAYS
  const now = k.clock.now().getTime()
  const sinceIso = new Date(now - days * DAY_MS).toISOString()
  return { days, staleDays, now, sinceIso, sinceDay: sinceIso.slice(0, 10) }
}

type Totals = Omit<UsageActorCount, 'actor'>

const emptyTotals = (): Totals => ({ reads: 0, reads_recent: 0, edits: 0, edits_recent: 0, last_read_at: null, last_edit_at: null })

const later = (a: string | null, b: string | null): string | null => (a === null ? b : b === null ? a : a > b ? a : b)

function addRow(t: Totals, row: UsageCountRow, kind: 'read' | 'edit'): void {
  if (kind === 'read') {
    t.reads += row.total
    t.reads_recent += row.recent
    t.last_read_at = later(t.last_read_at, row.last_at)
  } else {
    t.edits += row.total
    t.edits_recent += row.recent
    t.last_edit_at = later(t.last_edit_at, row.last_at)
  }
}

/**
 * 読み手・書き手ごとにまとめる。見ている人とエージェントは個別、ほかの人は合計にする
 * （複数人のインスタンスで、誰が何を読んだかを人どうしで覗けないように）。
 */
function byActor(viewer: Actor, reads: UsageCountRow[], edits: UsageCountRow[]): { actors: UsageActorCount[]; others: NodeUsageResponse['others'] } {
  const map = new Map<string, Totals>()
  const others = emptyTotals()
  const people = new Set<string>()
  const put = (row: UsageCountRow, kind: 'read' | 'edit'): void => {
    if (isHuman(row.actor) && row.actor !== viewer) {
      people.add(row.actor)
      addRow(others, row, kind)
      return
    }
    let t = map.get(row.actor)
    if (!t) map.set(row.actor, (t = emptyTotals()))
    addRow(t, row, kind)
  }
  for (const row of reads) put(row, 'read')
  for (const row of edits) put(row, 'edit')
  const actors = [...map.entries()]
    .map(([actor, t]) => ({ actor: actor as Actor, ...t }))
    // 見ている人を先頭に、あとは最近よく関わった順
    .sort((a, b) => Number(b.actor === viewer) - Number(a.actor === viewer) || b.reads_recent + b.edits_recent - (a.reads_recent + a.edits_recent) || a.actor.localeCompare(b.actor))
  return { actors, others: people.size > 0 ? { ...others, people: people.size } : null }
}

/** GET /api/nodes/:id/usage。ノードの横に「誰が何回読み・変えたか」を出す。 */
export function nodeUsage(k: CoreKernel, principal: Principal, nodeId: string, query: UsageQuery): NodeUsageResponse {
  assertPrincipal(principal)
  assertHuman(principal)
  if (!k.repos.nodes.findById(nodeId)) throw notFound('ノード', nodeId, [])
  const w = windowOf(k, query)
  const { actors, others } = byActor(principal.actor, k.repos.usage.readCounts(w.sinceDay, nodeId), k.repos.usage.editCounts(w.sinceIso, nodeId))
  return { node_id: nodeId, days: w.days, tracking_since: k.repos.usage.trackingSince(), actors, others }
}

interface NodeStats {
  reads: number
  readsRecent: number
  agentReadsRecent: number
  humanReadsRecent: number
  lastReadAt: string | null
  myLastReadAt: string | null
  editsRecent: number
  /** 最近の読み手（書き手以外が読んだかの判定用） */
  recentReaders: Set<string>
  recentEditors: Set<string>
}

const emptyStats = (): NodeStats => ({
  reads: 0,
  readsRecent: 0,
  agentReadsRecent: 0,
  humanReadsRecent: 0,
  lastReadAt: null,
  myLastReadAt: null,
  editsRecent: 0,
  recentReaders: new Set(),
  recentEditors: new Set(),
})

function toItem(node: UsageNodeRow, s: NodeStats): UsageNodeItem {
  return {
    id: node.id,
    path: node.path,
    kind: node.kind,
    title: node.title,
    tldr: node.tldr,
    status: node.status,
    lifecycle: node.status === 'deprecated' ? lifecycleOf(node.tags) : null,
    author: node.author as Actor,
    created_at: node.created_at,
    updated_at: node.updated_at,
    reads: s.reads,
    reads_recent: s.readsRecent,
    agent_reads_recent: s.agentReadsRecent,
    human_reads_recent: s.humanReadsRecent,
    edits_recent: s.editsRecent,
    last_read_at: s.lastReadAt,
    my_last_read_at: s.myLastReadAt,
  }
}

const isTaskDone = (tags: readonly string[]): boolean => tags.includes('state:done')

/** GET /api/usage。読まれ方の一覧（確認待ち・判断待ち・忘れられた・書かれるだけ・引退後も読まれる・よく読まれる）。 */
export function usageReport(k: CoreKernel, principal: Principal, query: UsageQuery): UsageResponse {
  assertPrincipal(principal)
  assertHuman(principal)
  const w = windowOf(k, query)
  const viewer = principal.actor
  const reads = k.repos.usage.readCounts(w.sinceDay)
  const edits = k.repos.usage.editCounts(w.sinceIso)

  const stats = new Map<string, NodeStats>()
  const statOf = (id: string): NodeStats => {
    let s = stats.get(id)
    if (!s) stats.set(id, (s = emptyStats()))
    return s
  }
  for (const row of reads) {
    const s = statOf(row.node_id)
    s.reads += row.total
    s.readsRecent += row.recent
    s.lastReadAt = later(s.lastReadAt, row.last_at)
    if (row.actor === viewer) s.myLastReadAt = later(s.myLastReadAt, row.last_at)
    if (row.recent > 0) {
      s.recentReaders.add(row.actor)
      if (isHuman(row.actor)) s.humanReadsRecent += row.recent
      else s.agentReadsRecent += row.recent
    }
  }
  for (const row of edits) {
    if (row.recent === 0) continue
    const s = statOf(row.node_id)
    s.editsRecent += row.recent
    s.recentEditors.add(row.actor)
  }

  const trackingSince = k.repos.usage.trackingSince()
  const staleCutoff = new Date(w.now - w.staleDays * DAY_MS).toISOString()
  const waitingCutoff = new Date(w.now - USAGE_WAITING_DAYS * DAY_MS).toISOString()
  const buckets: Record<UsageListName, UsageNodeItem[]> = { unconfirmed: [], waiting: [], forgotten: [], write_only: [], retired_read: [], top: [] }

  for (const node of k.repos.usage.listNodes()) {
    if (isManual(node.path)) continue
    const s = stats.get(node.id) ?? emptyStats()
    const live = node.status === 'active' || node.status === 'draft'
    if (!live) {
      // 引退・保管の後に読まれた（後継が見つからない、戻すべきかもしれない）
      if (s.readsRecent > 0 && s.lastReadAt !== null && s.lastReadAt > node.updated_at) buckets.retired_read.push(toItem(node, s))
      continue
    }
    const item = toItem(node, s)
    // エージェントが最後に変えたのに、あなたがその後に読んでいない
    if (!isHuman(node.author) && (s.myLastReadAt === null || s.myLastReadAt < node.updated_at)) buckets.unconfirmed.push(item)
    // 人の番の task が動いていない
    if (node.kind === 'task' && parseHumanAssignee(node.tags).forHuman && !isTaskDone(node.tags) && node.updated_at < waitingCutoff) buckets.waiting.push(item)
    // stale_days、誰も読まず誰も変えていない（計測の前に読まれていた分は分からないので、計測の始まりも見る）
    if (node.created_at < staleCutoff && node.updated_at < staleCutoff && (s.lastReadAt === null || s.lastReadAt < staleCutoff)) buckets.forgotten.push(item)
    // 最近 2 回以上変えられたのに、書いた人以外が読んでいない
    if (s.editsRecent >= 2 && ![...s.recentReaders].some((r) => !s.recentEditors.has(r))) buckets.write_only.push(item)
    if (s.readsRecent > 0) buckets.top.push(item)
  }

  // 確認待ちは、エージェントがよく頼っている順（間違っていたときに広がりやすい順）
  buckets.unconfirmed.sort((a, b) => b.agent_reads_recent - a.agent_reads_recent || b.updated_at.localeCompare(a.updated_at))
  buckets.waiting.sort((a, b) => a.updated_at.localeCompare(b.updated_at))
  // 忘れられたものは、読まれた記録が無いもの → 古く読まれたものの順
  buckets.forgotten.sort((a, b) => (a.last_read_at ?? '').localeCompare(b.last_read_at ?? '') || a.updated_at.localeCompare(b.updated_at))
  buckets.write_only.sort((a, b) => b.edits_recent - a.edits_recent || b.updated_at.localeCompare(a.updated_at))
  buckets.retired_read.sort((a, b) => b.reads_recent - a.reads_recent)
  buckets.top.sort((a, b) => b.reads_recent - a.reads_recent || a.path.localeCompare(b.path))

  const lists = Object.fromEntries(
    USAGE_LISTS.map((name) => [name, { total: buckets[name].length, items: buckets[name].slice(0, USAGE_LIST_LIMIT) } satisfies UsageList]),
  ) as Record<UsageListName, UsageList>
  const { actors, others } = byActor(
    viewer,
    reads.filter((r) => r.recent > 0),
    edits.filter((r) => r.recent > 0),
  )
  return { days: w.days, stale_days: w.staleDays, tracking_since: trackingSince, generated_at: nowIso(k), actors, others, lists }
}
