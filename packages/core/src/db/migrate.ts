import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { SqliteDatabase } from './driver.js'

/**
 * 番号付きマイグレーションの適用。
 *
 * Kysely の Migrator などを使わず手で書いているのは、ORM を入れない方針（decisions §5）で、
 * 必要なのが「番号順に 1 回ずつ、トランザクションで流して記録する」だけだから。
 * SQL ファイルは packages/core/migrations/NNNN_name.sql。一度適用したファイルは
 * 書き換えず、変更は新しい番号のファイルで足す（適用済みの DB には二度と流れないため）。
 */

/** src/db/ からも dist/db/ からも同じ深さなので、相対 URL 1 つで両方に効く。 */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url))

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/

export interface Migration {
  version: number
  name: string
  sql: string
}

export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const migrations: Migration[] = []
  for (const file of readdirSync(dir)) {
    const match = FILE_PATTERN.exec(file)
    if (!match) continue
    migrations.push({ version: Number(match[1]), name: match[2]!, sql: readFileSync(`${dir}/${file}`, 'utf8') })
  }
  migrations.sort((a, b) => a.version - b.version)
  // 番号の重複は「どちらが先か」が環境で変わりうるので、起動時に止める
  for (let i = 1; i < migrations.length; i++) {
    if (migrations[i]!.version === migrations[i - 1]!.version) {
      throw new Error(`マイグレーション番号 ${migrations[i]!.version} が重複しています`)
    }
  }
  return migrations
}

/** 未適用のものを番号順に流し、流した番号を返す。 */
export function migrate(db: SqliteDatabase, migrations: Migration[] = loadMigrations()): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `)
  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((row) => row.version),
  )

  const done: number[] = []
  for (const migration of migrations) {
    if (applied.has(migration.version)) continue
    const run = () => {
      // 1 ファイル = 1 トランザクション。途中で失敗したら、そのファイルの変更はすべて戻る
      db.transaction(() => {
        db.exec(migration.sql)
        if (wantsForeignKeysOff(migration)) assertForeignKeys(db, migration)
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
          migration.version,
          migration.name,
          new Date().toISOString(),
        )
      })
    }
    if (wantsForeignKeysOff(migration)) withForeignKeysOff(db, run)
    else run()
    done.push(migration.version)
  }
  return done
}

/**
 * 先頭行の指示。表を作り直す（SQLite の 12 手順）マイグレーションが付ける。
 *
 * CHECK 制約を変えるには表を作り直すしかなく、foreign_keys が ON のままだと DROP TABLE が暗黙の
 * DELETE を走らせ、ほかの表からの参照で失敗する。PRAGMA foreign_keys はトランザクションの中では
 * 黙って無視されるので、SQL の中には書けず、ここで外から切り替える。
 */
export const FOREIGN_KEYS_OFF_DIRECTIVE = '-- synapstor:foreign-keys-off'

function wantsForeignKeysOff(migration: Migration): boolean {
  return migration.sql.split('\n', 1)[0]!.trim() === FOREIGN_KEYS_OFF_DIRECTIVE
}

function withForeignKeysOff(db: SqliteDatabase, work: () => void): void {
  const row = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number | bigint } | undefined
  const wasOn = Number(row?.foreign_keys ?? 0) === 1
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    work()
  } finally {
    // 失敗しても戻す。OFF のまま接続を使い続けると、以後の書き込みで参照の検査が黙って抜ける
    db.exec(`PRAGMA foreign_keys = ${wasOn ? 'ON' : 'OFF'}`)
  }
}

/** 検査を切っていた間に壊れた参照が無いか、コミットの前に確かめる。あれば投げてトランザクションごと戻す。 */
function assertForeignKeys(db: SqliteDatabase, migration: Migration): void {
  const problems = db.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string; rowid: unknown; parent: string }>
  if (problems.length > 0) {
    const sample = problems
      .slice(0, 5)
      .map((p) => `${p.table}(rowid ${String(p.rowid)}) → ${p.parent}`)
      .join(', ')
    throw new Error(`マイグレーション ${migration.version}_${migration.name} の後に外部キーの参照が ${problems.length} 件壊れています: ${sample}`)
  }
}
