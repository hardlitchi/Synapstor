// 読まれ方（0027_node_reads、decisions §57）の読み書き。読んだ回数は node_reads に日ごとで持ち、
// 変更の回数は revisions から数える（版に作者と時刻が既にあるので二重に持たない）。
import type { NodeStatus } from '@synapstor/shared'
import type { UsageCountRow, UsageNodeRow, UsageRepository } from '../repositories.js'
import type { StatementCache } from './rows.js'

export class SqliteUsageRepository implements UsageRepository {
  constructor(private readonly sql: StatementCache) {}

  /**
   * 1 回読んだことを記録する。同じ読み手・同じノードの最後の記録から minGapMs 以内なら数えない。
   * 間隔は「最後に数えた時刻」から測る（読み続けている間ずっと 1 回にならないよう、読むたびに延ばさない）。
   */
  recordRead(nodeId: string, actor: string, at: string, minGapMs: number): boolean {
    const last = this.sql.get('SELECT MAX(last_at) AS last_at FROM node_reads WHERE node_id = ? AND actor = ?').get(nodeId, actor) as
      | { last_at: string | null }
      | undefined
    if (last?.last_at && Date.parse(at) - Date.parse(last.last_at) < minGapMs) return false
    this.sql
      .get(
        `INSERT INTO node_reads (node_id, actor, day, count, first_at, last_at) VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (node_id, actor, day) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
      )
      .run(nodeId, actor, at.slice(0, 10), at, at)
    return true
  }

  readCounts(sinceDay: string, nodeId?: string): UsageCountRow[] {
    const where = nodeId === undefined ? '' : 'WHERE node_id = ?'
    const stmt = this.sql.get(
      `SELECT node_id, actor, SUM(count) AS total, SUM(CASE WHEN day >= ? THEN count ELSE 0 END) AS recent, MAX(last_at) AS last_at
       FROM node_reads ${where} GROUP BY node_id, actor`,
    )
    return (nodeId === undefined ? stmt.all(sinceDay) : stmt.all(sinceDay, nodeId)) as UsageCountRow[]
  }

  /** 反映された版（作成を含む）。提案のまま・却下・競合は「変えた」に数えない。マージされた提案は数える。 */
  editCounts(sinceIso: string, nodeId?: string): UsageCountRow[] {
    const where = nodeId === undefined ? '' : 'AND node_id = ?'
    const stmt = this.sql.get(
      `SELECT node_id, author AS actor, COUNT(*) AS total, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS recent, MAX(created_at) AS last_at
       FROM revisions WHERE state IN ('applied', 'merged') ${where} GROUP BY node_id, author`,
    )
    return (nodeId === undefined ? stmt.all(sinceIso) : stmt.all(sinceIso, nodeId)) as UsageCountRow[]
  }

  trackingSince(): string | null {
    const row = this.sql.get('SELECT MIN(first_at) AS first_at FROM node_reads').get() as { first_at: string | null } | undefined
    return row?.first_at ?? null
  }

  listNodes(): UsageNodeRow[] {
    const rows = this.sql
      .get('SELECT id, path, kind, title, tldr, status, tags, author, created_at, updated_at FROM nodes')
      .all() as Array<Omit<UsageNodeRow, 'tags' | 'status'> & { tags: string; status: NodeStatus }>
    return rows.map((row) => ({ ...row, tags: JSON.parse(row.tags) as string[] }))
  }
}
