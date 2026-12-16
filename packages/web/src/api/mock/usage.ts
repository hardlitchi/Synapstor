// 見本の読まれ方（本物は core/src/service/domains/usage.ts、decisions §57）。読んだ回数は手もとの Map に持ち、
// 一覧の分け方は本物と同じ規則で組む。最初から画面に中身が出るよう、エージェントの読みを少し種として入れる。
import {
  lifecycleOf,
  parseHumanAssignee,
  USAGE_LIST_LIMIT,
  USAGE_LISTS,
  USAGE_READ_GAP_MINUTES,
  USAGE_WAITING_DAYS,
  type Actor,
  type NodeUsageResponse,
  type UsageActorCount,
  type UsageListName,
  type UsageNodeItem,
  type UsageQuery,
  type UsageResponse,
} from '@synapstor/shared'
import type { MockState } from './data'

const DAY = 24 * 60 * 60 * 1000

interface ReadRecord {
  node_id: string
  actor: Actor
  at: string
}

export function createMockUsage(state: MockState, viewer: Actor) {
  const reads: ReadRecord[] = []
  const startedAt = new Date(Date.now() - 20 * DAY).toISOString()
  // 種: 生きているノードの一部を、エージェントが読んだことにする（見ている人は読んでいない → 確認待ちに出る）
  state.nodes
    .filter((n) => n.meta.status === 'active')
    .forEach((n, i) => {
      if (i % 3 === 2) return
      const times = (i % 5) + 1
      for (let t = 0; t < times; t++) {
        reads.push({ node_id: n.meta.id, actor: i % 2 === 0 ? 'agent:claude-code' : 'agent:gemini', at: new Date(Date.now() - (t * 3 + (i % 7)) * DAY).toISOString() })
      }
    })

  const isHuman = (a: string) => a.startsWith('human:')
  const window = (q: UsageQuery = {}) => {
    const days = q.days ?? 30
    const staleDays = q.stale_days ?? 90
    return { days, staleDays, since: new Date(Date.now() - days * DAY).toISOString() }
  }

  function totalsFor(nodeIds: Set<string> | null, since: string): { actors: UsageActorCount[]; others: NodeUsageResponse['others'] } {
    const map = new Map<string, UsageActorCount>()
    const get = (actor: Actor) => {
      let t = map.get(actor)
      if (!t) map.set(actor, (t = { actor, reads: 0, reads_recent: 0, edits: 0, edits_recent: 0, last_read_at: null, last_edit_at: null }))
      return t
    }
    for (const r of reads) {
      if (nodeIds && !nodeIds.has(r.node_id)) continue
      if (isHuman(r.actor) && r.actor !== viewer) continue
      const t = get(r.actor)
      t.reads++
      if (r.at >= since) t.reads_recent++
      if (!t.last_read_at || r.at > t.last_read_at) t.last_read_at = r.at
    }
    for (const n of state.nodes) {
      if (nodeIds && !nodeIds.has(n.meta.id)) continue
      for (const rev of n.revisions) {
        if (rev.state !== 'applied' && rev.state !== 'merged') continue
        if (isHuman(rev.author) && rev.author !== viewer) continue
        const t = get(rev.author as Actor)
        t.edits++
        if (rev.created_at >= since) t.edits_recent++
        if (!t.last_edit_at || rev.created_at > t.last_edit_at) t.last_edit_at = rev.created_at
      }
    }
    const actors = [...map.values()].sort(
      (a, b) => Number(b.actor === viewer) - Number(a.actor === viewer) || b.reads_recent + b.edits_recent - (a.reads_recent + a.edits_recent),
    )
    return { actors, others: null }
  }

  return {
    recordRead(nodeId: string): { counted: true } {
      const last = reads.filter((r) => r.node_id === nodeId && r.actor === viewer).reduce<string | null>((m, r) => (m && m > r.at ? m : r.at), null)
      const now = new Date().toISOString()
      if (!last || Date.parse(now) - Date.parse(last) >= USAGE_READ_GAP_MINUTES * 60 * 1000) reads.push({ node_id: nodeId, actor: viewer, at: now })
      return { counted: true }
    },

    nodeUsage(nodeId: string, q?: UsageQuery): NodeUsageResponse {
      const w = window(q)
      return { node_id: nodeId, days: w.days, tracking_since: startedAt, ...totalsFor(new Set([nodeId]), w.since) }
    },

    usage(q?: UsageQuery): UsageResponse {
      const w = window(q)
      const staleCutoff = new Date(Date.now() - w.staleDays * DAY).toISOString()
      const waitingCutoff = new Date(Date.now() - USAGE_WAITING_DAYS * DAY).toISOString()
      const buckets: Record<UsageListName, UsageNodeItem[]> = { unconfirmed: [], waiting: [], forgotten: [], write_only: [], retired_read: [], top: [] }
      for (const n of state.nodes) {
        const m = n.meta
        if (m.path.startsWith('/manual/')) continue
        const mine = reads.filter((r) => r.node_id === m.id)
        const recent = mine.filter((r) => r.at >= w.since)
        const lastRead = mine.reduce<string | null>((x, r) => (x && x > r.at ? x : r.at), null)
        const myLast = mine.filter((r) => r.actor === viewer).reduce<string | null>((x, r) => (x && x > r.at ? x : r.at), null)
        const recentEdits = n.revisions.filter((r) => (r.state === 'applied' || r.state === 'merged') && r.created_at >= w.since)
        const item: UsageNodeItem = {
          id: m.id,
          path: m.path,
          kind: m.kind,
          title: m.title ?? null,
          tldr: m.tldr,
          status: m.status,
          lifecycle: m.status === 'deprecated' ? lifecycleOf(m.tags) : null,
          author: m.author as Actor,
          created_at: m.created_at,
          updated_at: m.updated_at,
          reads: mine.length,
          reads_recent: recent.length,
          agent_reads_recent: recent.filter((r) => !isHuman(r.actor)).length,
          human_reads_recent: recent.filter((r) => isHuman(r.actor)).length,
          edits_recent: recentEdits.length,
          last_read_at: lastRead,
          my_last_read_at: myLast,
        }
        if (m.status !== 'active' && m.status !== 'draft') {
          if (recent.length > 0 && lastRead && lastRead > m.updated_at) buckets.retired_read.push(item)
          continue
        }
        if (!isHuman(m.author) && (!myLast || myLast < m.updated_at)) buckets.unconfirmed.push(item)
        if (m.kind === 'task' && parseHumanAssignee(m.tags).forHuman && !m.tags.includes('state:done') && m.updated_at < waitingCutoff) buckets.waiting.push(item)
        if (m.created_at < staleCutoff && m.updated_at < staleCutoff && (!lastRead || lastRead < staleCutoff)) buckets.forgotten.push(item)
        const editors = new Set(recentEdits.map((r) => r.author))
        if (recentEdits.length >= 2 && !recent.some((r) => !editors.has(r.actor))) buckets.write_only.push(item)
        if (recent.length > 0) buckets.top.push(item)
      }
      buckets.unconfirmed.sort((a, b) => b.agent_reads_recent - a.agent_reads_recent || b.updated_at.localeCompare(a.updated_at))
      buckets.waiting.sort((a, b) => a.updated_at.localeCompare(b.updated_at))
      buckets.forgotten.sort((a, b) => (a.last_read_at ?? '').localeCompare(b.last_read_at ?? '') || a.updated_at.localeCompare(b.updated_at))
      buckets.write_only.sort((a, b) => b.edits_recent - a.edits_recent)
      buckets.retired_read.sort((a, b) => b.reads_recent - a.reads_recent)
      buckets.top.sort((a, b) => b.reads_recent - a.reads_recent || a.path.localeCompare(b.path))
      const lists = Object.fromEntries(USAGE_LISTS.map((name) => [name, { total: buckets[name].length, items: buckets[name].slice(0, USAGE_LIST_LIMIT) }])) as UsageResponse['lists']
      return { days: w.days, stale_days: w.staleDays, tracking_since: startedAt, generated_at: new Date().toISOString(), ...totalsFor(null, w.since), lists }
    },
  }
}
