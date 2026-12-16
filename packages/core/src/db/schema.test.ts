import { describe, expect, it } from 'vitest'
import { openSynapstorDatabase } from './connection.js'
import { openDatabase, type SqliteDatabase, type SqliteDriverName } from './driver.js'
import { loadMigrations, migrate } from './migrate.js'

const NODE = '01JBQ7Z8Y6X5W4V3T2S1R0QPN0'
const REV1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPN1'
const REV2 = '01JBQ7Z8Y6X5W4V3T2S1R0QPN2'
const NOW = '2026-10-29T10:00:00.000Z'

function nodeSqliteAvailable(): boolean {
  try {
    process.getBuiltinModule('node:sqlite')
    return true
  } catch {
    return false
  }
}

/** ノード 1 つと、その最初の版（applied）と提案の版（proposed）を作る。 */
function seed(db: SqliteDatabase): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO nodes (id, path, kind, title, tldr, tags, status, relations, body, rev, head_revision_id,
                          protected, author, created_by, created_at, updated_at)
       VALUES (?, '/architecture/auth', 'spec', '認証', 'OAuth と PKCE の流れ', '["domain:auth"]', 'active', '{}',
               '# 認証フロー\nPKCE を必須にする', 1, ?, 0, 'human:synaps', 'human:synaps', ?, ?)`,
    ).run(NODE, REV1, NOW, NOW)
    const insertRevision = db.prepare(
      `INSERT INTO revisions (id, node_id, rev, parent_revision_id, state, path, kind, title, tldr, tags, status,
                              relations, protected, body, author, source, message, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, '/architecture/auth', 'spec', '認証', 'OAuth と PKCE の流れ', '["domain:auth"]', 'active',
               '{}', 0, ?, ?, ?, ?, NULL, ?)`,
    )
    insertRevision.run(REV1, NODE, 1, null, 'applied', '# 認証フロー\nPKCE を必須にする', 'human:synaps', 'web', null, NOW)
    insertRevision.run(REV2, NODE, 2, REV1, 'proposed', '# 認証フロー\nPKCE と state を必須にする', 'agent:claude-code', 'mcp', '追記', NOW)
  })
}

const drivers: SqliteDriverName[] = ['better-sqlite3', ...(nodeSqliteAvailable() ? (['node:sqlite'] as const) : [])]

describe.each(drivers)('スキーマ（%s）', (driver) => {
  const open = () => {
    const db = openSynapstorDatabase(':memory:', { driver })
    seed(db)
    return db
  }

  it('マイグレーションは 1 回だけ当たる', () => {
    const db = open()
    expect(db.driverName).toBe(driver)
    expect(migrate(db)).toEqual([])
    const rows = db.prepare('SELECT version, name FROM schema_migrations').all()
    expect(rows).toEqual(loadMigrations().map((m) => ({ version: m.version, name: m.name })))
  })

  it('revisions の本文は UPDATE できない', () => {
    const db = open()
    expect(() => db.prepare(`UPDATE revisions SET body = '書き換え' WHERE id = ?`).run(REV1)).toThrow(/追記のみ/)
    expect(() => db.prepare(`UPDATE revisions SET body = '書き換え' WHERE id = ?`).run(REV2)).toThrow(/追記のみ/)
  })

  it('state と一緒に他の列を変える UPDATE も止める', () => {
    const db = open()
    expect(() => db.prepare(`UPDATE revisions SET state = 'applied', author = 'human:x' WHERE id = ?`).run(REV2)).toThrow(
      /追記のみ/,
    )
  })

  it('提案の state 遷移だけは通り、決着後は動かせない', () => {
    const db = open()
    db.prepare(`UPDATE revisions SET state = 'rejected' WHERE id = ?`).run(REV2)
    expect(db.prepare('SELECT state FROM revisions WHERE id = ?').get(REV2)).toEqual({ state: 'rejected' })
    expect(() => db.prepare(`UPDATE revisions SET state = 'applied' WHERE id = ?`).run(REV2)).toThrow(/追記のみ/)
    expect(() => db.prepare(`UPDATE revisions SET state = 'proposed' WHERE id = ?`).run(REV1)).toThrow(/追記のみ/)
  })

  it('revisions と nodes は DELETE できない', () => {
    const db = open()
    expect(() => db.prepare('DELETE FROM revisions WHERE id = ?').run(REV1)).toThrow(/削除できません/)
    expect(() => db.prepare('DELETE FROM nodes WHERE id = ?').run(NODE)).toThrow(/物理削除/)
  })

  it('FTS5 trigram で日本語を引け、head の更新に追従する', () => {
    const db = open()
    const hit = (q: string) => db.prepare('SELECT rowid FROM nodes_fts WHERE nodes_fts MATCH ?').all(q).length
    expect(hit('"PKCE"')).toBe(1)
    expect(hit('"認証フロー"')).toBe(1)
    db.prepare(`UPDATE nodes SET body = '# 認可\nトークンの更新', tldr = 'トークン更新の流れ' WHERE id = ?`).run(NODE)
    expect(hit('"認証フロー"')).toBe(0)
    expect(hit('"トークンの更新"')).toBe(1)
  })

  it('生きているノードのパスは一意、archived なら同じパスを再利用できる', () => {
    const db = open()
    const insert = (id: string, status: string) =>
      db.transaction(() => {
        db.prepare(
          `INSERT INTO nodes (id, path, kind, tldr, status, body, rev, head_revision_id, author, created_by, created_at, updated_at)
           VALUES (?, '/architecture/auth', 'spec', 'x', ?, '', 1, ?, 'human:synaps', 'human:synaps', ?, ?)`,
        ).run(id, status, REV1, NOW, NOW)
      })
    expect(() => insert('01JBQ7Z8Y6X5W4V3T2S1R0QPN3', 'active')).toThrow(/UNIQUE/)
    expect(() => insert('01JBQ7Z8Y6X5W4V3T2S1R0QPN4', 'archived')).not.toThrow()
  })

  it('head_revision_id の外部キーはコミット時に検査される', () => {
    const db = open()
    expect(() =>
      db.transaction(() => {
        db.prepare(
          `INSERT INTO nodes (id, path, kind, tldr, status, body, rev, head_revision_id, author, created_by, created_at, updated_at)
           VALUES ('01JBQ7Z8Y6X5W4V3T2S1R0QPN5', '/x', 'memory', 'x', 'active', '', 1, '01JBQ7Z8Y6X5W4V3T2S1R0QPN9',
                   'agent:a', 'agent:a', ?, ?)`,
        ).run(NOW, NOW)
      }),
    ).toThrow(/FOREIGN KEY/)
  })

  it('agent のトークンを human の役割では登録できない', () => {
    const db = open()
    const insert = db.prepare(
      `INSERT INTO api_tokens (id, token_sha256, actor, role, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
    expect(() => insert.run('01JBQ7Z8Y6X5W4V3T2S1R0QPN6', 'a'.repeat(64), 'agent:gemini-cli', 'human', NOW)).toThrow(/CHECK/)
    expect(() => insert.run('01JBQ7Z8Y6X5W4V3T2S1R0QPN7', 'b'.repeat(64), 'agent:gemini-cli', 'agent', NOW)).not.toThrow()
  })

  it('0013 は剥がしていない添付の metadata_kept を 1 に付け直し、書き換え止めのトリガを戻す', () => {
    const db = openDatabase(':memory:', driver)
    const all = loadMigrations()
    migrate(db, all.filter((m) => m.version <= 12))
    const insert = db.prepare(
      `INSERT INTO files (id, sha256, size, mime, kind, name, metadata_kept, created_by, created_at)
       VALUES (?, ?, 1, ?, ?, 'f', ?, 'human:synaps', ?)`,
    )
    const rows: Array<[string, string, number]> = [
      ['image/jpeg', 'image', 0],
      ['image/png', 'image', 0],
      ['image/webp', 'image', 0],
      ['image/gif', 'image', 0],
      ['audio/mpeg', 'audio', 0],
      ['application/pdf', 'pdf', 1],
      ['application/octet-stream', 'download', 0],
      ['video/mp4', 'video', 1],
    ]
    rows.forEach(([mime, kind, kept], i) => insert.run(`F${i}`, String(i).padStart(64, '0'), mime, kind, kept, NOW))
    expect(migrate(db, all)).toContain(13)
    const kept = db.prepare('SELECT mime, metadata_kept FROM files ORDER BY id').all() as Array<{ mime: string; metadata_kept: number }>
    expect(kept.filter((r) => r.metadata_kept === 0).map((r) => r.mime)).toEqual(['image/jpeg', 'image/png', 'image/webp'])
    expect(() => db.prepare(`UPDATE files SET metadata_kept = 0 WHERE id = 'F3'`).run()).toThrow(/書き換えられません/)
  })
})
