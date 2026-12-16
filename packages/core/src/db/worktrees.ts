import type { Worktree } from '@synapstor/shared'
import type { WorktreeRepository, WorktreeUpsert } from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface WorktreeRow {
  id: string
  host: string | null
  repo_key: string | null
  label: string
  branch: string | null
  head: string | null
  upstream: string | null
  ahead: number | null
  behind: number | null
  dirty: number | null
  last_actor: string
  first_seen_at: string
  last_seen_at: string
  gone_at: string | null
}

function worktreeFromRow(row: WorktreeRow): Worktree {
  return {
    id: row.id,
    host: row.host,
    repo_key: row.repo_key,
    label: row.label,
    branch: row.branch,
    head: row.head,
    upstream: row.upstream,
    ahead: row.ahead,
    behind: row.behind,
    dirty: row.dirty,
    last_actor: row.last_actor,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    gone_at: row.gone_at,
  }
}

/**
 * 作業コピー（0014_worktrees.sql）。端末の git の写しなので、届いた値で上書きする。
 * 消さない（トリガが止める）。人の「片付け済み」は gone_at で、また報告が来たら戻す。
 */
export class SqliteWorktreeRepository implements WorktreeRepository {
  constructor(private readonly sql: StatementCache) {}

  upsert(w: WorktreeUpsert): void {
    // 部分の報告（partial）では送られなかった項目に今の値を残す。better-sqlite3 は ?NNN の番号付きを受けないので、
    // 同じ値を位置の ? に繰り返して渡す
    const fields = [
      ['branch', w.branch],
      ['head', w.head],
      ['upstream', w.upstream],
      ['ahead', w.ahead],
      ['behind', w.behind],
      ['dirty', w.dirty],
    ] as const
    const partial = w.partial ? 1 : 0
    this.sql
      .get(
        `INSERT INTO worktrees (id, host, repo_key, label, branch, head, upstream, ahead, behind, dirty, last_actor, first_seen_at, last_seen_at, gone_at)
         VALUES (?, ?, ?, COALESCE(?, 'repo'), ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT (id) DO UPDATE SET
           -- repo_key は start（project= を送るとき）にしか来ない。update で消さないよう、来たときだけ書き換える
           repo_key = COALESCE(excluded.repo_key, worktrees.repo_key),
           label = COALESCE(?, worktrees.label),
           ${fields.map(([column]) => `${column} = CASE WHEN ? = 1 THEN COALESCE(excluded.${column}, worktrees.${column}) ELSE excluded.${column} END`).join(',\n           ')},
           last_actor = excluded.last_actor,
           last_seen_at = excluded.last_seen_at,
           gone_at = NULL`,
      )
      .run(
        w.id,
        w.host,
        w.repoKey,
        w.label,
        ...fields.map(([, value]) => value),
        w.actor,
        w.at,
        w.at,
        w.label,
        ...fields.map(() => partial),
      )
  }

  findById(id: string): Worktree | null {
    const row = this.sql.get('SELECT * FROM worktrees WHERE id = ?').get(id) as WorktreeRow | undefined
    return row ? worktreeFromRow(row) : null
  }

  list(options: { host?: string; includeGone: boolean; limit: number }): Worktree[] {
    const where: string[] = []
    const params: unknown[] = []
    if (!options.includeGone) where.push('gone_at IS NULL')
    if (options.host) {
      where.push('host = ?')
      params.push(options.host)
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const rows = this.sql.get(`SELECT * FROM worktrees ${whereSql} ORDER BY last_seen_at DESC, id ASC LIMIT ?`).all(...params, options.limit) as WorktreeRow[]
    return rows.map(worktreeFromRow)
  }

  listWithLocalChanges(limit: number): Worktree[] {
    const rows = this.sql
      .get(`SELECT * FROM worktrees WHERE gone_at IS NULL AND (COALESCE(dirty, 0) > 0 OR COALESCE(ahead, 0) > 0) ORDER BY last_seen_at DESC, id ASC LIMIT ?`)
      .all(limit) as WorktreeRow[]
    return rows.map(worktreeFromRow)
  }

  markGone(id: string, at: string): boolean {
    return changes(this.sql.get('UPDATE worktrees SET gone_at = ? WHERE id = ? AND gone_at IS NULL').run(at, id)) === 1
  }
}
