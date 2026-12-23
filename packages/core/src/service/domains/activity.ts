// 振り返りの一覧: 最近の操作（activity）・保管の記録・完全に消した記録。
import {
  ListPurgeLogQuery,
  ListArchiveLogQuery,
  ListActivityQuery,
  ACTIVITY_ACTIONS,
  ACTIVITY_GROUPS,
  type ActivityAction,
  type ActivityGroup,
  type ActivityItem,
  type Actor,
  type ListActivityResponse,
  type ListPurgeLogResponse,
  type ListArchiveLogResponse,
  type NodeWithBody,
  type Principal,
} from '@synapstor/shared'
import { z } from 'zod'
import { decodeCursor, encodeCursor, queryHash } from '../../util/cursor.js'
import { parseInput, validationFailed } from '../errors.js'
import type { CoreKernel } from '../kernel.js'
import { assertPrincipal, pickDefined } from '../helpers.js'
import { agentsOwnedBy } from './status.js'

/** 完全に消した記録（GET /api/purge-log）。新しい順。 */
export function listPurgeLog(k: CoreKernel, principal: Principal, query: z.input<typeof ListPurgeLogQuery> = {}): ListPurgeLogResponse {
  assertPrincipal(principal)
  const parsed = parseInput(ListPurgeLogQuery, query, 'purge_log')
  return k.repos.purges.list({ limit: parsed.limit ?? 50, ...(parsed.before !== undefined ? { before: parsed.before } : {}) })
}

/**
 * GET /api/activity（decisions §34）。最近の操作を新しい順に返す。人が「何が変わったか」を振り返ってそのノードへ飛ぶための入口。
 * 既定は担当（claim / release）の版を外す: 中身は変わらず、タスクを回すエージェントの数だけ流れて本当の更新を押し流すため。
 * 読み取りは誰でもできる（§30 の単一の信頼境界。Read ACL はない）。
 */
export function listActivity(k: CoreKernel, principal: Principal, query: z.input<typeof ListActivityQuery> = {}): ListActivityResponse {
  assertPrincipal(principal)
  const parsed = parseInput(ListActivityQuery, query, 'activity')
  const view = parsed.view ?? 'node'
  const groups = parsed.groups ?? ACTIVITY_GROUPS.filter((group) => group !== 'lease')
  const actions = ACTIVITY_ACTIONS.filter((action) => groups.includes(ACTIVITY_GROUP_OF[action]))
  const limit = parsed.limit ?? 50
  const member = parsed.member as Actor | undefined
  const hash = queryHash({ activity: true, view, groups: [...groups].sort(), ...(member ? { member } : {}) })
  let beforeSeq: number | undefined
  if (parsed.cursor) {
    if (view !== 'all') throw validationFailed('ノードごとの一覧に続きはありません', [{ path: 'cursor', message: 'cursor needs view=all' }], 'Use view=all to page through every action.')
    beforeSeq = Number(decodeCursor(parsed.cursor, hash))
  }
  const page = k.repos.changeLog.listActivity({ view, actions, limit, beforeSeq, ...(member ? { member: { actor: member, agents: agentsOwnedBy(k, member) } } : {}) })
  const items = page.items.map((row): ActivityItem => {
    const fromPath = typeof row.payload?.from_path === 'string' ? row.payload.from_path : undefined
    const isReview = row.action === 'approved' || row.action === 'rejected' || row.action === 'conflicted'
    return pickDefined({
      seq: row.seq,
      at: row.at,
      action: row.action,
      actor: row.actor,
      sponsor: row.revision?.sponsor ?? null,
      proposer: isReview && row.revision && row.revision.author !== row.actor ? row.revision.author : undefined,
      path: row.path,
      from_path: fromPath,
      revision: row.revision
        ? { id: row.revision.id, rev: row.revision.rev, state: row.revision.state, title: row.revision.title, tldr: row.revision.tldr, message: row.revision.message }
        : null,
      node: row.node,
    }) as ActivityItem
  })
  return { items, next_cursor: page.next_seq === null ? null : encodeCursor({ h: hash, p: page.next_seq }) }
}

/** GET /api/archive-log。保管（削除）と復元の記録を新しい順に。 */
export function listArchiveLog(k: CoreKernel, principal: Principal, query: z.input<typeof ListArchiveLogQuery> = {}): ListArchiveLogResponse {
  assertPrincipal(principal)
  const parsed = parseInput(ListArchiveLogQuery, query, 'archive_log')
  const page = k.repos.revisions.listArchiveLog({ limit: parsed.limit ?? 50, cursor: parsed.cursor })
  const nodes = new Map<string, NodeWithBody | null>()
  const items = page.items.map(({ action, revision }) => {
    if (!nodes.has(revision.node_id)) nodes.set(revision.node_id, k.repos.nodes.findById(revision.node_id))
    const node = nodes.get(revision.node_id)
    if (!node) throw new Error(`版 ${revision.id} のノード ${revision.node_id} がありません`)
    return {
      action,
      revision,
      node: pickDefined({ id: node.id, path: node.path, kind: node.kind, title: node.title, rev: node.rev, status: node.status }),
    }
  })
  return { items, next_cursor: page.next_cursor }
}

/** 操作の呼びわけ → 絞り込みの束（ListActivityQuery.groups）。 */
const ACTIVITY_GROUP_OF: Record<ActivityAction, ActivityGroup> = {
  created: 'edit',
  updated: 'edit',
  moved: 'edit',
  retired: 'retire',
  archived: 'retire',
  restored: 'retire',
  lease: 'lease',
  proposed: 'review',
  approved: 'review',
  rejected: 'review',
  conflicted: 'review',
}
