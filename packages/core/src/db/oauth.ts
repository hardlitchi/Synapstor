import type { Actor } from '@synapstor/shared'
import type {
  AuthEventRecord,
  AuthEventWrite,
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthGrantListItem,
  OAuthGrantRecord,
  OAuthRepository,
  OAuthTokenRecord,
} from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface ClientRow {
  client_id: string
  registration_type: 'dcr'
  client_name: string | null
  redirect_uris: string
  created_at: string
  created_ip: string | null
}

/**
 * OAuth の行（0003_oauth.sql）。平文の秘密はここに来ない。
 * 「1 回だけ使う」は `UPDATE ... WHERE used_at IS NULL` の更新件数で判定する。SELECT してから UPDATE すると、
 * 同じコードを同時に 2 つ投げられたときに両方が「未使用」を読んでしまうため。
 */
export class SqliteOAuthRepository implements OAuthRepository {
  constructor(private readonly sql: StatementCache) {}

  insertClient(client: OAuthClientRecord): void {
    this.sql
      .get('INSERT INTO oauth_clients (client_id, registration_type, client_name, redirect_uris, created_at, created_ip) VALUES (?, ?, ?, ?, ?, ?)')
      .run(client.client_id, client.registration_type, client.client_name, JSON.stringify(client.redirect_uris), client.created_at, client.created_ip)
  }

