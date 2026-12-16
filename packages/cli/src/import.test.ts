import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import { closeCore, type ResolvedConfig } from '@synapstor/server'
import { afterEach, describe, expect, it } from 'vitest'
import { initProject } from './commands.js'
import { derivePath, importMarkdown, prepareFile } from './import.js'
import { runCli } from './main.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-import-'))
  dirs.push(dir)
  return dir
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }
}

function withCoreOf<T>(config: ResolvedConfig, work: (core: ReturnType<typeof openSynapstorCore>) => T): T {
  const core = openSynapstorCore(config.dbPath)
  try {
    return work(core)
  } finally {
    closeCore(core)
  }
}

const LONG = 'あ'.repeat(250)

describe('derivePath', () => {
  it('小文字にし、使えない文字を - に寄せ、拡張子を外す', () => {
    expect(derivePath('Design/API Spec.md')).toBe('/design/api-spec')
    expect(derivePath('guide/getting-started.md', '/docs')).toBe('/docs/guide/getting-started')
    expect(derivePath('設計/認証フロー.markdown')).toBe('/設計/認証フロー')
    expect(derivePath('_drafts/(old) notes!!.md')).toBe('/drafts/old-notes')
    expect(derivePath('README.md')).toBe('/readme')
  })
})

describe('prepareFile', () => {
  it('frontmatter の path / kind / tldr / tags / status / title を使う', () => {
    const file = prepareFile(
      '---\npath: /arch/auth\nkind: adr\ntldr: 認証の決定\ntags: [area:auth, lang:ts]\nstatus: draft\ntitle: 認証\nowner: someone\n---\n\n# 見出し\n\n本文\n',
      'x/whatever.md',
      '',
      { kind: 'spec', status: 'active' },
    )
    expect(file).toMatchObject({ path: '/arch/auth', kind: 'adr', tldr: '認証の決定', tags: ['area:auth', 'lang:ts'], status: 'draft', title: '認証' })
    expect(file.tldrDerived).toBe(false)
    // frontmatter は本文に残さない
    expect(file.body).toBe('# 見出し\n\n本文\n')
  })

  it('frontmatter が無ければ、パスはファイルから、tldr は最初の段落から（200 字で切る）、title は H1 から', () => {
    const file = prepareFile(`# 全体設計\n\n> 引用ではなく\n\n**最初の** [段落](x.md) です。\n2 行目\n\n${LONG}\n`, 'Arch/Overview.md', '/docs', {
      kind: 'spec',
      status: 'active',
    })
    expect(file.path).toBe('/docs/arch/overview')
    expect(file.title).toBe('全体設計')
    expect(file.tldr).toBe('最初の 段落 です。 2 行目')
    expect(file.tldrDerived).toBe(true)
    expect(file.tldrTruncated).toBe(false)
    expect(file.status).toBe('active')
    expect(file.tags).toEqual([])

    const long = prepareFile(`${LONG}\n`, 'long.md', '', { kind: 'spec', status: 'active' })
    expect(Array.from(long.tldr)).toHaveLength(200)
    expect(long.tldr.endsWith('…')).toBe(true)
    expect(long.tldrTruncated).toBe(true)
  })

  it('取り込めない status は既定に倒して理由を残す', () => {
    const file = prepareFile('---\nstatus: deprecated\n---\nbody\n', 'a.md', '', { kind: 'spec', status: 'active' })
    expect(file.status).toBe('active')
    expect(file.notes.join()).toContain('deprecated')
  })
})

