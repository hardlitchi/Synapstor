import { openDatabase, type SqliteDatabase, type SqliteDriverPreference } from './driver.js'
import { migrate } from './migrate.js'

/**
 * Synapstor の DB を開き、PRAGMA を設定してマイグレーションを当てる。
 *
 * PRAGMA をマイグレーションではなくここで設定するのは、journal_mode や foreign_keys が
 * 「接続ごと」の設定で、しかもトランザクションの中では変えられないため。
 */
export interface OpenOptions {
  driver?: SqliteDriverPreference
  /** 既定 5000ms。serve と CLI が同時に書いたとき、すぐ失敗せずに待つ時間。 */
  busyTimeoutMs?: number
}

export function openSynapstorDatabase(path: string, options: OpenOptions = {}): SqliteDatabase {
  const db = openDatabase(path, options.driver ?? 'auto')
  // WAL: 書き込み中も読み取りを止めない（Web の閲覧とエージェントの書き込みが重なるため）。
  // :memory: では効かないが害もない
  db.exec('PRAGMA journal_mode = WAL')
  // SQLite は既定で外部キーを検査しない。接続ごとに有効にする必要がある
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`)
  migrate(db)
  return db
}
