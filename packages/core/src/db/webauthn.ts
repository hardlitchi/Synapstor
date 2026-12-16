import type { Actor } from '@synapstor/shared'
import type { WebAuthnCredentialRecord, WebAuthnRepository } from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface CredentialRow {
  id: string
  actor: string
  credential_id: string
  public_key: string
  counter: number
  transports: string
  user_handle: string
  name: string
  backed_up: number
  status: 'active' | 'revoked'
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

/**
 * パスキーの行（0004_webauthn.sql）。DELETE は書かない（トリガも止める）。
 * 「カウンタが進んだときだけ受ける」は SELECT してから比べず、UPDATE の WHERE で比べて更新件数で判定する。
 * 同じ署名を同時に 2 回送られても、片方しか通らないようにするため。
 */
export class SqliteWebAuthnRepository implements WebAuthnRepository {
  constructor(private readonly sql: StatementCache) {}

  insert(c: WebAuthnCredentialRecord): void {
    this.sql
      .get(
        `INSERT INTO webauthn_credentials (id, actor, credential_id, public_key, counter, transports, user_handle, name, backed_up,
                                           status, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.id,
        c.actor,
        c.credential_id,
        c.public_key,
        c.counter,
        JSON.stringify(c.transports),
        c.user_handle,
        c.name,
        c.backed_up ? 1 : 0,
        c.status,
        c.created_at,
        c.last_used_at,
        c.revoked_at,
      )
  }

  findById(id: string): WebAuthnCredentialRecord | null {
    const row = this.sql.get('SELECT * FROM webauthn_credentials WHERE id = ?').get(id) as CredentialRow | undefined
    return row ? fromRow(row) : null
  }

  findByCredentialId(credentialId: string): WebAuthnCredentialRecord | null {
    const row = this.sql.get('SELECT * FROM webauthn_credentials WHERE credential_id = ?').get(credentialId) as CredentialRow | undefined
    return row ? fromRow(row) : null
  }

  listActive(actor?: Actor): WebAuthnCredentialRecord[] {
    const rows =
      actor === undefined
        ? this.sql.get(`SELECT * FROM webauthn_credentials WHERE status = 'active' ORDER BY created_at, id`).all()
        : this.sql.get(`SELECT * FROM webauthn_credentials WHERE status = 'active' AND actor = ? ORDER BY created_at, id`).all(actor)
    return (rows as CredentialRow[]).map(fromRow)
  }

  countActive(actor?: Actor): number {
    if (actor !== undefined) return this.countActiveByActor(actor)
    const row = this.sql.get(`SELECT count(*) AS n FROM webauthn_credentials WHERE status = 'active'`).get() as { n: number }
    return Number(row.n)
  }

  countActiveByActor(actor: Actor): number {
    const row = this.sql.get(`SELECT count(*) AS n FROM webauthn_credentials WHERE status = 'active' AND actor = ?`).get(actor) as { n: number }
    return Number(row.n)
  }

  rename(id: string, name: string): boolean {
    return changes(this.sql.get(`UPDATE webauthn_credentials SET name = ? WHERE id = ? AND status = 'active'`).run(name, id)) === 1
  }

  revoke(id: string, at: string): boolean {
    return changes(this.sql.get(`UPDATE webauthn_credentials SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'`).run(at, id)) === 1
  }

  revokeAllByActor(actor: Actor, at: string): number {
    return changes(this.sql.get(`UPDATE webauthn_credentials SET status = 'revoked', revoked_at = ? WHERE actor = ? AND status = 'active'`).run(at, actor))
  }

  recordUse(id: string, newCounter: number, at: string): boolean {
    // カウンタを持たない認証器（同期されるパスキーの多く）は常に 0 を返す。そのときは 0 同士だけを受ける。
    // 一度でも 0 より大きい値を返した認証器が 0 や同じ値を返したら、複製を疑って受けない
    return (
      changes(
        this.sql
          .get(
            `UPDATE webauthn_credentials SET counter = ?, last_used_at = ?
             WHERE id = ? AND status = 'active' AND ((? = 0 AND counter = 0) OR counter < ?)`,
          )
          .run(newCounter, at, id, newCounter, newCounter),
      ) === 1
    )
  }
}

function fromRow(row: CredentialRow): WebAuthnCredentialRecord {
  return {
    ...row,
    actor: row.actor as Actor,
    counter: Number(row.counter),
    transports: JSON.parse(row.transports) as string[],
    backed_up: Number(row.backed_up) === 1,
  }
}
