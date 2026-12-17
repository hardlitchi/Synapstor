import type { Actor, UserRecord, UserRole, UserStatus } from '@synapstor/shared'
import type { UserRepository } from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface UserRow {
  actor: string
  display_name: string
  role: string
  status: string
  created_at: string
  created_by: string
  suspended_at: string | null
}

/**
 * チームメンバーの台帳（0017_multi_user.sql、decisions §30）。
 * 物理削除はしない（トリガも止める）。離脱・権限剥奪は status = 'suspended' にする。
 */
export class SqliteUserRepository implements UserRepository {
  constructor(private readonly sql: StatementCache) {}

  findByActor(actor: Actor): UserRecord | null {
    const row = this.sql.get('SELECT * FROM users WHERE actor = ?').get(actor) as UserRow | undefined
    return row ? userFromRow(row) : null
  }

  list(options: { status?: UserStatus } = {}): UserRecord[] {
    if (options.status) {
      return (this.sql.get('SELECT * FROM users WHERE status = ? ORDER BY created_at, actor').all(options.status) as UserRow[]).map(userFromRow)
    }
    return (this.sql.get('SELECT * FROM users ORDER BY created_at, actor').all() as UserRow[]).map(userFromRow)
  }

  insert(user: UserRecord): void {
    this.sql
      .get(
        `INSERT INTO users (actor, display_name, role, status, created_at, created_by, suspended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(user.actor, user.display_name, user.role, user.status, user.created_at, user.created_by, user.suspended_at)
  }

  ensureOwner(actor: Actor, displayName: string, now: string): UserRecord {
    const existing = this.findByActor(actor)
    if (!existing) {
      const record: UserRecord = {
        actor,
        display_name: displayName.slice(0, 64),
        role: 'owner',
        status: 'active',
        created_at: now,
        created_by: actor,
        suspended_at: null,
      }
      this.insert(record)
      return record
    }
    if (existing.role !== 'owner' || existing.status !== 'active') {
      this.sql.get(`UPDATE users SET role = 'owner', status = 'active', suspended_at = NULL WHERE actor = ?`).run(actor)
      return this.findByActor(actor)!
    }
    return existing
  }

  setStatus(actor: Actor, status: UserStatus, at: string): boolean {
    const suspendedAt = status === 'suspended' ? at : null
    return changes(this.sql.get('UPDATE users SET status = ?, suspended_at = ? WHERE actor = ? AND status <> ?').run(status, suspendedAt, actor, status)) === 1
  }

  setRole(actor: Actor, role: UserRole): boolean {
    return changes(this.sql.get('UPDATE users SET role = ? WHERE actor = ? AND role <> ?').run(role, actor, role)) === 1
  }

  rename(actor: Actor, displayName: string): boolean {
    return changes(this.sql.get('UPDATE users SET display_name = ? WHERE actor = ?').run(displayName, actor)) === 1
  }

  countActiveOwners(): number {
    const row = this.sql.get(`SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND status = 'active'`).get() as { n: number }
    return Number(row.n)
  }

  isOwner(actor: Actor): boolean {
    const row = this.sql.get(`SELECT 1 FROM users WHERE actor = ? AND role = 'owner' AND status = 'active'`).get(actor)
    return row !== undefined
  }
}

function userFromRow(row: UserRow): UserRecord {
  return {
    actor: row.actor as Actor,
    display_name: row.display_name,
    role: row.role as UserRole,
    status: row.status as UserStatus,
    created_at: row.created_at,
    created_by: row.created_by as Actor,
    suspended_at: row.suspended_at,
  }
}
