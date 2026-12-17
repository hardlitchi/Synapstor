import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openSynapstorDatabase } from './connection.js'
import { openDatabase, type SqliteDatabase, type SqliteDriverName } from './driver.js'
import { loadMigrations, migrate, MIGRATIONS_DIR } from './migrate.js'

/**
 * 0019_auto_merge（decisions §33）: revisions と reviews を 12 手順で作り直す移行と、張り直したトリガ。
 * 作り直しで行・参照・索引・トリガを 1 つでも落とすと、追記専用の約束（§6）が黙って崩れるので、ここで固定する。
 */

const NOW = '2026-11-19T10:00:00.000Z'
const NODE = '01JBQ7Z8Y6X5W4V3T2S1R0QN00'
const R = (n: number) => `01JBQ7Z8Y6X5W4V3T2S1R0QR0${n}`

function nodeSqliteAvailable(): boolean {
  try {
    process.getBuiltinModule('node:sqlite')
    return true
  } catch {
    return false
  }
}
const drivers: SqliteDriverName[] = ['better-sqlite3', ...(nodeSqliteAvailable() ? (['node:sqlite'] as const) : [])]

/** 0018 時点の DB に、各 state の版・reviews・change_log・import_origins・head を持つデータを作る。 */
function seed018(db: SqliteDatabase): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO nodes (id, path, kind, title, tldr, tags, status, relations, body, rev, head_revision_id, protected, author,
                          created_by, created_at, updated_at, repos, sponsor)
       VALUES (?, '/projects/x', 'project', 'X', 'x', '[]', 'active', '{}', 'v5', 5, ?, 0, 'human:synaps', 'human:synaps', ?, ?,
               '["github.com/a/b"]', 'human:synaps')`,
    ).run(NODE, R(5), NOW, NOW)
    const insert = db.prepare(
      `INSERT INTO revisions (id, node_id, rev, parent_revision_id, state, path, kind, title, tldr, tags, status, relations, protected,
                              body, author, source, message, idempotency_key, created_at, repos, sponsor)
       VALUES (?, ?, ?, ?, ?, '/projects/x', 'project', 'X', 'x', '[]', 'active', '{}', 0, ?, ?, ?, ?, ?, ?, '["github.com/a/b"]', ?)`,
    )
    insert.run(R(1), NODE, 1, null, 'applied', 'v1', 'human:synaps', 'web', null, null, NOW, 'human:synaps')
    insert.run(R(2), NODE, 2, R(1), 'rejected', 'v2', 'agent:a', 'mcp', 'r2', 'key-2', NOW, null)
    insert.run(R(3), NODE, 3, R(1), 'conflicted', 'v3', 'agent:a', 'mcp', 'r3', null, NOW, null)
    insert.run(R(4), NODE, 4, R(1), 'applied', 'v4', 'agent:a', 'mcp', 'r4', null, NOW, 'human:synaps')
    insert.run(R(5), NODE, 5, R(4), 'applied', 'v5', 'human:synaps', 'web', null, null, NOW, 'human:synaps')
    insert.run(R(6), NODE, 6, R(5), 'proposed', 'v6', 'agent:a', 'mcp', 'r6', null, NOW, null)
    const review = db.prepare(`INSERT INTO reviews (id, revision_id, decision, outcome, reviewer, comment, created_at) VALUES (?, ?, ?, ?, 'human:synaps', ?, ?)`)
    review.run('RV1', R(2), 'reject', 'rejected', '不要', NOW)
    review.run('RV2', R(3), 'approve', 'conflicted', null, NOW)
    review.run('RV3', R(4), 'approve', 'applied', null, NOW)
    const log = db.prepare(`INSERT INTO change_log (at, kind, node_id, revision_id, path, actor, payload) VALUES (?, ?, ?, ?, '/projects/x', 'human:synaps', ?)`)
    log.run(NOW, 'created', NODE, R(1), null)
    log.run(NOW, 'approved', NODE, R(4), '{"decision":"approve"}')
    log.run(NOW, 'proposed', NODE, R(6), '{"rev":6}')
    db.prepare(
      `INSERT INTO import_origins (id, node_id, revision_id, origin_id, origin_rev, origin_path, source_name, exported_by, upload_sha256, imported_by, imported_at)
       VALUES ('IO1', ?, ?, NULL, 1, '/x', 'a.md', NULL, ?, 'human:synaps', ?)`,
    ).run(NODE, R(1), 'a'.repeat(64), NOW)
  })
}

function schemaNames(db: SqliteDatabase, type: 'index' | 'trigger', table: string): string[] {
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ? AND sql IS NOT NULL ORDER BY name`).all(type, table) as Array<{ name: string }>).map(
    (row) => row.name,
  )
}

