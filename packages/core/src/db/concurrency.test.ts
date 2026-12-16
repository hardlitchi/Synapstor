import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import { parseActor, type Principal } from '@synapstor/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SynapstorCore } from '../service/core.js'
import { openSqliteRepositories, type SqliteRepositories } from './sqlite-repositories.js'

/**
 * 別々の接続（別スレッド）から同時に書いても、片方だけが通ることを確かめる回帰テスト（decisions §21）。
 *
 * テストは vitest が TypeScript のまま読むが、worker_threads は TypeScript を読めないので、
 * 書き手（concurrency.worker.ts）を esbuild で 1 つの .mjs に束ねてから起こす。
 * 束ねたファイルを packages/core の下に置くのは、外に出した better-sqlite3（ネイティブ拡張）を
 * リポジトリの node_modules から解決させるため。
 */

const PARALLEL = 20
const here = fileURLToPath(new URL('.', import.meta.url))
const packageRoot = fileURLToPath(new URL('../../', import.meta.url))
const src = (name: string) => fileURLToPath(new URL(`../../../${name}/src/index.ts`, import.meta.url))

let bundleDir: string
let workerFile: string
let dataDir: string

beforeAll(async () => {
  mkdirSync(join(packageRoot, '.test-bundle'), { recursive: true })
  bundleDir = mkdtempSync(join(packageRoot, '.test-bundle', 'w-'))
  workerFile = join(bundleDir, 'worker.mjs')
  await build({
    entryPoints: [join(here, 'concurrency.worker.ts')],
    outfile: workerFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['better-sqlite3'],
    alias: { '@synapstor/shared': src('shared'), '@synapstor/markdown-core': src('markdown-core') },
    // 束ねた ESM の中で require（better-sqlite3 の読み込み）を使えるようにする
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    logLevel: 'silent',
  })
  dataDir = mkdtempSync(join(tmpdir(), 'synapstor-concurrency-'))
}, 60_000)

afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true })
  rmSync(dataDir, { recursive: true, force: true })
})

type WorkerResult = { ok: true; id: string } | { ok: false; code: string; message: string; issues?: Array<{ path: string; message: string }>; lease?: unknown }

/** 書き手を n 本起こし、全員の準備ができてから一斉に始めさせ、結果を集める。 */
async function race(jobs: Array<Record<string, unknown>>, dbPath: string): Promise<WorkerResult[]> {
  const signal = new SharedArrayBuffer(8)
  const flags = new Int32Array(signal)
  const workers = jobs.map((job) => new Worker(workerFile, { workerData: { ...job, dbPath, signal } }))
  const results = workers.map(
    (worker) =>
      new Promise<WorkerResult>((resolve, reject) => {
        worker.once('message', (message: WorkerResult) => resolve(message))
        worker.once('error', reject)
      }),
  )
  // 全員が DB を開いて合図を待つところまで来てから始める（先に来た 1 本だけが書いて終わらないように）
  while (Atomics.load(flags, 0) < jobs.length) await new Promise((r) => setTimeout(r, 5))
  Atomics.store(flags, 1, 1)
  Atomics.notify(flags, 1)
  const out = await Promise.all(results)
  await Promise.all(workers.map((worker) => worker.terminate()))
  return out
}

function freshDb(name: string): { path: string; repos: SqliteRepositories; core: SynapstorCore } {
  const path = join(dataDir, `${name}.db`)
  const repos = openSqliteRepositories(path)
  return { path, repos, core: new SynapstorCore({ repos, rateLimit: false }) }
}

const agents: Principal[] = Array.from({ length: PARALLEL }, (_, i) => parseActor(`agent:worker-${i}`))

describe('別々の接続からの同時書き込み', () => {
  it(`同じパスへの create_node を ${PARALLEL} 本同時に送ると、成功は 1 件だけで、残りは既存ノードの id 付きで断られる`, async () => {
    const { path, repos } = freshDb('create')
    const results = await race(
      agents.map((principal) => ({ op: 'create', principal, path: '/projects/x/tasks/lock' })),
      path,
    )
    const ok = results.filter((r) => r.ok)
    expect(ok).toHaveLength(1)
    const winner = (ok[0] as { id: string }).id
    for (const r of results.filter((x) => !x.ok)) {
      expect(r).toMatchObject({ ok: false, code: 'VALIDATION_FAILED' })
      expect((r as { issues: Array<{ message: string }> }).issues[0]!.message).toBe(`already used by ${winner} (r1)`)
    }
    expect(repos.search.search({ pathPrefix: '/projects/x/tasks', limit: 25 }).items.map((hit) => hit.id)).toEqual([winner])
    repos.db.close()
  }, 60_000)

  it(`同じ task への claim_task を ${PARALLEL} 本同時に送ると、成功は 1 件だけで、残りは TASK_CLAIMED`, async () => {
    const { path, repos, core } = freshDb('claim')
    const task = core.createNode(parseActor('human:synaps'), { path: '/projects/x/backlog/a', kind: 'task', tldr: 'x', body: 'x' })
    const sessions = agents.map((principal) => core.reportStatus(principal, { target: 'session', action: 'start', title: 'w' }).session.id)
    const results = await race(
      agents.map((principal, i) => ({ op: 'claim', principal, ref: task.node.id, sessionId: sessions[i] })),
      path,
    )
    const ok = results.filter((r) => r.ok)
    expect(ok).toHaveLength(1)
    const holder = (ok[0] as { id: string }).id
    for (const r of results.filter((x) => !x.ok)) {
      expect(r).toMatchObject({ ok: false, code: 'TASK_CLAIMED', lease: { session_id: holder } })
    }
    const lease = repos.leases.find(task.node.id, new Date().toISOString())
    expect(lease).toMatchObject({ session_id: holder, live: true })
    // 担当の交代の版は 1 つだけ（作成 r1 + 取得 r2）
    expect(repos.revisions.list(task.node.id, { limit: 50 }).items.map((r) => r.rev)).toEqual([2, 1])
    repos.db.close()
  }, 60_000)
})
