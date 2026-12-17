import type { Actor, Role } from '@synapstor/shared'
import type { ApiTokenRecord, TokenRepository, WebSessionRecord } from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface TokenRow {
  id: string
  token_sha256: string
  actor: string
  role: string
  label: string | null
  host: string | null
  issued_by: string | null
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

/**
 * 接続トークンと Web セッション。平文はここに来ない（auth 層がハッシュにしてから渡す）。
 * ハッシュの一致で行を引くこと自体は timing-safe ではないが、引くキーが SHA-256 なので
 * 応答時間から平文を推測する手がかりにはならない。最終的な比較は auth 層が timing-safe に行う。
 */
export class SqliteTokenRepository implements TokenRepository {
  constructor(private readonly sql: StatementCache) {}

  insert(token: ApiTokenRecord): void {
    const issuedBy = token.issued_by !== undefined ? token.issued_by : token.role === 'human' ? token.actor : null
    this.sql
      .get(
        `INSERT INTO api_tokens (id, token_sha256, actor, role, label, host, issued_by, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(token.id, token.token_sha256, token.actor, token.role, token.label, token.host, issuedBy, token.created_at, token.last_used_at, token.revoked_at)
  }

  findById(id: string): ApiTokenRecord | null {
    const row = this.sql.get('SELECT * FROM api_tokens WHERE id = ?').get(id) as TokenRow | undefined
    return row ? tokenFromRow(row) : null
  }

  findActiveBySha256(tokenSha256: string): ApiTokenRecord | null {
    const row = this.sql.get('SELECT * FROM api_tokens WHERE token_sha256 = ? AND revoked_at IS NULL').get(tokenSha256) as
      | TokenRow
      | undefined
    return row ? tokenFromRow(row) : null
  }

  list(): ApiTokenRecord[] {
    return (this.sql.get('SELECT * FROM api_tokens ORDER BY created_at, id').all() as TokenRow[]).map(tokenFromRow)
  }

  updateIssuedBy(id: string, issuedBy: Actor): boolean {
    return changes(this.sql.get('UPDATE api_tokens SET issued_by = ? WHERE id = ? AND revoked_at IS NULL').run(issuedBy, id)) === 1
  }

  revoke(id: string, at: string): boolean {
    return changes(this.sql.get('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(at, id)) === 1
  }

  revokeAllForUser(actor: Actor, at: string): number {
    return changes(
      this.sql.get('UPDATE api_tokens SET revoked_at = ? WHERE (actor = ? OR issued_by = ?) AND revoked_at IS NULL').run(at, actor, actor),
    )
  }

  countActiveForUser(actor: Actor): number {
    const row = this.sql
      .get('SELECT COUNT(*) AS n FROM api_tokens WHERE (actor = ? OR issued_by = ?) AND revoked_at IS NULL')
      .get(actor, actor) as { n: number }
    return Number(row.n)
  }

  touch(id: string, at: string): void {
    this.sql.get('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(at, id)
  }

  activeByHost(): Array<{ host: string; tokens: number; last_used_at: string | null }> {
    return this.sql
      .get(
        `SELECT host, COUNT(*) AS tokens, MAX(last_used_at) AS last_used_at FROM api_tokens
         WHERE host IS NOT NULL AND revoked_at IS NULL GROUP BY host ORDER BY host`,
      )
      .all() as Array<{ host: string; tokens: number; last_used_at: string | null }>
  }

  insertWebSession(session: WebSessionRecord): void {
    this.sql
      .get('INSERT INTO web_sessions (id_sha256, actor, created_at, last_seen_at, expires_at, scope, credential_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(session.id_sha256, session.actor, session.created_at, session.last_seen_at, session.expires_at, session.scope, session.credential_id)
  }

  findWebSession(idSha256: string, now: string): WebSessionRecord | null {
    const row = this.sql.get('SELECT * FROM web_sessions WHERE id_sha256 = ? AND expires_at > ?').get(idSha256, now) as
      | (Omit<WebSessionRecord, 'actor'> & { actor: string })
      | undefined
    return row ? { ...row, actor: row.actor as Actor } : null
  }

  touchWebSession(idSha256: string, at: string, expiresAt: string): void {
    this.sql.get('UPDATE web_sessions SET last_seen_at = ?, expires_at = ? WHERE id_sha256 = ?').run(at, expiresAt, idSha256)
  }

  deleteWebSession(idSha256: string): boolean {
    return changes(this.sql.get('DELETE FROM web_sessions WHERE id_sha256 = ?').run(idSha256)) === 1
  }

  upgradeWebSession(idSha256: string, credentialId: string): boolean {
    return changes(this.sql.get(`UPDATE web_sessions SET scope = 'full', credential_id = ? WHERE id_sha256 = ?`).run(credentialId, idSha256)) === 1
  }

  deleteWebSessionsByCredential(credentialId: string): number {
    return changes(this.sql.get('DELETE FROM web_sessions WHERE credential_id = ?').run(credentialId))
  }

  deleteOtherWebSessions(actor: Actor, keepIdSha256: string): number {
    return changes(this.sql.get('DELETE FROM web_sessions WHERE actor = ? AND id_sha256 <> ?').run(actor, keepIdSha256))
  }

  deleteAllWebSessionsByActor(actor: Actor): number {
    return changes(this.sql.get('DELETE FROM web_sessions WHERE actor = ?').run(actor))
  }

  countActiveWebSessionsByActor(actor: Actor, now: string): number {
    const row = this.sql.get('SELECT COUNT(*) AS n FROM web_sessions WHERE actor = ? AND expires_at > ?').get(actor, now) as { n: number }
    return Number(row.n)
  }

  purgeExpiredWebSessions(now: string): number {
    return changes(this.sql.get('DELETE FROM web_sessions WHERE expires_at <= ?').run(now))
  }
}

function tokenFromRow(row: TokenRow): ApiTokenRecord {
  return { ...row, actor: row.actor as Actor, role: row.role as Role, issued_by: (row.issued_by as Actor | null) ?? null }
}