function triggerColumns(sql: string): string[] {
  return [...sql.matchAll(/NEW\.(\w+) IS OLD\.\1/g)].map((m) => m[1]!).sort()
}

describe.each(drivers)('0019_auto_merge（%s）', (driver) => {
  it('0018 までのデータを持ったまま当たり、行・id・参照・索引・トリガが揃い、foreign_keys は ON に戻る', () => {
    const db = openDatabase(':memory:', driver)
    db.exec('PRAGMA foreign_keys = ON')
    const all = loadMigrations()
    migrate(db, all.filter((m) => m.version <= 18))
    seed018(db)
    const before = {
      revisions: db.prepare('SELECT * FROM revisions ORDER BY id').all(),
      reviews: db.prepare('SELECT id, revision_id, decision, outcome, reviewer, comment, created_at FROM reviews ORDER BY id').all(),
      changeLog: db.prepare('SELECT * FROM change_log ORDER BY seq').all(),
      origins: db.prepare('SELECT * FROM import_origins').all(),
      node: db.prepare('SELECT * FROM nodes').all(),
    }
    const indexesBefore = { revisions: schemaNames(db, 'index', 'revisions'), reviews: schemaNames(db, 'index', 'reviews') }

    expect(migrate(db, all)).toEqual(all.filter((m) => m.version >= 19).map((m) => m.version))

    expect(db.prepare('SELECT * FROM revisions ORDER BY id').all()).toEqual(before.revisions)
    expect(db.prepare('SELECT id, revision_id, decision, outcome, reviewer, comment, created_at FROM reviews ORDER BY id').all()).toEqual(before.reviews)
    expect(db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE result_revision_id IS NOT NULL').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT * FROM change_log ORDER BY seq').all()).toEqual(before.changeLog)
    expect(db.prepare('SELECT * FROM import_origins').all()).toEqual(before.origins)
    expect(db.prepare('SELECT * FROM nodes').all()).toEqual(before.node)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })

    expect(schemaNames(db, 'index', 'revisions')).toEqual(indexesBefore.revisions)
    expect(schemaNames(db, 'index', 'reviews')).toEqual([...indexesBefore.reviews, 'reviews_result'].sort())
    expect(schemaNames(db, 'trigger', 'revisions')).toEqual(['revisions_append_only', 'revisions_no_delete'])
    expect(schemaNames(db, 'trigger', 'reviews')).toEqual(['reviews_no_delete', 'reviews_no_update'])
    // 作り直した表を指す参照は、名前を替えたあとも revisions / reviews を指している
    const fkTargets = (table: string) => (db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string }>).map((row) => row.table)
    expect(fkTargets('nodes')).toContain('revisions')
    expect(fkTargets('change_log')).toContain('revisions')
    expect(fkTargets('import_origins')).toContain('revisions')
    expect(fkTargets('reviews')).toEqual(['revisions', 'revisions'])
    // 外部キーは効いている（ON に戻った接続で、存在しない版を指す行は入らない）
    expect(() =>
      db.prepare(`INSERT INTO reviews (id, revision_id, decision, outcome, reviewer, created_at) VALUES ('X', 'nope', 'reject', 'rejected', 'human:a', ?)`).run(NOW),
    ).toThrow(/FOREIGN KEY/)
  })

  it('壊れた参照が残っていたら移行ごと戻し、foreign_keys も元に戻す', () => {
    const db = openDatabase(':memory:', driver)
    db.exec('PRAGMA foreign_keys = ON')
    const all = loadMigrations()
    migrate(db, all.filter((m) => m.version <= 18))
    seed018(db)
    // 検査を切っていた間に紛れ込んだ壊れた参照を模す
    db.exec('PRAGMA foreign_keys = OFF')
    db.prepare(`INSERT INTO reviews (id, revision_id, decision, outcome, reviewer, created_at) VALUES ('BAD', 'missing', 'reject', 'rejected', 'human:a', ?)`).run(NOW)
    db.exec('PRAGMA foreign_keys = ON')
    expect(() => migrate(db, all)).toThrow(/外部キー/)
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({ v: 18 })
    // 戻っているので CHECK は 4 値のまま
    expect(() => db.prepare(`UPDATE revisions SET state = 'merged' WHERE id = ?`).run(R(6))).toThrow()
  })

  describe('張り直したトリガ', () => {
    const open = () => {
      const db = openSynapstorDatabase(':memory:', { driver })
      seed018(db)
      return db
    }

    it('提案は merged に遷移でき、merged の版は書き換え・遷移・削除できない', () => {
      const db = open()
      db.prepare(`UPDATE revisions SET state = 'merged' WHERE id = ?`).run(R(6))
      expect(db.prepare('SELECT state FROM revisions WHERE id = ?').get(R(6))).toEqual({ state: 'merged' })
      expect(() => db.prepare(`UPDATE revisions SET body = 'x' WHERE id = ?`).run(R(6))).toThrow(/追記のみ/)
      expect(() => db.prepare(`UPDATE revisions SET state = 'applied' WHERE id = ?`).run(R(6))).toThrow(/追記のみ/)
      expect(() => db.prepare(`UPDATE revisions SET state = 'proposed' WHERE id = ?`).run(R(6))).toThrow(/追記のみ/)
      expect(() => db.prepare('DELETE FROM revisions WHERE id = ?').run(R(6))).toThrow(/削除できません/)
      // applied の版を merged にもできない
      expect(() => db.prepare(`UPDATE revisions SET state = 'merged' WHERE id = ?`).run(R(5))).toThrow(/追記のみ/)
    })

    it('reviews は UPDATE も DELETE もできず、結果の版は merged だけが持てる', () => {
      const db = open()
      expect(() => db.prepare(`UPDATE reviews SET comment = 'x' WHERE id = 'RV1'`).run()).toThrow(/追記のみ/)
      expect(() => db.prepare(`DELETE FROM reviews WHERE id = 'RV1'`).run()).toThrow(/削除できません/)
      const insert = db.prepare(
        `INSERT INTO reviews (id, revision_id, decision, outcome, reviewer, created_at, result_revision_id) VALUES (?, ?, 'approve', ?, 'human:synaps', ?, ?)`,
      )
      // 結果の版を持てるのは merged だけ。merged でも版を積まなかったとき（中身が head と同じ）は NULL
      expect(() => insert.run('RV9', R(6), 'applied', NOW, R(5))).toThrow(/CHECK/)
      expect(() => insert.run('RV8', R(6), 'merged', NOW, null)).not.toThrow()
      expect(() => insert.run('RV9', R(6), 'merged', NOW, R(5))).not.toThrow()
    })

    it('追記専用トリガの全列比較は 0017 から 1 列も減っておらず、state 以外の全列を覆う', () => {
      const db = open()
      const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'revisions_append_only'`).get() as { sql: string }
      const from0017 = readFileSync(join(MIGRATIONS_DIR, '0017_multi_user.sql'), 'utf8')
      const block0017 = from0017.slice(from0017.indexOf('CREATE TRIGGER revisions_append_only'))
      expect(triggerColumns(row.sql)).toEqual(triggerColumns(block0017))
      const columns = (db.prepare('PRAGMA table_info(revisions)').all() as Array<{ name: string }>).map((c) => c.name).filter((name) => name !== 'state')
      expect(triggerColumns(row.sql)).toEqual(columns.sort())
      expect(row.sql).toContain(`NEW.state IN ('applied', 'rejected', 'conflicted', 'merged')`)
    })
  })
})
