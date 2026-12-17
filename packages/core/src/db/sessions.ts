import type { Session, SessionEvent, SessionState } from '@synapstor/shared'
import type { SessionRepository } from '../repositories.js'
import { sessionEventFromRow, sessionFromRow, type SessionEventRow, type SessionRow, type StatementCache } from './rows.js'

/**
 * 作業セッション（decisions §13）。sessions は上書きする軽量テーブル、
 * session_events は追記のみ（トリガが UPDATE / DELETE を止める）。
 */
export class SqliteSessionRepository implements SessionRepository {
  constructor(private readonly sql: StatementCache) {}

  start(session: Session, firstEvent: SessionEvent): void {
    this.sql
      .get(
        `INSERT INTO sessions (id, actor, vendor, host, project_ref, title, state, source, started_at, last_seen_at, ended_at, summary, paused_until, pause_reason, worktree_id, remote_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.actor,
        session.vendor,
        session.host,
        session.project_ref,
        session.title,
        session.state,
        session.source,
        session.started_at,
        session.last_seen_at,
        session.ended_at,
        session.summary,
        session.paused_until ?? null,
        session.pause_reason ?? null,
        session.worktree_id ?? null,
        session.remote_session_id ?? null,
      )
    this.insertEvent(firstEvent)
  }

  findById(id: string): Session | null {
    const row = this.sql.get('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined
    return row ? sessionFromRow(row) : null
  }

  touch(id: string, event: SessionEvent): void {
    this.sql.get('UPDATE sessions SET last_seen_at = ?, paused_until = NULL, pause_reason = NULL WHERE id = ?').run(event.at, id)
    this.insertEvent(event)
  }

  seen(id: string, at: string): void {
    // 終わったセッションを生き返らせない（自動終了と同時にツールが呼ばれても）
    this.sql.get(`UPDATE sessions SET last_seen_at = ?, paused_until = NULL, pause_reason = NULL WHERE id = ? AND state = 'active' AND last_seen_at < ?`).run(at, id, at)
  }

  pause(id: string, pausedUntil: string, pauseReason: string, event: SessionEvent): void {
    this.sql.get('UPDATE sessions SET paused_until = ?, pause_reason = ?, last_seen_at = ? WHERE id = ?').run(pausedUntil, pauseReason, event.at, id)
    this.insertEvent(event)
  }

  findActive(actor: string, host: string | null | undefined): Session | null {
    const row = (
      host === undefined
        ? this.sql.get(`SELECT * FROM sessions WHERE actor = ? AND state = 'active' ORDER BY last_seen_at DESC, id DESC LIMIT 1`).get(actor)
        : this.sql.get(`SELECT * FROM sessions WHERE actor = ? AND state = 'active' AND host IS ? ORDER BY last_seen_at DESC, id DESC LIMIT 1`).get(actor, host)
    ) as SessionRow | undefined
    return row ? sessionFromRow(row) : null
  }

  findActiveByRemote(actor: string, remoteSessionId: string): Session | null {
    const row = this.sql
      .get(`SELECT * FROM sessions WHERE actor = ? AND remote_session_id = ? AND state = 'active' ORDER BY last_seen_at DESC, id DESC LIMIT 1`)
      .get(actor, remoteSessionId) as SessionRow | undefined
    return row ? sessionFromRow(row) : null
  }

  findAdoptable(actor: string, host: string | null, startedSince: string): Session | null {
    // 端末名の無い auto のセッション（端末名の無いトークンでのツール呼び出し）も、端末名付きの start が引き継げるようにする
    const row = this.sql
      .get(
        `SELECT * FROM sessions WHERE actor = ? AND state = 'active' AND (host IS ? OR host IS NULL) AND source IN ('auto', 'hook')
           AND started_at >= ?
         ORDER BY started_at DESC, id DESC LIMIT 1`,
      )
      .get(actor, host, startedSince) as SessionRow | undefined
    return row ? sessionFromRow(row) : null
  }

  adopt(id: string, fields: { title: string; projectRef: string | null; host: string | null }, event: SessionEvent): void {
    this.sql
      .get(`UPDATE sessions SET source = 'report', title = ?, project_ref = COALESCE(?, project_ref), host = COALESCE(host, ?), last_seen_at = ? WHERE id = ?`)
      .run(fields.title, fields.projectRef, fields.host, event.at, id)
    this.insertEvent(event)
  }

  setWorktree(id: string, worktreeId: string): void {
    this.sql.get('UPDATE sessions SET worktree_id = ? WHERE id = ? AND worktree_id IS NOT ?').run(worktreeId, id, worktreeId)
  }

  listActiveByWorktrees(worktreeIds: string[]): Session[] {
    if (worktreeIds.length === 0) return []
    // IN の数を固定しないので、文のキャッシュには入れず json_each で受ける
    const rows = this.sql
      .get(`SELECT * FROM sessions WHERE state = 'active' AND worktree_id IN (SELECT value FROM json_each(?)) ORDER BY last_seen_at DESC, id DESC`)
      .all(JSON.stringify(worktreeIds)) as SessionRow[]
    return rows.map(sessionFromRow)
  }

  listIdle(before: string, limit: number): Session[] {
    const rows = this.sql
      .get(
        `SELECT * FROM sessions WHERE state = 'active' AND last_seen_at < ? AND (paused_until IS NULL OR paused_until <= ?) ORDER BY last_seen_at ASC LIMIT ?`,
      )
      .all(before, before, limit) as SessionRow[]
    return rows.map(sessionFromRow)
  }

  end(id: string, endedAt: string, summary: string | null, event: SessionEvent): void {
    this.sql
      .get(`UPDATE sessions SET state = 'ended', ended_at = ?, last_seen_at = ?, summary = COALESCE(?, summary) WHERE id = ?`)
      .run(endedAt, endedAt, summary, id)
    this.insertEvent(event)
  }

  list(options: { state?: SessionState; projectRef?: string; host?: string; limit: number }): Session[] {
    const where: string[] = []
    const params: unknown[] = []
    if (options.state) {
      where.push('state = ?')
      params.push(options.state)
    }
    if (options.projectRef) {
      where.push('project_ref = ?')
      params.push(options.projectRef)
    }
    if (options.host) {
      where.push('host = ?')
      params.push(options.host)
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const rows = this.sql
      .get(`SELECT * FROM sessions ${whereSql} ORDER BY last_seen_at DESC, id DESC LIMIT ?`)
      .all(...params, options.limit) as SessionRow[]
    return rows.map(sessionFromRow)
  }

  lastSeenByHost(): Array<{ host: string; last_seen_at: string }> {
    return this.sql
      .get('SELECT host, MAX(last_seen_at) AS last_seen_at FROM sessions WHERE host IS NOT NULL GROUP BY host')
      .all() as Array<{ host: string; last_seen_at: string }>
  }

  listEvents(sessionId: string, limit: number): SessionEvent[] {
    const rows = this.sql
      .get('SELECT * FROM session_events WHERE session_id = ? ORDER BY at DESC, id DESC LIMIT ?')
      .all(sessionId, limit) as SessionEventRow[]
    return rows.map(sessionEventFromRow)
  }

  lastEvent(sessionId: string): SessionEvent | null {
    return this.listEvents(sessionId, 1)[0] ?? null
  }

  private insertEvent(event: SessionEvent): void {
    this.sql
      .get('INSERT INTO session_events (id, session_id, at, kind, message) VALUES (?, ?, ?, ?, ?)')
      .run(event.id, event.session_id, event.at, event.kind, event.message)
  }
}
