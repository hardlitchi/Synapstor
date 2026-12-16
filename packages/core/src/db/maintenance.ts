import { chmodSync, existsSync } from 'node:fs'
import type { SqliteDatabase } from './driver.js'
import { loadMigrations, type Migration } from './migrate.js'

/**
 * 運用のための SQL（死活確認・バックアップ・未適用マイグレーションの確認）。
 * SQL を db/ の外に書かない規約（CLAUDE.md）のため、server の /healthz や CLI の backup も
 * ここを呼ぶ。
 */

/** 接続が生きていて SQL を流せることだけを確かめる。失敗すれば例外がそのまま上がる。 */
export function pingDatabase(db: SqliteDatabase): void {
  db.prepare('SELECT 1').get()
}

/**
 * `VACUUM INTO` で整合した 1 ファイルの複製を作る。
 *
 * ファイルを cp しないのは、WAL モードでは本体（.db）だけを写しても直近の書き込みが
 * -wal に残っていて欠けるうえ、書き込み中に写すと壊れた複製になりうるため。
 * VACUUM INTO は読み取りトランザクションの中で一貫した断面を書き出すので、serve が
 * 動いたままでも取れる。書き出し先が既にあると SQLite が失敗するので、先に断る
 * （古いバックアップを黙って上書きしない）。
 */
export function backupDatabase(db: SqliteDatabase, destPath: string): void {
  if (existsSync(destPath)) throw new Error(`${destPath} は既にあります。別の名前を指定してください`)
  db.prepare('VACUUM INTO ?').run(destPath)
  // トークンのハッシュや下書きが入るので、本体と同じく持ち主だけが読めるようにする
  chmodSync(destPath, 0o600)
}

/**
 * まだ当たっていないマイグレーションの番号。DB を書き換えずに調べる
 * （schema_migrations が無い = まだ何も当たっていない DB）。コンテナの起動時に、
 * 当てる前にバックアップを取るかどうかの判断に使う。
 */
export function pendingMigrations(db: SqliteDatabase, migrations: Migration[] = loadMigrations()): number[] {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()
  const applied = new Set(
    table ? (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((row) => row.version) : [],
  )
  return migrations.filter((m) => !applied.has(m.version)).map((m) => m.version)
}

/** `PRAGMA integrity_check` の結果。問題が無ければ ['ok']。復元の練習で使う。 */
export function integrityCheck(db: SqliteDatabase): string[] {
  return (db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>).map((row) => row.integrity_check)
}
