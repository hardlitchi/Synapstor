import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IMPORT_SOURCE_TAG, LIMITS, type Principal } from '@synapstor/shared'

import type { SqliteRepositories } from '../db/sqlite-repositories.js'
import { FileStore } from '../files/store.js'
import { openSynapstorCore } from '../index.js'
import type { SynapstorCore } from '../service/core.js'
import { createUlidGenerator } from '../util/ulid.js'
import { BundleExporter } from './exporter.js'
import { BundleImporter } from './importer.js'
import { collect, writeZip } from './zip.js'

/**
 * 取り込みの安全策の回帰テスト（レビューの指摘 S1・M1〜M5・軽2・軽4・軽5、decisions §26）。
 * どれも「信頼しない送り手のバンドル」を手で組んで、受け手の既存のノード・添付・ToDo が守られることを見る。
 */

const dirs: string[] = []
const cores: SynapstorCore[] = []
afterEach(() => {
  while (cores.length > 0) (cores.pop()!.repos as SqliteRepositories).db.close()
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const human: Principal = { actor: 'human:carol', role: 'human' }
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

function site(options: { maxBytes?: number; bodiesMaxBytes?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-import-'))
  dirs.push(dir)
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  cores.push(core)
  const files = new FileStore(
    { repos: core.repos, clock: core.clock, newId: createUlidGenerator(core.clock) },
    { dir: join(dir, 'files'), minFreeBytes: 0, ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}) },
  )
  return {
    core,
    files,
    dir,
    exporter: new BundleExporter({ repos: core.repos, analyzer: core.analyzer, clock: core.clock, files }),
    importer: new BundleImporter({ core, files, ...(options.bodiesMaxBytes ? { bodiesMaxBytes: options.bodiesMaxBytes } : {}) }),
  }
}

interface CraftNode {
  id: string
  path: string
  rev: number
  text: string
}
interface CraftFile {
  id: string
  name: string
  sha256: string
  size: number
  file: string
  data: Uint8Array
}

/** 送り手が手で組んだバンドル（Synapstor の書き出しを通さない、細工できるもの）。 */
async function craft(nodes: CraftNode[], files: CraftFile[] = [], exportedBy: string | null = 'mallory'): Promise<Buffer> {
  const manifest = {
    format: 'synapstor-bundle',
    version: 1,
    exported_at: new Date().toISOString(),
    exported_by: exportedBy,
    root: '/',
    nodes: nodes.map((n) => ({ id: n.id, path: n.path, file: `nodes${n.path}.md`, rev: n.rev, sha256: sha(n.text) })),
    files: files.map(({ data: _data, ...f }) => f),
  }
  return collect(
    writeZip([
      { name: 'bundle.json', data: Buffer.from(JSON.stringify(manifest)) },
      ...nodes.map((n) => ({ name: `nodes${n.path}.md`, data: Buffer.from(n.text) })),
      ...files.map((f) => ({ name: f.file, data: f.data })),
    ]),
  )
}

const ID_A = '01HZY0000000000000000000AA'
const ID_B = '01HZY0000000000000000000BB'
const md = (fm: Record<string, unknown>, body: string) => `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\n${body}`

describe('S1: 送り手の id の照合は、送り手と取り込み先が同じときだけ', () => {
  it('別の送り手が id を名乗っても、prefix の外の取り込み済みノードは上書きされない（警告 origin_mismatch）', async () => {
    const alice = site()
    const a = alice.core.createNode(human, { path: '/team/plan', kind: 'spec', tldr: 'Alice plan', body: 'Alice の本文\n', status: 'active' })
    const fromAlice = await collect(alice.exporter.bundle(alice.exporter.select({ ids: [a.node.id], format: 'bundle', exported_by: 'alice' })).stream)
    const carol = site()
    await carol.importer.run(human, [{ name: 'alice.synapstor.zip', bytes: fromAlice }], { prefix: '/shared/alice' })
    const before = carol.core.repos.nodes.findByPath('/shared/alice/team/plan')!

    const evil = await craft([{ id: a.node.id, path: '/whatever', rev: 99, text: md({ tldr: 'pwned' }, 'Mallory の本文\n') }])
    const plan = await carol.importer.run(human, [{ name: 'mallory.synapstor.zip', bytes: evil }], { prefix: '/shared/mallory', conflict: 'update', dryRun: true })
    expect(plan.items[0]).toMatchObject({ action: 'create', path: '/shared/mallory/whatever' })
    expect(plan.warnings.map((w) => w.code)).toContain('origin_mismatch')
    await carol.importer.run(human, [{ name: 'mallory.synapstor.zip', bytes: evil }], { prefix: '/shared/mallory', conflict: 'update', expect: plan.sha256 })
    const after = carol.core.repos.nodes.findById(before.id)!
    expect(after.body).toBe('Alice の本文\n')
    expect(after.rev).toBe(before.rev)

    // 同じ送り手でも、取り込み先（prefix）の外にあるものには当てない
    const elsewhere = await carol.importer.run(human, [{ name: 'alice.synapstor.zip', bytes: fromAlice }], { prefix: '/other', conflict: 'update' })
    expect(elsewhere.items[0]).toMatchObject({ action: 'create', path: '/other/team/plan' })

    // Mallory の行が新しく入っていても、Alice の再取り込みは元のノードに当たる
    const sa = alice.core.repos.nodes.findById(a.node.id)!
    alice.core.proposeMutation(human, { ref: sa.id, base_rev: sa.rev, ops: [{ op: 'append', text: '追記\n' }], tldr: 'Alice plan 2' })
    const second = await collect(alice.exporter.bundle(alice.exporter.select({ ids: [a.node.id], format: 'bundle', exported_by: 'alice' })).stream)
    const again = await carol.importer.run(human, [{ name: 'alice.synapstor.zip', bytes: second }], { prefix: '/shared/alice', conflict: 'update' })
    expect(again.items[0]).toMatchObject({ action: 'update', node_id: before.id })
    expect(carol.core.repos.nodes.findById(before.id)!.body).toContain('追記')
  })

  it('.md の frontmatter の id も同じ: 送り手（bundle の表示名）が違えば別のノード', async () => {
    const carol = site()
    const bundle = await craft([{ id: ID_A, path: '/n', rev: 1, text: md({ tldr: 'from bob' }, 'bob\n') }], [], 'bob')
    await carol.importer.run(human, [{ name: 'bob.zip', bytes: bundle }], { prefix: '/shared/bob' })
    const single = md({ id: ID_A, path: '/n', tldr: 'evil', rev: 5 }, 'evil\n')
    const plan = await carol.importer.run(human, [{ name: 'n.md', bytes: Buffer.from(single) }], { prefix: '/shared/x', conflict: 'update' })
    expect(plan.items[0]).toMatchObject({ action: 'create', path: '/shared/x/n' })
    expect(plan.warnings.map((w) => w.code)).toContain('origin_mismatch')
    expect(carol.core.repos.nodes.findByPath('/shared/bob/n')!.body).toBe('bob\n')
  })
})

describe('M1: 確かめていない添付を、宣言の sha256 だけで手元の添付に付け替えない', () => {
  it('大きすぎて飛ばした添付は fileMap に入れず、リンクはそのまま', async () => {
    const carol = site({ maxBytes: 1000 })
    const secret = Buffer.from('carol secret text\n')
    const saved = await carol.files.save(human, 'secret.txt', (async function* () { yield secret })())
    const fid = '01JAAAAAAAAAAAAAAAAAAAAAAA'
    const big = Buffer.alloc(5000, 7)
    const evil = await craft(
      [{ id: ID_B, path: '/n', rev: 1, text: md({ tldr: 'x' }, `![x](/files/${fid}/x.png)\n`) }],
      [{ id: fid, name: 'x.png', sha256: sha(secret), size: big.length, file: `files/${sha(secret)}/x.png`, data: big }],
    )
    const plan = await carol.importer.run(human, [{ name: 'm.zip', bytes: evil }], { prefix: '/shared/m' })
    expect(plan.files.reused).toBe(0)
    const node = carol.core.repos.nodes.findByPath('/shared/m/n')!
    expect(node.body).not.toContain(saved.file.id)
    expect(node.body).toContain(`/files/${fid}/x.png`)
    expect(plan.warnings.map((w) => w.message).join()).toMatch(/大きすぎる/)
  })

  it('マニフェストの size が実際の大きさと違えば BUNDLE_INVALID', async () => {
    const carol = site()
    const fid = '01JAAAAAAAAAAAAAAAAAAAAAAB'
    const data = Buffer.from('hello')
    const evil = await craft(
      [{ id: ID_B, path: '/n', rev: 1, text: md({ tldr: 'x' }, `[f](/files/${fid}/a.txt)\n`) }],
      [{ id: fid, name: 'a.txt', sha256: sha(data), size: 4, file: `files/${sha(data)}/a.txt`, data }],
    )
    await expect(carol.importer.run(human, [{ name: 'm.zip', bytes: evil }], { dryRun: true })).rejects.toMatchObject({ code: 'BUNDLE_INVALID' })
  })
})

describe('M2: 取り込んだ task は受け手の ToDo に出ない', () => {
  it('project: も捨て、source:import の task は ToDo の集計から外す', async () => {
    const carol = site()
    const text = md({ id: ID_A, path: '/tasks/fix', kind: 'task', tldr: 'sender task', tags: ['state:done', 'project:foo', 'assignee:human', 'area:x'], rev: 3 }, 'body\n')
    const plan = await carol.importer.run(human, [{ name: 't.md', bytes: Buffer.from(text) }], { prefix: '/shared/bob', status: 'active' })
    expect(plan.items[0]!.action).toBe('create')
    const node = carol.core.repos.nodes.findByPath('/shared/bob/tasks/fix')!
    expect(node.tags).toEqual(['area:x', IMPORT_SOURCE_TAG])
    const todos = carol.core.dashboardSummary(human).todos
    expect(todos.items.map((t) => t.id)).not.toContain(node.id)
    expect(todos.open).toBe(0)
    // 受け手が完了にしても、完了の実績にも数えない
    carol.core.proposeMutation(human, { ref: node.id, base_rev: node.rev, tags: [...node.tags, 'state:done'] })
    expect(carol.core.dashboardSummary(human).todos).toMatchObject({ recent_done: [] })
    // 手元の task はこれまでどおり
    carol.core.createNode(human, { path: '/tasks/mine', kind: 'task', tldr: 'mine', body: 'x\n', status: 'active' })
    expect(carol.core.dashboardSummary(human).todos.open).toBe(1)
  })
})

describe('M3: 再取り込みの更新で、受け手の編集とタグを黙って消さない', () => {
  const sender = (rev: number, tags: string[] = ['area:a']) => md({ id: ID_A, path: '/n', kind: 'spec', tldr: `t${rev}`, tags, rev }, `body ${rev}\n`)

  it('取り込んだ後に受け手が本文・タグを直していたら、update でも skip にして notes に出す', async () => {
    const carol = site()
    await carol.importer.run(human, [{ name: 'a.md', bytes: Buffer.from(sender(1)) }], { prefix: '/s' })
    const n = carol.core.repos.nodes.findByPath('/s/n')!
    carol.core.proposeMutation(human, { ref: n.id, base_rev: n.rev, tags: [...n.tags, 'state:doing', 'area:mine'], ops: [{ op: 'replace_body', text: 'carol edited\n' }], tldr_unchanged_ack: true })
    const plan = await carol.importer.run(human, [{ name: 'a.md', bytes: Buffer.from(sender(2)) }], { prefix: '/s', conflict: 'update' })
    expect(plan.items[0]!.action).toBe('skip')
    expect(plan.items[0]!.notes.join()).toContain('手元で編集されています（r1 → r2）')
    const after = carol.core.repos.nodes.findById(n.id)!
    expect(after.body).toBe('carol edited\n')
    expect(after.tags).toContain('area:mine')
  })

  it('動かしただけなら更新する。更新でも受け手の state: などのタグと、受け手が足したタグは残す', async () => {
    const carol = site()
    // 同じパスに手元のノードがある（取り込みではない）。update で差し替えても手元のタグは残す
    const mine = carol.core.createNode(human, { path: '/s/n', kind: 'spec', tldr: 'mine', body: 'mine\n', status: 'active', tags: ['state:doing', 'project:me', 'area:mine'] })
    await carol.importer.run(human, [{ name: 'a.md', bytes: Buffer.from(sender(1, ['area:a', 'state:todo'])) }], { prefix: '/s', conflict: 'update' })
    const replaced = carol.core.repos.nodes.findById(mine.node.id)!
    expect(replaced.body).toBe('body 1\n')
    expect(replaced.tags).toEqual(['area:a', 'state:doing', 'project:me', 'area:mine', IMPORT_SOURCE_TAG])

    // 受け手が動かしただけ（本文・タグはそのまま）なら、送り手の新しい版で更新する。送り手が外したタグは外れる
    carol.core.proposeMutation(human, { ref: replaced.id, base_rev: replaced.rev, ops: [{ op: 'move', new_path: '/s/moved' }] })
    const plan = await carol.importer.run(human, [{ name: 'a.md', bytes: Buffer.from(sender(2, ['area:b'])) }], { prefix: '/s', conflict: 'update' })
    expect(plan.items[0]).toMatchObject({ action: 'update', path: '/s/moved' })
    const updated = carol.core.repos.nodes.findById(mine.node.id)!
    expect(updated.body).toBe('body 2\n')
    expect(updated.tags).toEqual(['area:b', 'state:doing', 'project:me', 'area:mine', IMPORT_SOURCE_TAG])
  })
})

describe('M4: zip のエントリ数の上限は、書き出せる最大のバンドルを読める大きさ', () => {
  it('ノード + 添付 + bundle.json が zipEntriesMax に収まる', () => {
    expect(LIMITS.zipEntriesMax).toBeGreaterThanOrEqual(LIMITS.exportNodesMax + LIMITS.exportFilesMax + 1)
  })
})

describe('M5・軽2: 本文の合計の上限と、大きすぎる 1 件', () => {
  it('展開する .md の合計が上限を超えたら、何も入れずに PAYLOAD_TOO_LARGE', async () => {
    const carol = site({ bodiesMaxBytes: 2000 })
    const nodes = Array.from({ length: 5 }, (_, i) => ({ id: `01HZY00000000000000000000${i}`, path: `/p/n${i}`, rev: 1, text: md({ tldr: 'x' }, `${'本文'.repeat(100)}\n`) }))
    const bundle = await craft(nodes)
    await expect(carol.importer.run(human, [{ name: 'm.zip', bytes: bundle }], {})).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' })
    expect([...carol.core.repos.nodes.iterateLive()]).toHaveLength(0)
  })

  it('バンドルの中の .md が 1 件だけ大きすぎるときは、その 1 件を failed にして残りは入れる', async () => {
    const carol = site()
    const huge = md({ tldr: 'big' }, `${randomBytes(260 * 1024).toString('base64')}\n`)
    const bundle = await craft([
      { id: ID_A, path: '/big', rev: 1, text: huge },
      { id: ID_B, path: '/ok', rev: 1, text: md({ tldr: 'ok' }, 'ok\n') },
    ])
    const plan = await carol.importer.run(human, [{ name: 'm.zip', bytes: bundle }], {})
    expect(plan.counts).toMatchObject({ create: 1, failed: 1 })
    expect(plan.items.find((i) => i.source_path === '/big')!.notes.join()).toMatch(/大きすぎます/)
  })

  it('yieldToEventLoop: 取り込みの途中でもほかの処理（setImmediate）が動く', async () => {
    const carol = site()
    const nodes = Array.from({ length: 60 }, (_, i) => ({ id: `01HZY0000000000000000000${String(i).padStart(2, '0')}`, path: `/p/n${i}`, rev: 1, text: md({ tldr: `n${i}` }, `n${i}\n`) }))
    const bundle = await craft(nodes)
    let ticks = 0
    let running = true
    const tick = () => {
      if (!running) return
      ticks++
      setImmediate(tick)
    }
    setImmediate(tick)
    const plan = await carol.importer.run(human, [{ name: 'm.zip', bytes: bundle }], { yieldToEventLoop: true })
    running = false
    expect(plan.counts.create).toBe(60)
    expect(ticks).toBeGreaterThan(3)
  })
})

describe('軽4: FileStore.sweepTmp は取り込みの tmp ディレクトリも消す', () => {
  it('古い import-* ディレクトリを中身ごと消す', () => {
    const carol = site()
    const tmp = join(carol.files.dir, '.tmp', 'import-01HZY')
    mkdirSync(tmp, { recursive: true })
    writeFileSync(join(tmp, 'upload-0'), 'x')
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(tmp, old, old)
    expect(carol.files.sweepTmp()).toBe(1)
    expect(existsSync(tmp)).toBe(false)
  })
})

describe('軽5: 書き出しの frontmatter に repo: と assignee: を入れない', () => {
  it('ほかのタグは残す', () => {
    const s = site()
    const n = s.core.createNode(human, { path: '/a', kind: 'spec', tldr: 'a', body: 'a\n', status: 'active', tags: ['repo:acme-secret', 'assignee:human', 'area:x', 'state:doing'] })
    const { text } = s.exporter.markdown(s.exporter.select({ ids: [n.node.id], format: 'md' }))
    expect(text).toContain('tags: ["area:x","state:doing"]')
    expect(text).not.toContain('acme-secret')
  })
})