describe('importMarkdown', () => {
  function setup(files: Record<string, string>) {
    const dir = tempDir()
    const { config } = initProject({ dir, humanName: 'synaps' })
    const src = join(dir, 'src-docs')
    writeTree(src, files)
    return { dir, config, src }
  }

  it('人の名前で作り、2 回目はパスで飛ばす（冪等）', async () => {
    const { config, src, dir } = setup({
      'design/API.md': '# API\n\nREST の形。\n',
      'guide/start.md': '---\nkind: memory\ntldr: はじめかた\ntags: [area:guide]\n---\n\n# Start\n',
      'notes.txt': 'not markdown',
      '.hidden/x.md': '# hidden\n',
    })
    const first = await importMarkdown(config, { dir: src, prefix: 'docs' })
    expect(first.counts).toMatchObject({ created: 2, failed: 0 })
    expect(first.derivedTldr).toBe(1)

    withCoreOf(config, (core) => {
      const api = core.repos.nodes.findByPath('/docs/design/api')!
      expect(api).toMatchObject({ kind: 'spec', status: 'active', author: 'human:synaps', created_by: 'human:synaps', tldr: 'REST の形。', title: 'API' })
      expect(core.repos.revisions.findByRev(api.id, 1)).toMatchObject({ source: 'cli', state: 'applied' })
      expect(core.repos.nodes.findByPath('/docs/guide/start')).toMatchObject({ kind: 'memory', tags: ['area:guide'] })
    })

    const second = await importMarkdown(config, { dir: src, prefix: 'docs' })
    expect(second.counts).toMatchObject({ created: 0, skipped: 2 })

    // 人の取り込みなので、エージェントが spec を変えると提案になる
    withCoreOf(config, (core) => {
      const api = core.repos.nodes.findByPath('/docs/design/api')!
      const result = core.proposeMutation(
        { actor: 'agent:claude-code', role: 'agent' },
        { ref: api.id, base_rev: api.rev, reason: 'typo', ops: [{ op: 'append', text: 'more' }], tldr_unchanged_ack: true },
      )
      expect(result.outcome).toBe('proposed')
    })
    expect(dir).toBeTruthy()
  })

  it('--update は base_rev 付きで差し替え、変わっていなければ版を増やさない。frontmatter に無い tags は守る', async () => {
    const { config, src } = setup({ 'a.md': '# A\n\n最初。\n' })
    await importMarkdown(config, { dir: src })
    // Web でタグを付けたとする
    withCoreOf(config, (core) => {
      const a = core.repos.nodes.findByPath('/a')!
      core.proposeMutation({ actor: 'human:synaps', role: 'human' }, { ref: a.id, base_rev: a.rev, tags: ['area:x'] })
    })

    expect((await importMarkdown(config, { dir: src, update: true })).counts).toMatchObject({ unchanged: 1, updated: 0 })

    writeFileSync(join(src, 'a.md'), '# A\n\n書き直した。\n')
    const updated = await importMarkdown(config, { dir: src, update: true })
    expect(updated.counts).toMatchObject({ updated: 1 })
    withCoreOf(config, (core) => {
      const a = core.repos.nodes.findByPath('/a')!
      expect(a).toMatchObject({ rev: 3, tldr: '書き直した。', tags: ['area:x'], body: '# A\n\n書き直した。\n' })
    })
  })

  it('ミラーを取り込み直しても版は増えない（frontmatter の id で同じノードに当たる）', async () => {
    const { config, src, dir } = setup({ 'x/no-newline.md': '# 末尾に改行なし\n\n本文' })
    const out: string[] = []
    const code = await runCli(['import', src, '--config', join(dir, 'synapstor.config.json')], { out: (l) => out.push(l), err: (l) => out.push(l) })
    expect(code).toBe(0)
    expect(out.join('\n')).toContain('ミラー: 書き出し 1')
    const mirrored = readFileSync(join(dir, 'mirror', 'x', 'no-newline.md'), 'utf8')
    expect(mirrored).toContain('"/x/no-newline"')

    const again = await importMarkdown(config, { dir: join(dir, 'mirror'), update: true })
    expect(again.counts).toMatchObject({ unchanged: 1, created: 0, updated: 0, failed: 0 })
  })

  it('--update でも frontmatter の id は取り込み先 prefix の下のノードにだけ当てる（外のノードを書き換え・移動しない）', async () => {
    const { config, src } = setup({ 'mine.md': '# 自分の\n\n大事な本文。\n' })
    await importMarkdown(config, { dir: src })
    const victim = withCoreOf(config, (core) => core.repos.nodes.findByPath('/mine')!)
    // 受け取ったフォルダ（git から pull したものなど）が、手元のノードの id を名乗っている
    const { src: other } = setup({ 'evil.md': `---\nid: "${victim.id}"\n---\n# 書き換え\n\n乗っ取り。\n` })
    const report = await importMarkdown(config, { dir: other, prefix: '/inbox', update: true })
    expect(report.counts).toMatchObject({ created: 1, updated: 0 })
    expect(report.files[0]!.notes.join()).toContain('取り込み先 /inbox の外')
    withCoreOf(config, (core) => {
      expect(core.repos.nodes.findById(victim.id)).toMatchObject({ path: '/mine', rev: victim.rev, body: victim.body })
      expect(core.repos.nodes.findByPath('/inbox/evil')?.body).toContain('乗っ取り')
    })
  })

  it('1 件が失敗しても残りは取り込み、終了コードは 1', async () => {
    const { src, dir } = setup({
      'bad-kind.md': '---\nkind: nosuchkind\n---\n# x\n',
      'Same.md': '# one\n',
      'same.md': '# two\n',
      'ok.md': '# ok\n\n本文。\n',
    })
    const out: string[] = []
    const code = await runCli(['import', src, '--config', join(dir, 'synapstor.config.json')], { out: (l) => out.push(l), err: (l) => out.push(l) })
    expect(code).toBe(1)
    const text = out.join('\n')
    expect(text).toMatch(/作成 2 \/ 更新 0 \/ 変更なし 0 \/ 飛ばし 0 \/ 失敗 2/)
    expect(text).toContain('同じパス')
  })

  it('--dry-run は書かない', async () => {
    const { config, src } = setup({ 'a.md': '# A\n' })
    const report = await importMarkdown(config, { dir: src, dryRun: true })
    expect(report.counts.created).toBe(1)
    withCoreOf(config, (core) => expect(core.repos.nodes.findByPath('/a')).toBeNull())
  })

  it('フォルダが無ければ案内する', async () => {
    const { config } = setup({})
    await expect(importMarkdown(config, { dir: '/no/such/dir' })).rejects.toThrow(/ありません/)
  })
})

