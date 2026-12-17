import { parentPort, workerData } from 'node:worker_threads'
import { isSynapstorError, type Principal } from '@synapstor/shared'
import { SynapstorCore } from '../service/core.js'
import { openDatabase } from './driver.js'
import { createSqliteRepositories } from './sqlite-repositories.js'

/**
 * concurrency.test.ts が worker_threads で 1 本ずつ起こす書き手。
 * 自分の接続で同じ DB ファイルを開き、合図（Atomics）を待ってから一斉に 1 回だけ書く。
 * 同じスレッドの中で Promise.all にしても、better-sqlite3 / node:sqlite は同期なので順に流れるだけで
 * 競合が起きない。別スレッド・別接続にして初めて「確認してから書く」の間に他の書き手が入りうる。
 */
interface Job {
  dbPath: string
  op: 'create' | 'claim'
  principal: Principal
  path?: string
  ref?: string
  sessionId?: string
  /** [0] 準備できた数、[1] 0 → 1 で一斉に始める。 */
  signal: SharedArrayBuffer
}

const job = workerData as Job
const db = openDatabase(job.dbPath, 'auto')
// connection.ts と同じ PRAGMA（マイグレーションは親が済ませている）。待ちは本番より長くして、
// 20 本が一度に BEGIN IMMEDIATE を取り合っても SQLITE_BUSY で落ちないようにする
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 30000')
const core = new SynapstorCore({ repos: createSqliteRepositories(db), rateLimit: false })

const signal = new Int32Array(job.signal)
Atomics.add(signal, 0, 1)
Atomics.notify(signal, 0)
Atomics.wait(signal, 1, 0)

let result: { ok: true; id: string } | { ok: false; code: string; message: string; issues?: unknown; lease?: unknown }
try {
  if (job.op === 'create') {
    const outcome = core.createNode(job.principal, { path: job.path!, kind: 'task', tldr: 'lock', body: 'x' })
    result = { ok: true, id: outcome.node.id }
  } else {
    const claimed = core.claimTask(job.principal, { ref: job.ref!, session_id: job.sessionId! })
    result = { ok: true, id: claimed.lease.session_id }
  }
} catch (error) {
  result = isSynapstorError(error)
    ? { ok: false, code: error.code, message: error.message, issues: error.extra.issues, lease: error.extra.lease }
    : { ok: false, code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) }
}
parentPort!.postMessage(result)
db.close()
