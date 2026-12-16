import type { Actor, TaskLease, TaskLeaseFreeReason } from '@synapstor/shared'
import type { LeaseClaim, TaskLeaseRepository } from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface LeaseRow {
  node_id: string
  session_id: string
  actor: string
  lease_ms: number
  claimed_at: string
  renewed_at: string
  expires_at: string
  released_at: string | null
  released_by: string | null
  session_state: string | null
}

/**
 * タスクのリース（0007_repos_and_leases.sql）。
 *
 * 「空いているか」の判定は SQL の WHERE に 1 回だけ書き、取得（claim）は INSERT ... ON CONFLICT DO UPDATE ... WHERE
 * の 1 文で行う。読んでから書く 2 手にすると、別の接続（CLI や別プロセス）が間に入ったとき両方が
 * 「空いている」と読んで両方取れてしまう。1 文なら SQLite が行の判定と書き込みを分けずに行い、
 * 変更行数（0 か 1）で勝ち負けが決まる。
 */
// 空いている（= 取ってよい）条件。excluded.renewed_at が「いま」。同じセッションの取り直しは延長として通す
const FREE_OR_MINE = `
  task_leases.released_at IS NOT NULL
  OR task_leases.expires_at <= excluded.renewed_at
  OR task_leases.session_id = excluded.session_id
  OR NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = task_leases.session_id AND s.state = 'active')`

// ISO 8601（toISOString と同じ形）で「いま + lease_ms」を作る。延長を 1 文の UPDATE で済ませるため
const EXPIRES_FROM = (now: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${now}, '+' || (lease_ms / 1000.0) || ' seconds')`

export class SqliteTaskLeaseRepository implements TaskLeaseRepository {
  constructor(private readonly sql: StatementCache) {}

  find(nodeId: string, now: string): TaskLease | null {
    const row = this.sql
      .get(
        `SELECT l.*, s.state AS session_state FROM task_leases l LEFT JOIN sessions s ON s.id = l.session_id WHERE l.node_id = ?`,
      )
      .get(nodeId) as LeaseRow | undefined
    return row ? leaseFromRow(row, now) : null
  }

  claim(claim: LeaseClaim): boolean {
    const result = this.sql
      .get(
        `INSERT INTO task_leases (node_id, session_id, actor, lease_ms, claimed_at, renewed_at, expires_at, released_at, released_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT (node_id) DO UPDATE SET
           -- 同じセッションの取り直し（延長）では、取得した時刻を残す
           claimed_at = CASE WHEN task_leases.session_id = excluded.session_id AND task_leases.released_at IS NULL
                             THEN task_leases.claimed_at ELSE excluded.claimed_at END,
           session_id = excluded.session_id,
           actor = excluded.actor,
           lease_ms = excluded.lease_ms,
           renewed_at = excluded.renewed_at,
           expires_at = excluded.expires_at,
           released_at = NULL,
           released_by = NULL
         WHERE ${FREE_OR_MINE}`,
      )
      .run(claim.nodeId, claim.sessionId, claim.actor, claim.leaseMs, claim.now, claim.now, claim.expiresAt)
    return changes(result) === 1
  }

  renewBySession(sessionId: string, now: string, until?: string): number {
    // 解放済みのものは延ばさない。期限を過ぎていても、誰にも取られていなければ（行がまだこのセッションのもの）延ばす
    // until（レート制限待機など）が渡されたときは、通常の延長と until の遅いほうまで延ばす
    const result = until
      ? this.sql
          .get(
            `UPDATE task_leases SET renewed_at = ?, expires_at = MAX(${EXPIRES_FROM('?')}, ?) WHERE session_id = ? AND released_at IS NULL`,
          )
          .run(now, now, until, sessionId)
      : this.sql
          .get(`UPDATE task_leases SET renewed_at = ?, expires_at = ${EXPIRES_FROM('?')} WHERE session_id = ? AND released_at IS NULL`)
          .run(now, now, sessionId)
    return changes(result)
  }

  release(nodeId: string, sessionId: string | null, at: string, by: Actor): boolean {
    // sessionId が null なら担当を問わず外す（人の強制解放）
    const result =
      sessionId === null
        ? this.sql.get('UPDATE task_leases SET released_at = ?, released_by = ? WHERE node_id = ? AND released_at IS NULL').run(at, by, nodeId)
        : this.sql
            .get('UPDATE task_leases SET released_at = ?, released_by = ? WHERE node_id = ? AND session_id = ? AND released_at IS NULL')
            .run(at, by, nodeId, sessionId)
    return changes(result) === 1
  }

  listLiveBySessions(sessionIds: string[], now: string): Array<{ node_id: string; session_id: string }> {
    if (sessionIds.length === 0) return []
    // sessionIds は作業中のセッションから来るので、担当セッションの状態はここでは見なくてよい（期限と解放だけ）
    return this.sql
      .get(
        `SELECT node_id, session_id FROM task_leases
          WHERE released_at IS NULL AND expires_at > ? AND session_id IN (SELECT value FROM json_each(?))
          ORDER BY claimed_at ASC, node_id ASC`,
      )
      .all(now, JSON.stringify(sessionIds)) as Array<{ node_id: string; session_id: string }>
  }
}

function leaseFromRow(row: LeaseRow, now: string): TaskLease {
  let freeReason: TaskLeaseFreeReason | null = null
  if (row.released_at !== null) freeReason = 'released'
  else if (row.session_state !== 'active') freeReason = 'session_ended'
  else if (row.expires_at <= now) freeReason = 'expired'
  return {
    node_id: row.node_id,
    session_id: row.session_id,
    actor: row.actor as Actor,
    claimed_at: row.claimed_at,
    renewed_at: row.renewed_at,
    expires_at: row.expires_at,
    released_at: row.released_at,
    released_by: row.released_by as Actor | null,
    live: freeReason === null,
    free_reason: freeReason,
  }
}
