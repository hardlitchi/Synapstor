import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IMPORT_SOURCE_TAG, isSynapstorError, type Principal } from '@synapstor/shared'

import { FileStore } from '../files/store.js'
import { openSynapstorCore } from '../index.js'
import type { SynapstorCore } from '../service/core.js'
import type { SqliteRepositories } from '../db/sqlite-repositories.js'
import { createUlidGenerator } from '../util/ulid.js'
import { BundleExporter } from './exporter.js'
import { BundleImporter, type BundleImportOptions } from './importer.js'
import { ZipReader, bufferSource, collect } from './zip.js'

/**
 * 共有の契約テスト（decisions §26）: 書き出し → 取り込みの往復で本文・リンク・relations・添付が保たれること、
 * 再取り込みの冪等、衝突の 3 モード、prefix の書き換え。送り手と受け手は別々の DB にする（id の振り直しを確かめるため）。
 */

const dirs: string[] = []
const cores: SynapstorCore[] = []
afterEach(() => {
  while (cores.length > 0) (cores.pop()!.repos as SqliteRepositories).db.close()
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const human: Principal = { actor: 'human:taro', role: 'human' }
const agent: Principal = { actor: 'agent:claude-code.laptop', role: 'agent' }

const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
function png(): Uint8Array {
  const chunk = (type: string, data: number[]) => [...u32be(data.length), ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0]
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', [...u32be(2), ...u32be(2), 8, 6, 0, 0, 0]),
    ...chunk('IDAT', [1, 2, 3]),
    ...chunk('IEND', []),
  ])
}

