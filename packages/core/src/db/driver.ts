import { createRequire } from 'node:module'

/**
 * =============================================================================
 * SQLite ドライバの切り替え（vellum backend/src/db/driver.ts から移植）
 * =============================================================================
 * 既定は better-sqlite3。ネイティブ拡張なので速いが、そのぶん
 * 「動いている Node.js の ABI 向けのビルド済みバイナリが配布されているか」に左右される。
 * 配布が無い環境では npm が node-gyp のソースビルドに切り替わり、C++ ビルドツール
 * （Windows なら Visual Studio）が無いと導入そのものが失敗する。
 *
 * そこで better-sqlite3 を optionalDependencies に置き、読み込めなかったときは
 * Node.js 組み込みの node:sqlite へ落ちるようにした（decisions §5）。
 *
 * db/ の各モジュールはここが返す `SqliteDatabase` しか触らない。
 * vellum からの変更点:
 *   - transaction() が値を返せるようにした（採番した id や rev を外へ返すため）
 *   - 書き込みトランザクションは BEGIN IMMEDIATE で始める（下の説明）
 */

export type SqliteDriverName = 'better-sqlite3' | 'node:sqlite'

/** 'auto' は「better-sqlite3 を試して、駄目なら node:sqlite」。 */
export type SqliteDriverPreference = SqliteDriverName | 'auto'

/** `run()` の結果。両ドライバで型が違う（number / bigint）ので広めに取る。 */
export interface SqliteRunResult {
  changes: number | bigint
  lastInsertRowid: number | bigint
}

/**
 * プリペアドステートメント。
 * 引数を `unknown[]` にしているのは、両ドライバの受け付ける型の差を呼び出し側に漏らさないため。
 * 値の妥当性（undefined を渡していないか等）はどちらのドライバも実行時に弾く。
 */
export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface SqliteDatabase {
  /** 実際に使われているドライバ。起動ログと診断用。 */
  readonly driverName: SqliteDriverName
  prepare(sql: string): SqliteStatement
  exec(sql: string): void
  /**
   * 渡した処理をトランザクションで包んで、その場で実行する。
   *
   * BEGIN IMMEDIATE で始めるのは、WAL で読み取りから書き込みへ昇格する途中に
   * 別の書き手とぶつかると busy_timeout を待たずに SQLITE_BUSY で落ちるため。
   * 最初から書き込みロックを取れば、待ちは busy_timeout に任せられる。
   * 入れ子には対応しない（呼び出しの外側で 1 回だけ包む）。
   */
  transaction<T>(work: () => T): T
  close(): void
}

const requireFromHere = createRequire(import.meta.url)

// --- better-sqlite3 -----------------------------------------------------------

/** better-sqlite3 のうち、ここで使う部分だけの形。@types に依存しすぎないようにしている。 */
interface BetterSqlite3Database {
  prepare(sql: string): SqliteStatement
  exec(sql: string): void
  transaction<T>(work: () => T): { immediate(): T }
  close(): void
}
type BetterSqlite3Ctor = new (path: string) => BetterSqlite3Database

function openWithBetterSqlite3(path: string): SqliteDatabase {
  const Ctor = requireFromHere('better-sqlite3') as BetterSqlite3Ctor
  const database = new Ctor(path)

  return {
    driverName: 'better-sqlite3',
    // better-sqlite3 の Statement は SqliteStatement と同じ形なので、包まずそのまま渡す
    prepare: (sql) => database.prepare(sql),
    exec: (sql) => database.exec(sql),
    transaction: (work) => database.transaction(work).immediate(),
    close: () => database.close(),
  }
}

// --- node:sqlite ---------------------------------------------------------------

interface NodeSqliteStatement {
  run(...params: unknown[]): SqliteRunResult
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}
interface NodeSqliteDatabase {
  prepare(sql: string): NodeSqliteStatement
  exec(sql: string): void
  close(): void
}
interface NodeSqliteModule {
  DatabaseSync: new (path: string) => NodeSqliteDatabase
}

/**
 * node:sqlite が返す行はプロトタイプを持たないオブジェクト。
 * better-sqlite3 の素のオブジェクトと挙動が揃わない場面（プロトタイプ経由のメソッド、
 * vitest の toEqual など）があるため、普通のオブジェクトに移し替えて区別をなくす。
 * 移し替えの代金は 20 万行でようやく体感できる程度で、このアプリが一度に読む行数では誤差。
 */
function toPlainRow(row: unknown): unknown {
  if (row === null || typeof row !== 'object') return row
  return { ...(row as Record<string, unknown>) }
}

function openWithNodeSqlite(path: string): SqliteDatabase {
  const { DatabaseSync } = requireFromHere('node:sqlite') as NodeSqliteModule
  const database = new DatabaseSync(path)

  return {
    driverName: 'node:sqlite',
    prepare: (sql) => {
      const statement = database.prepare(sql)
      return {
        run: (...params) => statement.run(...params),
        get: (...params) => toPlainRow(statement.get(...params)),
        all: (...params) => statement.all(...params).map(toPlainRow),
      }
    },
    exec: (sql) => database.exec(sql),
    // node:sqlite には better-sqlite3 の transaction() に当たるものが無いので自分で組む
    transaction: (work) => {
      database.exec('BEGIN IMMEDIATE')
      try {
        const result = work()
        database.exec('COMMIT')
        return result
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
    },
    close: () => database.close(),
  }
}

// --- 選択 ----------------------------------------------------------------------

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 設定に従ってドライバを選び、データベースを開く。
 *
 * 'auto' のときの better-sqlite3 の失敗は「入っていない（optional なので普通に起こる）」と
 * 「入っているが ABI が合わない」のどちらもあり得る。どちらも node:sqlite で続行できるので、
 * 区別せず落として理由だけ知らせる。
 */
export function openDatabase(path: string, preference: SqliteDriverPreference = 'auto'): SqliteDatabase {
  if (preference === 'better-sqlite3') return openWithBetterSqlite3(path)
  if (preference === 'node:sqlite') return openWithNodeSqlite(path)

  try {
    return openWithBetterSqlite3(path)
  } catch (betterError) {
    console.warn(`[db] better-sqlite3 を使えませんでした: ${describe(betterError)}`)
    console.warn('[db] Node.js 組み込みの node:sqlite に切り替えます。')

    try {
      return openWithNodeSqlite(path)
    } catch (nodeError) {
      throw new Error(
        'SQLite のドライバをどちらも読み込めませんでした。\n' +
          `  better-sqlite3: ${describe(betterError)}\n` +
          `  node:sqlite:    ${describe(nodeError)}\n` +
          'node:sqlite は Node.js 22.5 以降で使えます（22.13 より前は --experimental-sqlite が必要）。\n' +
          `いま動いている Node.js は ${process.version} です。`,
      )
    }
  }
}