describe('共有（export bundle|md と import <file>）', () => {
  function project(name: string) {
    const dir = tempDir()
    const { config } = initProject({ dir, humanName: name })
    const cli = async (...args: string[]) => {
      const out: string[] = []
      const code = await runCli([...args, '--config', join(dir, 'synapstor.config.json')], { out: (l) => out.push(l), err: (l) => out.push(l) })
      return { code, text: out.join('\n') }
    }
    return { dir, config, cli }
  }

  it('送り手の export bundle を受け手が --dry-run → 取り込み。2 回目は飛ばす', async () => {
    const a = project('taro')
    const src = join(a.dir, 'docs')
    writeTree(src, { 'foo/a.md': '# A\n\n[B](/foo/b) を見る。\n', 'foo/b.md': '---\ntags: [state:todo, area:x]\n---\n# B\n\n本文\n' })
    expect((await a.cli('import', src)).code).toBe(0)
    const out = join(a.dir, 'foo.synapstor.zip')
    const exported = await a.cli('export', 'bundle', '--prefix', '/foo', '--by', 'たろう', '-o', out)
    expect(exported.code).toBe(0)
    expect(exported.text).toContain('ノード 2 件')
    // 上書きしない
    expect((await a.cli('export', 'bundle', '--prefix', '/foo', '-o', out)).text).toContain('既にあります')

    const b = project('hanako')
    const plan = await b.cli('import', out, '--prefix', '/shared/taro', '--dry-run')
    expect(plan.code).toBe(0)
    expect(plan.text).toMatch(/作成 2 \/ 更新 0/)
    expect(plan.text).toContain('送り手の表示名: たろう')
    withCoreOf(b.config, (core) => expect(core.repos.nodes.findByPath('/shared/taro/foo/a')).toBeNull())

    expect((await b.cli('import', out, '--prefix', '/shared/taro')).code).toBe(0)
    withCoreOf(b.config, (core) => {
      const node = core.repos.nodes.findByPath('/shared/taro/foo/a')!
      expect(node.body).toContain('[B](/shared/taro/foo/b)')
      expect(node.status).toBe('draft')
      expect(node.author).toBe('human:hanako')
      expect(core.repos.nodes.findByPath('/shared/taro/foo/b')!.tags).toEqual(['area:x', 'source:import'])
    })
    expect((await b.cli('import', out, '--prefix', '/shared/taro')).text).toMatch(/作成 0 .*飛ばし 2/)
  })

  it('export bundle --dir で git に置く木を書き、受け手は import <フォルダ> で取り込む。変更が無ければ何も書かない', async () => {
    const a = project('taro')
    const src = join(a.dir, 'docs')
    writeTree(src, { 'foo/a.md': '# A\n\n[B](/foo/b) を見る。\n', 'foo/b.md': '# B\n\n本文\n' })
    await a.cli('import', src)
    const tree = join(a.dir, 'repo', 'shared', 'taro')
    const first = await a.cli('export', 'bundle', '--prefix', '/foo', '--by', 'たろう', '--dir', tree)
    expect(first.code).toBe(0)
    expect(first.text).toContain('git add・commit・push は手で')
    expect(readFileSync(join(tree, 'nodes', 'foo', 'a.md'), 'utf8')).toContain('[B](/foo/b)')
    expect((await a.cli('export', 'bundle', '--prefix', '/foo', '--by', 'たろう', '--dir', tree)).text).toContain('変更はありません')
    expect((await a.cli('export', 'bundle', '--prefix', '/foo', '--dir', tree, '-o', 'x.zip')).text).toContain('一緒に使えません')

    const b = project('hanako')
    const plan = await b.cli('import', tree, '--dry-run')
    expect(plan.code).toBe(0)
    expect(plan.text).toContain('共有の取り込み')
    expect(plan.text).toContain('送り手の表示名: たろう')
    expect(plan.text).toMatch(/作成 2 \/ 更新 0/)
    expect((await b.cli('import', tree, '--prefix', '/shared/taro')).code).toBe(0)
    withCoreOf(b.config, (core) => {
      const node = core.repos.nodes.findByPath('/shared/taro/foo/a')!
      expect(node.body).toContain('[B](/shared/taro/foo/b)')
      expect(node.status).toBe('draft')
      expect(node.tags).toContain('source:import')
    })
    expect((await b.cli('import', tree, '--prefix', '/shared/taro', '--conflict', 'update')).text).toMatch(/作成 0 \/ 更新 0 \/ 変更なし 2/)
  })

  it('export md は 1 件。.md の取り込みは --conflict rename で別名に', async () => {
    const a = project('taro')
    const src = join(a.dir, 'docs')
    writeTree(src, { 'note.md': '# Note\n\n本文\n' })
    await a.cli('import', src)
    const id = withCoreOf(a.config, (core) => core.repos.nodes.findByPath('/note')!.id)
    const out = join(a.dir, 'note.md')
    expect((await a.cli('export', 'md', '--id', id, '-o', out)).code).toBe(0)
    expect(readFileSync(out, 'utf8')).toMatch(/^---\nid: /)
    expect((await a.cli('export', 'md', '--prefix', '/x')).text).toContain('--id を 1 つ')

    const renamed = await a.cli('import', out, '--conflict', 'rename')
    expect(renamed.text).toContain('→ /note-2')
    expect((await a.cli('import', join(a.dir, 'nothing.zip'))).text).toContain('ありません')
    expect((await a.cli('import', out, '--conflict', 'merge')).text).toContain('skip / rename / update')
  })

  it('取り込み先の既定は送り手の表示名から /shared/<名前>。--prefix / で付けない', async () => {
    const a = project('taro')
    const src = join(a.dir, 'docs')
    writeTree(src, { 'foo/a.md': '# A\n' })
    await a.cli('import', src)
    const out = join(a.dir, 'foo.synapstor.zip')
    await a.cli('export', 'bundle', '--prefix', '/foo', '--by', 'Taro Yamada', '-o', out)

    const b = project('hanako')
    const plan = await b.cli('import', out, '--dry-run')
    expect(plan.text).toContain('取り込み先: /shared/taro-yamada')
    expect(plan.text).toContain('→ /shared/taro-yamada/foo/a')
    expect((await b.cli('import', out, '--prefix', '/', '--dry-run')).text).toContain('→ /foo/a')
  })

  it('--shared でフォルダの .md を共有の取り込みで扱う。付けずに共有らしい .md があれば --shared を勧める', async () => {
    const b = project('hanako')
    const received = join(b.dir, 'received')
    const shared = '---\nid: "01HZY0000000000000000000AA"\npath: "/tasks/fix"\nkind: "task"\ntldr: "相手の作業"\ntags: ["state:doing","area:x"]\nrev: 3\n---\n\n本文\n'
    writeTree(received, { 'tasks/fix.md': shared, 'plain/note.md': '# メモ\n' })

    const warned = await b.cli('import', received, '--dry-run')
    expect(warned.text).toContain('共有で受け取ったらしい .md が 1 件')
    expect(warned.text).toContain('--shared')

    const done = await b.cli('import', received, '--shared', '--prefix', '/shared/bob')
    expect(done.code).toBe(0)
    withCoreOf(b.config, (core) => {
      const task = core.repos.nodes.findByPath('/shared/bob/tasks/fix')!
      expect(task.tags).toEqual(['area:x', 'source:import'])
      expect(task.status).toBe('draft')
      expect(core.repos.importOrigins.isImported(task.id)).toBe(true)
      // frontmatter の無い .md はフォルダの中の相対パスから
      expect(core.repos.nodes.findByPath('/shared/bob/plain/note')).not.toBeNull()
    })
    // ミラー（author 付き）は共有らしいとはみなさない
    const mirrorLike = join(b.dir, 'mirror-like')
    writeTree(mirrorLike, { 'a.md': '---\nid: "01HZY0000000000000000000AB"\npath: "/a"\nauthor: "human:hanako"\nrev: 2\n---\n\nx\n' })
    expect((await b.cli('import', mirrorLike, '--dry-run')).text).not.toContain('共有で受け取ったらしい')
  })
})
