import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IMPORT_SOURCE_TAG, type Principal } from '@synapstor/shared'

import type { SqliteRepositories } from '../db/sqlite-repositories.js'
import { FileStore } from '../files/store.js'
import { openSynapstorCore } from '../index.js'
import type { SynapstorCore } from '../service/core.js'
import { createUlidGenerator } from '../util/ulid.js'
import { BUNDLE_README_MARK, DirectoryBundleReader, writeBundleDirectory } from './directory.js'
import { BundleExporter } from './exporter.js'
import { BundleImporter } from './importer.js'
import { ZipReader, bufferSource, collect } from './zip.js'

/**
 * 展開したバンドルの木（git に置いて受け渡す形、decisions §47）。
 * 書く側: zip と同じ中身・変わらなければ何も書かない（commit に差分を出さない）・外したノードは消す・人のファイルは触らない。
 * 読む側: zip と同じ検査（symlink・改ざん）と、§26 の安全策（id の振り直し・手元の編集を守る）がそのまま効く。
 * 送り手が外したノードは、手元を消さずに upstream_removed で知らせる。
 */

const dirs: string[] = []
const cores: SynapstorCore[] = []
afterEach(() => {
  while (cores.length > 0) (cores.pop()!.repos as SqliteRepositories).db.close()
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const human: Principal = { actor: 'human:taro', role: 'human' }

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-tree-'))
  dirs.push(dir)
  return dir
}

function site() {
  const dir = tempDir()
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  cores.push(core)
  const files = new FileStore({ repos: core.repos, clock: core.clock, newId: createUlidGenerator(core.clock) }, { dir: join(dir, 'files'), minFreeBytes: 0 })
  return {
    core,
    files,
    exporter: new BundleExporter({ repos: core.repos, analyzer: core.analyzer, clock: core.clock, files }),
    importer: new BundleImporter({ core, files }),
  }
}

async function* chunks(data: Uint8Array) {
  yield data
}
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

/** 送り手: /team/rules の下に 2 件（リンクと添付つき）。 */
async function sender() {
  const s = site()
  const upload = await s.files.save(human, 'zu.png', chunks(png()))
  const style = s.core.createNode(human, { path: '/team/rules/style', kind: 'spec', tldr: '書き方', body: `# 書き方\n\n図: ![図](/files/${upload.file.id}/zu.png)\n`, status: 'active' })
  const review = s.core.createNode(human, { path: '/team/rules/review', kind: 'spec', tldr: 'レビュー', body: '# レビュー\n\n[書き方](/team/rules/style) に従う。\n', status: 'active', refs: [style.node.id] })
  return { ...s, style: style.node, review: review.node }
}

function exportTo(s: Awaited<ReturnType<typeof sender>>, dir: string) {
  const selection = s.exporter.select({ format: 'bundle', prefix: '/team/rules', exported_by: 'taro' })
  const { manifest, inputs } = s.exporter.bundleEntries(selection)
  return writeBundleDirectory(dir, manifest, inputs)
}

function listTree(root: string, rel = ''): string[] {
  const out: string[] = []
  for (const name of readdirSync(join(root, rel)).sort()) {
    const path = rel === '' ? name : `${rel}/${name}`
    if (existsSync(join(root, path)) && readdirSync(join(root, rel), { withFileTypes: true }).find((e) => e.name === name)!.isDirectory()) out.push(...listTree(root, path))
    else out.push(path)
  }
  return out
}

describe('書く: export bundle --dir', () => {
  it('zip と同じ中身を展開して書き、変わっていなければ何も書かない（exported_at も変えない）', async () => {
    const s = await sender()
    const dir = join(tempDir(), 'shared', 'taro')
    const first = exportTo(s, dir)
    expect(first.written).toEqual(expect.arrayContaining(['bundle.json', 'nodes/team/rules/style.md', 'nodes/team/rules/review.md', 'README.md', '.gitattributes']))

    // zip の中身と同じ（展開したものとフォルダの木が一致する）
    const zip = ZipReader.open(bufferSource(await collect(s.exporter.bundle(s.exporter.select({ format: 'bundle', prefix: '/team/rules', exported_by: 'taro' })).stream)))
    const tree = listTree(dir).filter((name) => name !== 'README.md' && !name.startsWith('.'))
    expect(tree.sort()).toEqual(zip.entries.filter((e) => !e.directory).map((e) => e.name).sort())
    for (const entry of zip.entries) {
      if (entry.directory || entry.name === 'bundle.json') continue
      expect(readFileSync(join(dir, entry.name)).equals(zip.read(entry, 1 << 20))).toBe(true)
    }

    const manifestBefore = readFileSync(join(dir, 'bundle.json'), 'utf8')
    const again = exportTo(s, dir)
    expect(again.written).toEqual([])
    expect(again.removed).toEqual([])
    expect(readFileSync(join(dir, 'bundle.json'), 'utf8')).toBe(manifestBefore)
    expect(readFileSync(join(dir, 'README.md'), 'utf8').startsWith(BUNDLE_README_MARK)).toBe(true)
  })

  it('直したノードのファイルだけを書き、外したノードのファイルは消す。人が足したファイルと README は触らない', async () => {
    const s = await sender()
    const dir = tempDir()
    exportTo(s, dir)
    writeFileSync(join(dir, 'README.md'), '# 人が書いた説明\n')
    writeFileSync(join(dir, 'notes.txt'), '人のメモ\n')

    s.core.proposeMutation(human, { ref: s.review.id, base_rev: s.review.rev, ops: [{ op: 'append', text: '追記。' }], tldr_unchanged_ack: true })
    const fresh = s.core.repos.nodes.findById(s.style.id)!
    s.core.archiveNode(human, { ref: fresh.id, base_rev: fresh.rev, reason: '要らない' })
    const report = exportTo(s, dir)
    expect(report.written).toEqual(expect.arrayContaining(['nodes/team/rules/review.md', 'bundle.json']))
    expect(report.written).not.toContain('README.md')
    expect(report.removed).toEqual(expect.arrayContaining(['nodes/team/rules/style.md']))
    expect(existsSync(join(dir, 'nodes/team/rules/style.md'))).toBe(false)
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('# 人が書いた説明\n')
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('人のメモ\n')
  })

  it('ほかのファイルがあるフォルダ（書き出しの木でない）には書かない。隠しファイル（.git）だけなら書く', async () => {
    const s = await sender()
    const busy = tempDir()
    writeFileSync(join(busy, 'index.md'), '# 人の文書\n')
    expect(() => exportTo(s, busy)).toThrow(/ほかのファイル/)
    expect(readdirSync(busy)).toEqual(['index.md'])

    const repo = tempDir()
    mkdirSync(join(repo, '.git'))
    expect(exportTo(s, repo).written).toContain('bundle.json')
  })
})

describe('読む: import <bundle.json のあるフォルダ>', () => {
  it('受け手は id を振り直して取り込み、添付・リンク・relations を付け替える。2 回目は変更なし', async () => {
    const s = await sender()
    const dir = tempDir()
    exportTo(s, dir)
    const r = site()
    const plan = await r.importer.run(human, [{ name: 'taro/', dir }], { prefix: '/shared/taro', source: 'cli' })
    expect(plan.counts).toMatchObject({ create: 2, failed: 0 })
    expect(plan.files.count).toBe(1)
    const style = r.core.repos.nodes.findByPath('/shared/taro/team/rules/style')!
    const review = r.core.repos.nodes.findByPath('/shared/taro/team/rules/review')!
    expect(style.id).not.toBe(s.style.id)
    expect(style.status).toBe('draft')
    expect(style.tags).toContain(IMPORT_SOURCE_TAG)
    const senderFile = s.core.repos.nodes.findById(s.style.id)!.body.match(/\/files\/([^/]+)\//)![1]!
    expect(style.body).toMatch(/\/files\/[^/]+\/zu\.png/)
    expect(style.body).not.toContain(senderFile)
    expect(review.body).toContain('/shared/taro/team/rules/style')
    expect(review.relations.refs).toEqual([style.id])

    const again = await r.importer.run(human, [{ name: 'taro/', dir }], { prefix: '/shared/taro', conflict: 'update', source: 'cli' })
    expect(again.counts).toMatchObject({ create: 0, update: 0, unchanged: 2 })
  })

  it('送り手が外したノードは、手元を消さずに upstream_removed で知らせる。手元で直したノードは更新しない', async () => {
    const s = await sender()
    const dir = tempDir()
    exportTo(s, dir)
    const r = site()
    await r.importer.run(human, [{ name: 'taro/', dir }], { prefix: '/shared/taro', source: 'cli' })
    // 受け手が手元で review を直す
    const mine = r.core.repos.nodes.findByPath('/shared/taro/team/rules/review')!
    r.core.proposeMutation(human, { ref: mine.id, base_rev: mine.rev, ops: [{ op: 'append', text: '手元の注記。' }], tldr_unchanged_ack: true })

    // 送り手が style を保管し、review を直して書き出し直す（git pull で届いたとする）
    const style = s.core.repos.nodes.findById(s.style.id)!
    s.core.archiveNode(human, { ref: style.id, base_rev: style.rev, reason: '古い' })
    const review = s.core.repos.nodes.findById(s.review.id)!
    s.core.proposeMutation(human, { ref: review.id, base_rev: review.rev, ops: [{ op: 'append', text: '送り手の追記。' }], tldr_unchanged_ack: true })
    exportTo(s, dir)

    const plan = await r.importer.run(human, [{ name: 'taro/', dir }], { prefix: '/shared/taro', conflict: 'update', source: 'cli' })
    expect(plan.warnings.filter((w) => w.code === 'upstream_removed').map((w) => w.path)).toEqual(['/shared/taro/team/rules/style'])
    expect(r.core.repos.nodes.findByPath('/shared/taro/team/rules/style')?.status).toBe('draft')
    expect(plan.items.find((i) => i.path === '/shared/taro/team/rules/review')).toMatchObject({ action: 'skip' })
    expect(r.core.repos.nodes.findByPath('/shared/taro/team/rules/review')!.body).toContain('手元の注記')
  })

  it('送り手が範囲を狭めて書き出しても、範囲の外のノードを「無くなった」とは言わない', async () => {
    const s = await sender()
    s.core.createNode(human, { path: '/team/other/x', kind: 'spec', tldr: '別の範囲', body: '# x\n', status: 'active' })
    const wide = tempDir()
    const sel = s.exporter.select({ format: 'bundle', prefix: '/team', exported_by: 'taro' })
    const wideEntries = s.exporter.bundleEntries(sel)
    writeBundleDirectory(wide, wideEntries.manifest, wideEntries.inputs)
    const r = site()
    await r.importer.run(human, [{ name: 'team/', dir: wide }], { prefix: '/shared/taro', source: 'cli' })

    const narrow = tempDir()
    exportTo(s, narrow)
    const plan = await r.importer.run(human, [{ name: 'rules/', dir: narrow }], { prefix: '/shared/taro', conflict: 'update', source: 'cli' })
    expect(plan.warnings.filter((w) => w.code === 'upstream_removed')).toEqual([])
  })

  it('symlink を含むフォルダは全体を断る（git は symlink を持てる）', async () => {
    const s = await sender()
    const dir = tempDir()
    exportTo(s, dir)
    const secret = join(tempDir(), 'secret.md')
    writeFileSync(secret, '---\nid: "x"\n---\n秘密\n')
    rmSync(join(dir, 'nodes/team/rules/style.md'))
    symlinkSync(secret, join(dir, 'nodes/team/rules/style.md'))
    const r = site()
    await expect(r.importer.run(human, [{ name: 'taro/', dir }], { prefix: '/shared/taro', source: 'cli' })).rejects.toMatchObject({ code: 'BUNDLE_INVALID' })
    expect(() => DirectoryBundleReader.open(dir)).toThrow(/symbolic links/)
    expect(r.core.repos.nodes.findByPath('/shared/taro/team/rules/review')).toBeNull()
  })

  it('bundle.json と食い違うファイル（git の上で書き換えられた）は全体を断り、何も書かない', async () => {
    const s = await sender()
    const dir = tempDir()
    exportTo(s, dir)
    writeFileSync(join(dir, 'nodes/team/rules/review.md'), readFileSync(join(dir, 'nodes/team/rules/review.md'), 'utf8').replace('従う', '従わない'))
    const r = site()
    await expect(r.importer.run(human, [{ name: 'taro/', dir }], { prefix: '/shared/taro', source: 'cli' })).rejects.toMatchObject({ code: 'BUNDLE_INVALID' })
    expect(r.core.repos.nodes.findByPath('/shared/taro/team/rules/style')).toBeNull()
  })

  it('計画を見た後に bundle.json が変わったら IMPORT_PLAN_STALE', async () => {
    const s = await sender()
    const dir = tempDir()
    exportTo(s, dir)
    const r = site()
    const plan = await r.importer.run(human, [{ name: 'taro/', dir }], { prefix: '/shared/taro', dryRun: true, source: 'cli' })
    const review = s.core.repos.nodes.findById(s.review.id)!
    s.core.proposeMutation(human, { ref: review.id, base_rev: review.rev, ops: [{ op: 'append', text: '変わった。' }], tldr_unchanged_ack: true })
    exportTo(s, dir)
    await expect(r.importer.run(human, [{ name: 'taro/', dir }], { prefix: '/shared/taro', expect: plan.sha256, source: 'cli' })).rejects.toMatchObject({ code: 'IMPORT_PLAN_STALE' })
  })
})