  findClient(clientId: string): OAuthClientRecord | null {
    const row = this.sql.get('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId) as ClientRow | undefined
    return row ? clientFromRow(row) : null
  }

  insertCode(code: OAuthCodeRecord): void {
    this.sql
      .get(
        `INSERT INTO oauth_codes (code_sha256, client_id, redirect_uri, code_challenge, resource, scope, actor, approved_by,
                                  created_at, expires_at, used_at, grant_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        code.code_sha256,
        code.client_id,
        code.redirect_uri,
        code.code_challenge,
        code.resource,
        code.scope,
        code.actor,
        code.approved_by,
        code.created_at,
        code.expires_at,
        code.used_at,
        code.grant_id,
      )
  }

  findCode(codeSha256: string): OAuthCodeRecord | null {
    const row = this.sql.get('SELECT * FROM oauth_codes WHERE code_sha256 = ?').get(codeSha256) as OAuthCodeRecord | undefined
    return row ? { ...row, actor: row.actor as Actor, approved_by: row.approved_by as Actor } : null
  }

  markCodeUsed(codeSha256: string, at: string, grantId: string): boolean {
    return changes(this.sql.get('UPDATE oauth_codes SET used_at = ?, grant_id = ? WHERE code_sha256 = ? AND used_at IS NULL').run(at, grantId, codeSha256)) === 1
  }

  insertGrant(grant: OAuthGrantRecord): void {
    this.sql
      .get(
        `INSERT INTO oauth_grants (id, client_id, actor, scope, resource, approved_by, created_at, expires_at, last_used_at, revoked_at, revoked_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        grant.id,
        grant.client_id,
        grant.actor,
        grant.scope,
        grant.resource,
        grant.approved_by,
        grant.created_at,
        grant.expires_at,
        grant.last_used_at,
        grant.revoked_at,
        grant.revoked_reason,
      )
  }

  findGrant(id: string): OAuthGrantRecord | null {
    const row = this.sql.get('SELECT * FROM oauth_grants WHERE id = ?').get(id) as OAuthGrantRecord | undefined
    return row ? grantFromRow(row) : null
  }

  listActiveGrants(now: string): OAuthGrantListItem[] {
    const rows = this.sql
      .get(
        `SELECT g.*, c.client_name, c.redirect_uris AS client_redirect_uris
         FROM oauth_grants g JOIN oauth_clients c ON c.client_id = g.client_id
         WHERE g.revoked_at IS NULL AND g.expires_at > ?
         ORDER BY g.created_at DESC, g.id DESC`,
      )
      .all(now) as Array<OAuthGrantRecord & { client_name: string | null; client_redirect_uris: string }>
    return rows.map(({ client_name, client_redirect_uris, ...grant }) => ({
      ...grantFromRow(grant),
      client_name,
      redirect_uris: JSON.parse(client_redirect_uris) as string[],
    }))
  }

  touchGrant(id: string, at: string): void {
    this.sql.get('UPDATE oauth_grants SET last_used_at = ? WHERE id = ?').run(at, id)
  }

  revokeGrant(id: string, at: string, reason: string): boolean {
    const revoked = changes(this.sql.get('UPDATE oauth_grants SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL').run(at, reason, id)) === 1
    // grant がもう止まっていても、取りこぼしたトークンが無いように毎回そろえる
    this.sql.get('UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL').run(at, id)
    return revoked
  }

  revokeGrantsByApprover(actor: Actor, at: string, reason: string): number {
    const grants = this.sql
      .get('SELECT id FROM oauth_grants WHERE approved_by = ? AND revoked_at IS NULL')
      .all(actor) as Array<{ id: string }>
    let count = 0
    for (const g of grants) {
      if (this.revokeGrant(g.id, at, reason)) count++
    }
    return count
  }

  countActiveGrantsByApprover(actor: Actor, now: string): number {
    const row = this.sql
      .get('SELECT COUNT(*) AS n FROM oauth_grants WHERE approved_by = ? AND revoked_at IS NULL AND expires_at > ?')
      .get(actor, now) as { n: number }
    return Number(row.n)
  }

  insertToken(token: OAuthTokenRecord): void {
    this.sql
      .get('INSERT INTO oauth_tokens (token_sha256, grant_id, kind, created_at, expires_at, used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(token.token_sha256, token.grant_id, token.kind, token.created_at, token.expires_at, token.used_at, token.revoked_at)
  }

  findToken(tokenSha256: string): OAuthTokenRecord | null {
    return (this.sql.get('SELECT * FROM oauth_tokens WHERE token_sha256 = ?').get(tokenSha256) as OAuthTokenRecord | undefined) ?? null
  }

  markTokenUsed(tokenSha256: string, at: string): boolean {
    return (
      changes(this.sql.get('UPDATE oauth_tokens SET used_at = ? WHERE token_sha256 = ? AND used_at IS NULL AND revoked_at IS NULL').run(at, tokenSha256)) === 1
    )
  }

  revokeToken(tokenSha256: string, at: string): boolean {
    return changes(this.sql.get('UPDATE oauth_tokens SET revoked_at = ? WHERE token_sha256 = ? AND revoked_at IS NULL').run(at, tokenSha256)) === 1
  }

  revokeGrantTokens(grantId: string, at: string): number {
    // 使用済みのリフレッシュトークンは取り消さない。猶予の後にもう一度来たとき「再使用」と分かるように残す
    return changes(this.sql.get('UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL AND used_at IS NULL').run(at, grantId))
  }

  countLiveRefreshTokens(grantId: string, now: string): number {
    const row = this.sql
      .get(`SELECT count(*) AS n FROM oauth_tokens WHERE grant_id = ? AND kind = 'refresh' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`)
      .get(grantId, now) as { n: number }
    return Number(row.n)
  }

  purgeExpired(now: string, staleClientBefore: string): { codes: number; tokens: number; clients: number } {
    const codes = changes(this.sql.get('DELETE FROM oauth_codes WHERE expires_at <= ?').run(now))
    const tokens = changes(this.sql.get('DELETE FROM oauth_tokens WHERE expires_at <= ?').run(now))
    // 登録だけして一度も交換しなかったクライアント（DCR は誰でも呼べるので、放っておくと溜まる）。
    // コードが残っているもの・grant があるものは外部キーで参照されているので消さない
    const clients = changes(
      this.sql
        .get(
          `DELETE FROM oauth_clients
           WHERE created_at < ?
             AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.client_id)
             AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.client_id = oauth_clients.client_id)`,
        )
        .run(staleClientBefore),
    )
    return { codes, tokens, clients }
  }

  appendEvent(event: AuthEventWrite): void {
    this.sql
      .get('INSERT INTO auth_events (at, kind, outcome, actor, client_id, ip, user_agent, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        event.at,
        event.kind,
        event.outcome,
        event.actor ?? null,
        event.client_id ?? null,
        event.ip ?? null,
        event.user_agent ?? null,
        event.detail ?? null,
      )
  }

  listEvents(options: { limit: number; before?: number }): AuthEventRecord[] {
    if (options.before !== undefined) {
      return this.sql.get('SELECT * FROM auth_events WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(options.before, options.limit) as AuthEventRecord[]
    }
    return this.sql.get('SELECT * FROM auth_events ORDER BY seq DESC LIMIT ?').all(options.limit) as AuthEventRecord[]
  }

  purgeEventsOlderThan(olderThan: string): number {
    return changes(this.sql.get('DELETE FROM auth_events WHERE at < ?').run(olderThan))
  }
}

function clientFromRow(row: ClientRow): OAuthClientRecord {
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris) as string[] }
}

function grantFromRow(row: OAuthGrantRecord): OAuthGrantRecord {
  return { ...row, actor: row.actor as Actor, approved_by: row.approved_by as Actor }
}
