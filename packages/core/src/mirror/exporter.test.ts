import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseActor } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { SynapstorCore } from '../service/core.js'
import { ManualClock } from '../util/clock.js'
import { MIRROR_GENERATED_COMMENT, MirrorExporter } from './exporter.js'

const human = parseActor('human:synaps')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(options: { includeDrafts?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-mirror-'))
  dirs.push(dir)
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock: new ManualClock(), rateLimit: false })
  const mirror = new MirrorExporter({ repos, mirrorDir: dir, includeDrafts: options.includeDrafts })
  return { dir, core, mirror, read: (file: string) => readFileSync(join(dir, file), 'utf8') }
}

/** mtime を過去に戻しておき、書き直されたら進むことで「書かなかった」を確かめる。 */
function freeze(path: string): number {
  const past = new Date('2020-01-01T00:00:00Z')
  utimesSync(path, past, past)
  return statSync(path).mtimeMs
}

describe('ミラー', () => {
  it('frontmatter のキー順は固定、生成物の印つき', () => {
    const { core, mirror, read } = setup()
    const dep = core.createNode(human, { path: '/a', kind: 'spec', tldr: 'A', body: 'a' })
    core.createNode(human, {
      path: '/architecture/auth',
      kind: 'spec',
      title: '認証',
      tldr: 'OAuth と "PKCE"\nの流れ',
      tags: ['domain:auth'],
      body: '# 認証\n本文',
      depends_on: [dep.node.id],
    })
    const report = mirror.exportFull()
    expect(report.written.sort()).toEqual(['a.md', 'architecture/auth.md'])
    const text = read('architecture/auth.md')
    const lines = text.split('\n')
    expect(lines[0]).toBe('---')
    expect(lines[1]).toBe(MIRROR_GENERATED_COMMENT)
    expect(lines.slice(2, 13).map((line) => line.split(':')[0])).toEqual([
      'id',
      'path',
      'kind',
      'title',
      'tldr',
      'tags',
      'status',
      'author',
      'relations',
      'rev',
      'updated_at',
    ])
    expect(text).toContain('tldr: "OAuth と \\"PKCE\\"\\nの流れ"')
    expect(text).toContain(`relations: {"depends_on":["${dep.node.id}"]}`)
    expect(text.endsWith('---\n\n# 認証\n本文\n')).toBe(true)
    expect(read('a.md')).toContain('title: null')
  })

  it('2 回目の書き出しは何も書かない（冪等）', () => {
    const { dir, core, mirror } = setup()
    core.createNode(human, { path: '/a', kind: 'spec', tldr: 'A', body: 'a' })
    core.createNode(human, { path: '/b/c', kind: 'memory', tldr: 'C', body: 'c' })
    mirror.exportFull()
    const files = ['a.md', 'b/c.md', '.synapstor/mirror-manifest.json'].map((f) => join(dir, f))
    const before = files.map(freeze)

    const second = mirror.exportFull()
    expect(second.written).toEqual([])
    expect(second.unchanged).toBe(2)
    const third = mirror.sync()
    expect(third.written).toEqual([])
    expect(files.map((f) => statSync(f).mtimeMs)).toEqual(before)
  })

  it('sync は change_log の続きだけを反映する（更新・移動・保管・パスの再利用）', () => {
    const { dir, core, mirror, read } = setup()
    const a = core.createNode(human, { path: '/a', kind: 'spec', tldr: 'A', body: 'a' })
    const b = core.createNode(human, { path: '/b', kind: 'spec', tldr: 'B', body: 'b' })
    mirror.exportFull()
    const bMtime = freeze(join(dir, 'b.md'))

    core.proposeMutation(human, { ref: a.node.id, base_rev: 1, reason: 'r', ops: [{ op: 'replace_body', text: 'a2' }], tldr: 'A2' })
    let report = mirror.sync()
    expect(report.written).toEqual(['a.md'])
    expect(read('a.md')).toContain('a2')
    expect(statSync(join(dir, 'b.md')).mtimeMs).toBe(bMtime)

    core.proposeMutation(human, { ref: a.node.id, base_rev: 2, reason: 'r', ops: [{ op: 'move', new_path: '/moved/a' }] })
    report = mirror.sync()
    expect(report).toMatchObject({ written: ['moved/a.md'], removed: ['a.md'] })
    expect(existsSync(join(dir, 'a.md'))).toBe(false)

    core.archiveNode(human, { ref: b.node.id, base_rev: 1, reason: 'r' })
    const reused = core.createNode(human, { path: '/b', kind: 'memory', tldr: '二代目', body: 'new b' })
    report = mirror.sync()
    // 古い b を外したあとで、同じパスの新しいノードを書く（新しい方を消さない）
    expect(read('b.md')).toContain(reused.node.id)
    expect(read('b.md')).toContain('new b')

    core.archiveNode(human, { ref: '/moved/a', base_rev: 3, reason: 'r' })
    report = mirror.sync()
    expect(report.removed).toEqual(['moved/a.md'])
    // 空になったディレクトリも片付ける
    expect(existsSync(join(dir, 'moved'))).toBe(false)
    expect(mirror.sync()).toMatchObject({ written: [], removed: [] })
  })

  it('下書きを外す設定、manifest が無ければ全量から', () => {
    const { dir, core, mirror } = setup({ includeDrafts: false })
    const draft = core.createNode(human, { path: '/draft', kind: 'spec', tldr: 'd', body: 'd' })
    core.createNode(human, { path: '/live', kind: 'spec', tldr: 'l', body: 'l', status: 'active' })
    expect(mirror.sync().written).toEqual(['live.md'])
    core.proposeMutation(human, { ref: draft.node.id, base_rev: 1, reason: '公開', status: 'active' })
    expect(mirror.sync().written).toEqual(['draft.md'])
    expect(existsSync(join(dir, 'draft.md'))).toBe(true)
  })
})