function site(options: { rateLimit?: { writesPerMinute: number } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-share-'))
  dirs.push(dir)
  const core = openSynapstorCore(':memory:', { rateLimit: options.rateLimit ?? false })
  cores.push(core)
  const files = new FileStore({ repos: core.repos, clock: core.clock, newId: createUlidGenerator(core.clock) }, { dir: join(dir, 'files'), minFreeBytes: 0 })
  const exporter = new BundleExporter({ repos: core.repos, analyzer: core.analyzer, clock: core.clock, files })
  const importer = new BundleImporter({ core, files })
  return { core, files, exporter, importer, dir }
}

async function* chunks(data: Uint8Array) {
  yield data
}

/** 送り手: /projects/foo の下に 3 件（互いにリンク・relations・添付）と、範囲の外・除外されるもの。 */
async function sender() {
  const s = site()
  const upload = await s.files.save(human, 'zu.png', chunks(png()))
  const outside = s.core.createNode(human, { path: '/other/x', kind: 'spec', tldr: '外', body: '外\n', status: 'active' })
  const db = s.core.createNode(human, { path: '/projects/foo/db', kind: 'adr', tldr: 'DB の決定', body: '# DB\n', status: 'active', tags: ['area:db', 'state:doing', 'assignee:taro'] })
  const api = s.core.createNode(human, {
    path: '/projects/foo/api',
    kind: 'spec',
    tldr: 'API の仕様',
    status: 'active',
    depends_on: [db.node.id, outside.node.id],
    body: [
      '# API',
      '',
      `DB は [こちら](/projects/foo/db) と synapstor://node/${db.node.id}、[[projects/foo/auth]] も。`,
      `外は [外](/other/x)。図: ${upload.markdown}`,
      '',
      '```',
      '[例](/projects/foo/db) は書き換えない',
      '```',
      '',
    ].join('\n'),
  })
  const auth = s.core.createNode(human, { path: '/projects/foo/auth', kind: 'project', tldr: '認証', body: `相対 [API](./api.md)\n`, status: 'active', refs: [api.node.id] })
  s.core.createNode(human, { path: '/projects/foo/draft', kind: 'spec', tldr: '下書き', body: 'x\n' })
  s.core.createNode(human, { path: '/projects/foo/memo', kind: 'scratchpad', tldr: 'メモ', body: 'x\n', status: 'active' })
  return { ...s, ids: { db: db.node.id, api: api.node.id, auth: auth.node.id, outside: outside.node.id }, upload }
}

async function bundleOf(s: Awaited<ReturnType<typeof sender>>, request: Parameters<BundleExporter['select']>[0]) {
  const out = s.exporter.bundle(s.exporter.select(request))
  return { ...out, bytes: await collect(out.stream) }
}

async function run(r: ReturnType<typeof site>, bytes: Uint8Array, options: BundleImportOptions = {}, name = 'foo.synapstor.zip') {
  return r.importer.run(human, [{ name, bytes }], options)
}

describe('書き出し', () => {
  it('prefix 以下の head だけを出し、保管済み・scratchpad・下書きを除き、警告を出す', async () => {
    const s = await sender()
    s.core.createNode(human, { path: '/projects/foo/secret', kind: 'memory', tldr: '鍵', body: 'token: ghp_abcdefghijklmnopqrstuvwxyz0123\n', status: 'active' })
    const preview = s.exporter.preview({ prefix: '/projects/foo', format: 'bundle' })
    expect(preview.nodes.map((n) => n.path)).toEqual(['/projects/foo/api', '/projects/foo/auth', '/projects/foo/db', '/projects/foo/secret'])
    expect(preview.files).toMatchObject({ count: 1, bytes: s.upload.file.size })
    // /other/x への md リンクと synapstor の無い外…: api の [外](/other/x) の 1 つ
    expect(preview.outside_links).toBe(1)
    const codes = preview.warnings.map((w) => w.code)
    expect(codes).toContain('secret_like')
    expect(codes).toContain('outside_links')
    expect(preview.warnings.filter((w) => w.code === 'excluded').map((w) => w.message).join()).toMatch(/下書き 1 件.*メモ（scratchpad）1 件/)

    const withDrafts = s.exporter.preview({ prefix: '/projects/foo', depth: 1, include_drafts: true, format: 'bundle' })
    expect(withDrafts.nodes.map((n) => n.path)).toContain('/projects/foo/draft')
    expect(s.exporter.preview({ prefix: '/projects/foo', depth: 0, format: 'bundle', ids: [s.ids.db] }).nodes.map((n) => n.path)).toEqual(['/projects/foo/db'])
  })

  it('バンドルの frontmatter に author を入れず、relations はバンドルの中を指すものだけ', async () => {
    const s = await sender()
    const { bytes, manifest, filename } = await bundleOf(s, { prefix: '/projects/foo', format: 'bundle', exported_by: 'たろう' })
    expect(filename).toBe('foo.synapstor.zip')
    expect(manifest).toMatchObject({ format: 'synapstor-bundle', version: 1, exported_by: 'たろう', root: '/projects/foo' })
    const reader = ZipReader.open(bufferSource(bytes))
    expect(reader.entries.map((e) => e.name).sort()).toEqual(
      ['bundle.json', 'nodes/projects/foo/api.md', 'nodes/projects/foo/auth.md', 'nodes/projects/foo/db.md', `files/${s.upload.file.sha256}/zu.png`].sort(),
    )
    const api = reader.read(reader.get('nodes/projects/foo/api.md')!, 1e6).toString()
    expect(api).not.toContain('author')
    expect(api).not.toContain('human:taro')
    expect(api).toContain(`relations: {"depends_on":["${s.ids.db}"]}`)
    expect(api).not.toContain(s.ids.outside)
  })

  it('入れる添付を選べる（file_ids）。候補は全部見せ、外したものはバンドルに入れず警告する', async () => {
    const s = await sender()
    const all = s.exporter.preview({ prefix: '/projects/foo', format: 'bundle', preview: true })
    expect(all.files.items).toEqual([expect.objectContaining({ id: s.upload.file.id, name: 'zu.png', kind: 'image', selected: true })])
    expect(all.files.count).toBe(1)

    const none = s.exporter.select({ prefix: '/projects/foo', format: 'bundle', file_ids: [] })
    expect(none.files).toEqual([])
    expect(none.candidates.map((f) => f.selected)).toEqual([false])
    expect(none.warnings.map((w) => w.code)).toContain('attachments_not_included')
    const { manifest } = await bundleOf(s, { prefix: '/projects/foo', format: 'bundle', file_ids: [] })
    expect(manifest.files).toEqual([])

    // 本文が指していない id を足しても入らない（ほかのノードの添付を混ぜられない）
    const stray = await s.files.save(human, 'stray.png', chunks(png()))
    const picked = s.exporter.select({ prefix: '/projects/foo', format: 'bundle', file_ids: [s.upload.file.id, stray.file.id] })
    expect(picked.files.map((f) => f.record.id)).toEqual([s.upload.file.id])
  })

  it('.md は 1 件だけ。0 件は VALIDATION_FAILED', async () => {
    const s = await sender()
    const md = s.exporter.markdown(s.exporter.select({ ids: [s.ids.db], format: 'md' }))
    expect(md.filename).toBe('db.md')
    expect(md.text).toMatch(/^---\nid: "/)
    expect(() => s.exporter.markdown(s.exporter.select({ prefix: '/projects/foo', format: 'md' }))).toThrow(/1 件だけ/)
    expect(() => s.exporter.select({ prefix: '/nothing', format: 'bundle' })).toThrow(/書き出すノードがありません/)
  })
})

describe('取り込み（往復）', () => {
  it('id を振り直し、本文のリンク・relations・添付を受け手のものに書き換える（prefix 付き）', async () => {
    const s = await sender()
    const { bytes } = await bundleOf(s, { prefix: '/projects/foo', format: 'bundle', exported_by: 'たろう' })
    const r = site({ rateLimit: { writesPerMinute: 1 } })

    const plan = await run(r, bytes, { prefix: '/shared/taro', dryRun: true })
    expect(plan.applied).toBe(false)
    expect(plan.counts).toMatchObject({ create: 3, failed: 0 })
    expect(plan.files).toEqual({ count: 1, bytes: s.upload.file.size, reused: 0 })
    expect(plan.exported_by).toBe('たろう')
    expect(r.core.repos.nodes.findByPath('/shared/taro/projects/foo/api')).toBeNull()

    // レート制限（1 回/分）があっても、人の一括の取り込みは止まらない
    const done = await run(r, bytes, { prefix: '/shared/taro', expect: plan.sha256 })
    expect(done.applied).toBe(true)
    expect(done.counts).toMatchObject({ create: 3, failed: 0 })
    const api = r.core.repos.nodes.findByPath('/shared/taro/projects/foo/api')!
    const db = r.core.repos.nodes.findByPath('/shared/taro/projects/foo/db')!
    const auth = r.core.repos.nodes.findByPath('/shared/taro/projects/foo/auth')!
    expect(api.id).not.toBe(s.ids.api)
    expect(api.status).toBe('draft')
    expect(api.author).toBe('human:taro')
    expect(api.relations).toEqual({ depends_on: [db.id] })
    expect(auth.relations).toEqual({ refs: [api.id] })
    const file = r.core.repos.files.listForNode(api.id)[0]!
    expect(file.id).not.toBe(s.upload.file.id)
    expect(api.body).toBe(
      [
        '# API',
        '',
        `DB は [こちら](/shared/taro/projects/foo/db) と synapstor://node/${db.id}、[[shared/taro/projects/foo/auth]] も。`,
        `外は [外](/other/x)。図: ![zu.png](/files/${file.id}/zu.png)`,
        '',
        '```',
        '[例](/projects/foo/db) は書き換えない',
        '```',
        '',
      ].join('\n'),
    )
    // 相対リンクはまとめて移るのでそのまま
    expect(auth.body).toBe('相対 [API](./api.md)\n')
    // kind の読み替え・タグ
    expect(auth.kind).toBe('memory')
    expect(db.tags).toEqual(['area:db', IMPORT_SOURCE_TAG])
    expect(done.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['kind_changed', 'tags_dropped']))
    // 版の理由と出所
    const rev = r.core.repos.revisions.findByRev(db.id, 1)!
    expect(rev.message).toBe('取り込み: foo.synapstor.zip（送り手 たろう、元の rev 1）')
    expect(r.core.repos.importOrigins.isImported(db.id)).toBe(true)
    expect(r.core.fetchNode(human, { ref: db.id }).imported).toBe(true)
    // 本文の索引（被リンク）も受け手の id でつながる
    expect(r.core.repos.nodes.listBacklinks(db.id).map((b) => b.node_id)).toContain(api.id)
  })

  it('再取り込みは冪等: 既定は飛ばし、update でも rev が同じなら unchanged、新しければ同じノードを更新', async () => {
    const s = await sender()
    const first = await bundleOf(s, { prefix: '/projects/foo', format: 'bundle' })
    const r = site()
    await run(r, first.bytes)
    const db = r.core.repos.nodes.findByPath('/projects/foo/db')!
    const fileRows = r.core.repos.files.findBySha(s.upload.file.sha256).length

    const again = await run(r, first.bytes)
    expect(again.counts).toMatchObject({ create: 0, skip: 3 })
    const same = await run(r, first.bytes, { conflict: 'update' })
    expect(same.counts).toMatchObject({ create: 0, unchanged: 3 })
    expect(r.core.repos.files.findBySha(s.upload.file.sha256).length).toBe(fileRows)

    // 受け手で動かしても、送り手の id で同じノードに当たる
    r.core.proposeMutation(human, { ref: db.id, base_rev: db.rev, ops: [{ op: 'move', new_path: '/mine/db' }] })
    const sdb = s.core.repos.nodes.findById(s.ids.db)!
    s.core.proposeMutation(human, { ref: sdb.id, base_rev: sdb.rev, ops: [{ op: 'append', text: '追記\n' }], tldr: 'DB の決定（追記）' })
    const second = await bundleOf(s, { prefix: '/projects/foo', format: 'bundle' })
    const updated = await run(r, second.bytes, { conflict: 'update' })
    expect(updated.counts).toMatchObject({ create: 0, update: 1, unchanged: 2 })
    const moved = r.core.repos.nodes.findById(db.id)!
    expect(moved.path).toBe('/mine/db')
    expect(moved.tldr).toBe('DB の決定（追記）')
    expect(moved.body).toContain('追記')
    expect(r.core.repos.nodes.findByPath('/projects/foo/db')).toBeNull()
  })

  it('衝突の 3 モード（同じパスに別のノードがある）', async () => {
    const s = await sender()
    const { bytes } = await bundleOf(s, { ids: [s.ids.db], format: 'bundle' })
    const r = site()
    const mine = r.core.createNode(human, { path: '/projects/foo/db', kind: 'spec', tldr: '手元の', body: '手元\n', status: 'active' })

    const skip = await run(r, bytes)
    expect(skip.items[0]).toMatchObject({ action: 'skip', path: '/projects/foo/db', node_id: mine.node.id })
    const rename = await run(r, bytes, { conflict: 'rename' })
    expect(rename.items[0]).toMatchObject({ action: 'create', path: '/projects/foo/db-2' })
    expect(r.core.repos.nodes.findByPath('/projects/foo/db-2')!.body).toBe('# DB\n')

    const r2 = site()
    const other = r2.core.createNode(human, { path: '/projects/foo/db', kind: 'spec', tldr: '手元の', body: '手元\n', status: 'active' })
    const update = await run(r2, bytes, { conflict: 'update' })
    expect(update.items[0]).toMatchObject({ action: 'update', node_id: other.node.id })
    const replaced = r2.core.repos.nodes.findById(other.node.id)!
    expect(replaced.body).toBe('# DB\n')
    expect(replaced.rev).toBe(2)
    // update は status を変えない（手元で active にしたものを下書きに戻さない）
    expect(replaced.status).toBe('active')
  })

  it('.md 1 件: frontmatter の path に prefix を付け、status は既定で draft', async () => {
    const s = await sender()
    const md = s.exporter.markdown(s.exporter.select({ ids: [s.ids.api], format: 'md' }))
    const r = site()
    const plan = await r.importer.run(human, [{ name: 'api.md', bytes: Buffer.from(md.text) }], { prefix: '/shared/x' })
    expect(plan.items[0]).toMatchObject({ action: 'create', path: '/shared/x/projects/foo/api', source_path: '/projects/foo/api' })
    const node = r.core.repos.nodes.findByPath('/shared/x/projects/foo/api')!
    expect(node.status).toBe('draft')
    // バンドルの外（受け手に無い）を指すリンクは書き換えない。添付は入っていない
    expect(node.body).toContain('[こちら](/projects/foo/db)')
    expect(plan.warnings.map((w) => w.code)).toContain('file_missing')
    // frontmatter の無い .md はファイル名から
    const plain = await r.importer.run(human, [{ name: 'メモ 1.md', bytes: Buffer.from('# 見出し\n\n本文\n') }], { status: 'active' })
    expect(plain.items[0]).toMatchObject({ action: 'create', path: '/メモ-1' })
    expect(r.core.repos.nodes.findByPath('/メモ-1')!.status).toBe('active')
  })

  it('計画と違うアップロード・選択は IMPORT_PLAN_STALE、エージェントは FORBIDDEN', async () => {
    const s = await sender()
    const { bytes } = await bundleOf(s, { prefix: '/projects/foo', format: 'bundle' })
    const r = site()
    const plan = await run(r, bytes, { dryRun: true })
    await expect(run(r, bytes, { expect: plan.sha256, prefix: '/elsewhere' })).rejects.toMatchObject({ code: 'IMPORT_PLAN_STALE' })
    await expect(r.importer.run(agent, [{ name: 'a.zip', bytes }], {})).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(r.core.repos.nodes.findByPath('/projects/foo/api')).toBeNull()
  })

  it('壊れたバンドルは全体を断り、ノードを 1 つも入れない', async () => {
    const s = await sender()
    const { bytes } = await bundleOf(s, { prefix: '/projects/foo', format: 'bundle' })
    const r = site()
    // 最後の添付のデータを 1 バイト壊す（CRC で落ちる）
    const broken = Buffer.from(bytes)
    const reader = ZipReader.open(bufferSource(broken))
    const entry = reader.entries.find((e) => e.name.startsWith('files/'))!
    broken[entry.dataOffset + 2] = broken[entry.dataOffset + 2]! ^ 0xff
    let caught: unknown
    try {
      await run(r, broken)
    } catch (error) {
      caught = error
    }
    expect(isSynapstorError(caught) && caught.code).toBe('BUNDLE_INVALID')
    expect([...r.core.repos.nodes.iterateLive()]).toHaveLength(0)
    await expect(run(r, Buffer.from('PK not really'))).rejects.toMatchObject({ code: 'BUNDLE_INVALID' })
  })
})
