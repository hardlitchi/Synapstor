import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { parseActor } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'

import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { SynapstorCore } from '../service/core.js'
import { ManualClock } from '../util/clock.js'
import { fetchPulls } from './adapters.js'
import { forgeForRepoKey, ForgeConfigError, parseForgeConfigs, pullUrl, type ForgeConfig } from './config.js'
import { isPublicAddress, safeGetJson, type SafeGet, type SafeGetOptions } from './http.js'

/**
 * フォージの写し（decisions §29 の第 2 段、0015_forge.sql）:
 *   設定ファイルの検査、外への GET の締めつけ（SSRF・リダイレクト・大きさ）、
 *   GitHub / GitLab / Forgejo の応答を同じ形にすること、他人が書ける文字列を信じないこと、
 *   repos に入れたリポジトリだけを読むこと、失敗の文面に応答やトークンを入れないこと。
 */

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code.laptop')
const TOKEN = 'ghp_secretsecretsecret'

const github: ForgeConfig = parseForgeConfigs([{ type: 'github', url: 'https://github.com', token: TOKEN }])[0]!

/** URL ごとに決めた応答を返す偽の GET。呼ばれた URL とヘッダを覚える。 */
function fakeGet(routes: Record<string, unknown | { status: number; body?: unknown }>) {
  const calls: Array<{ url: string; options: SafeGetOptions }> = []
  const get: SafeGet = async (url, options) => {
    calls.push({ url, options })
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix))
    if (!hit) return { status: 404, body: null }
    const value = hit[1]
    if (typeof value === 'object' && value !== null && 'status' in value) return { status: (value as { status: number }).status, body: (value as { body?: unknown }).body ?? null }
    return { status: 200, body: value }
  }
  return { get, calls }
}

const ghPull = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  state: 'open',
  draft: false,
  title: `PR ${number}`,
  updated_at: '2026-10-29T09:00:00Z',
  head: { ref: `feat/${number}`, sha: `abcdef${number}`.padEnd(40, '0') },
  base: { ref: 'main' },
  user: { login: 'someone' },
  html_url: 'https://evil.example/phish',
  ...extra,
})

describe('フォージの設定', () => {
  it('type から API の URL を決め、id とホストの重なりや http・認証情報入りの URL を断る', () => {
    const configs = parseForgeConfigs([
      { type: 'github', url: 'https://github.com', token: 't1' },
      { id: 'ghe', type: 'github', url: 'https://ghe.example.com/', token: 't2' },
      { type: 'gitlab', url: 'https://gitlab.com', token: 't3' },
      { type: 'forgejo', url: 'http://192.168.1.5:3000', token: 't4', allow_private: true },
    ])
    expect(configs.map((c) => c.apiUrl)).toEqual(['https://api.github.com', 'https://ghe.example.com/api/v3', 'https://gitlab.com/api/v4', 'http://192.168.1.5:3000/api/v1'])
    expect(configs.map((c) => c.host)).toEqual(['github.com', 'ghe.example.com', 'gitlab.com', '192.168.1.5'])

    expect(() => parseForgeConfigs({})).toThrow(ForgeConfigError)
    expect(() => parseForgeConfigs([{ type: 'bitbucket', url: 'https://x', token: 't' }])).toThrow(/type/)
    expect(() => parseForgeConfigs([{ type: 'forgejo', url: 'http://git.example.com', token: 't' }])).toThrow(/https/)
    expect(() => parseForgeConfigs([{ type: 'github', url: 'https://user:pw@github.com', token: 't' }])).toThrow(/認証情報/)
    expect(() => parseForgeConfigs([{ type: 'github', url: 'https://github.com' }])).toThrow(/token/)
    expect(() =>
      parseForgeConfigs([
        { type: 'github', url: 'https://github.com', token: 't' },
        { id: 'other', type: 'github', url: 'https://github.com', token: 't' },
      ]),
    ).toThrow(/同じホスト/)
    // エラー文にトークンを写さない
    try {
      parseForgeConfigs([{ type: 'github', url: 'not a url', token: TOKEN }])
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN)
    }
  })

  it('repo_key からフォージとパスを引き、リンクは設定のベース URL から組み立てる', () => {
    const [gh, gl] = parseForgeConfigs([
      { type: 'github', url: 'https://github.com', token: 't' },
      { type: 'gitlab', url: 'https://gitlab.com', token: 't' },
    ])
    expect(forgeForRepoKey([gh!, gl!], 'github.com/o/r')).toMatchObject({ path: 'o/r' })
    // GitHub は owner/repo の 2 段だけ。GitLab は入れ子のグループを許す
    expect(forgeForRepoKey([gh!, gl!], 'github.com/o/r/x')).toBeNull()
    expect(forgeForRepoKey([gh!, gl!], 'gitlab.com/g/sub/r')).toMatchObject({ path: 'g/sub/r' })
    expect(forgeForRepoKey([gh!, gl!], 'git.example.com/o/r')).toBeNull()
    expect(pullUrl(gh!, 'o/r', 3)).toBe('https://github.com/o/r/pull/3')
    expect(pullUrl(gl!, 'g/sub/r', 3)).toBe('https://gitlab.com/g/sub/r/-/merge_requests/3')
  })
})

describe('外への GET', () => {
  let server: Server | null = null
  afterEach(async () => {
    if (server) await new Promise((resolve) => server!.close(resolve))
    server = null
  })
  async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
    server = createServer(handler)
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it('公開のアドレスかを見分ける', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPublicAddress(ip), ip).toBe(false)
    }
    for (const ip of ['140.82.112.3', '8.8.8.8', '2606:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true)
  })

  it('allowPrivate でなければ http・プライベートなアドレスへつながない', async () => {
    const base = await listen((_req, res) => res.end('[]'))
    await expect(safeGetJson(`${base}/x`, { headers: {}, allowPrivate: false })).rejects.toThrow(/https/)
    await expect(safeGetJson('https://127.0.0.1:1/x', { headers: {}, allowPrivate: false })).rejects.toThrow(/プライベート/)
    await expect(safeGetJson(`${base}/x`, { headers: {}, allowPrivate: true })).resolves.toEqual({ status: 200, body: [] })
  })

  it('リダイレクトを追わず、大きすぎる応答を切り、JSON でない本文を返さない', async () => {
    const base = await listen((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' })
        return res.end()
      }
      if (req.url === '/big') return res.end('x'.repeat(2048))
      res.writeHead(500)
      res.end(`<html>token=${TOKEN}</html>`)
    })
    await expect(safeGetJson(`${base}/redirect`, { headers: {}, allowPrivate: true })).rejects.toThrow(/リダイレクト/)
    await expect(safeGetJson(`${base}/big`, { headers: {}, allowPrivate: true, maxBytes: 1024 })).rejects.toThrow(/大きすぎ/)
    const html = await safeGetJson(`${base}/err`, { headers: {}, allowPrivate: true })
    expect(html).toEqual({ status: 500, body: null })
  })
})

describe('フォージの応答を写す', () => {
  it('GitHub: 開いた PR と最近閉じた PR を写し、CI を check-runs からまとめる。html_url は使わない', async () => {
    const api = 'https://api.github.com/repos/o/r'
    const { get, calls } = fakeGet({
      [`${api}/pulls?state=open`]: [ghPull(1), ghPull(2, { draft: true }), { number: 'x', title: 'bad' }],
      [`${api}/pulls?state=closed`]: [ghPull(3, { state: 'closed', merged_at: '2026-10-28T00:00:00Z' }), ghPull(4, { state: 'closed', merged_at: null })],
      [`${api}/commits/abcdef1`]: { check_runs: [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }] },
      [`${api}/commits/abcdef2`]: { check_runs: [{ status: 'in_progress', conclusion: null }] },
    })
    const result = await fetchPulls(get, github, 'o/r')
    expect(result.open.map((p) => [p.number, p.draft, p.ci, p.source_branch])).toEqual([
      [1, false, 'failure', 'feat/1'],
      [2, true, 'pending', 'feat/2'],
    ])
    expect(result.closed.map((p) => [p.number, p.state])).toEqual([
      [3, 'merged'],
      [4, 'closed'],
    ])
    expect(JSON.stringify(result)).not.toContain('evil.example')
    expect(calls[0]!.options.headers.authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('他人が書ける文字列を信じない: 制御文字・bidi を落とし、git で使えないブランチ名は捨てる', async () => {
    const api = 'https://api.github.com/repos/o/r'
    const { get } = fakeGet({
      [`${api}/pulls?state=open`]: [ghPull(1, { title: 'fix‮\u0007 me', head: { ref: 'bad branch..', sha: 'zz' }, user: { login: 'a\nb' } })],
      [`${api}/pulls?state=closed`]: [],
    })
    const [pull] = (await fetchPulls(get, github, 'o/r')).open
    expect(pull).toMatchObject({ title: 'fix me', source_branch: null, head_sha: null, author: 'a b', ci: null })
  })

  it('GitLab と Forgejo の形も同じにそろえる', async () => {
    const [gl, fj] = parseForgeConfigs([
      { type: 'gitlab', url: 'https://gitlab.com', token: 'gl' },
      { type: 'forgejo', url: 'https://git.example.com', token: 'fj' },
    ])
    const project = 'https://gitlab.com/api/v4/projects/g%2Fsub%2Fr'
    const gitlab = fakeGet({
      [`${project}/merge_requests?state=opened`]: [{ iid: 7, state: 'opened', draft: true, title: 'MR', updated_at: '2026-10-29T09:00:00Z', source_branch: 'feat/a', target_branch: 'main', sha: 'abcdef1234', author: { username: 'u' } }],
      [`${project}/merge_requests?state=all`]: [{ iid: 6, state: 'merged', title: 'old', updated_at: '2026-10-20T09:00:00Z', source_branch: 'feat/b', target_branch: 'main', sha: 'abcdef9999' }],
      [`${project}/pipelines?sha=abcdef1234`]: [{ status: 'failed' }],
    })
    const glResult = await fetchPulls(gitlab.get, gl!, 'g/sub/r')
    expect(glResult.open).toMatchObject([{ number: 7, draft: true, ci: 'failure', source_branch: 'feat/a' }])
    expect(glResult.closed).toMatchObject([{ number: 6, state: 'merged' }])

    const repo = 'https://git.example.com/api/v1/repos/o/r'
    const forgejo = fakeGet({
      [`${repo}/pulls?state=open`]: [ghPull(9, { title: 'WIP: まだ', draft: undefined })],
      [`${repo}/pulls?state=closed`]: [ghPull(8, { state: 'closed', merged: true })],
      [`${repo}/commits/abcdef9`]: { state: 'success', total_count: 1 },
    })
    const fjResult = await fetchPulls(forgejo.get, fj!, 'o/r')
    expect(fjResult.open).toMatchObject([{ number: 9, draft: true, ci: 'success' }])
    expect(fjResult.closed).toMatchObject([{ number: 8, state: 'merged' }])
    expect(forgejo.calls[0]!.options.headers.authorization).toBe('token fj')
  })

  it('断られたときは短い日本語にする（応答の本文を出さない）', async () => {
    const { get } = fakeGet({ 'https://api.github.com/': { status: 401, body: { message: `bad ${TOKEN}` } } })
    await expect(fetchPulls(get, github, 'o/r')).rejects.toThrow(/トークンが断られました/)
  })
})

describe('取り込みとリポジトリの一覧', () => {
  function setup(routes: Parameters<typeof fakeGet>[0]) {
    const clock = new ManualClock()
    const repos = openSqliteRepositories(':memory:')
    const fake = fakeGet(routes)
    const core = new SynapstorCore({ repos, clock, rateLimit: false, forges: [github], forgeGet: fake.get })
    return { core, repos, clock, calls: fake.calls }
  }
  const api = 'https://api.github.com/repos/example'

  it('repos に入れたリポジトリだけを読み、作業コピーのブランチに PR を結び付ける', async () => {
    const { core, calls } = setup({
      [`${api}/widget/pulls?state=open`]: [ghPull(1, { head: { ref: 'feat/x', sha: 'abcdef1' } })],
      [`${api}/widget/pulls?state=closed`]: [],
      [`${api}/widget/commits/abcdef1`]: { check_runs: [{ status: 'completed', conclusion: 'failure' }] },
      [`${api}/remote/pulls?state=open`]: [ghPull(5)],
      [`${api}/remote/pulls?state=closed`]: [],
    })
    core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', repos: ['github.com/example/widget'], body: '# x\n' })
    core.createNode(human, { path: '/projects/remote', kind: 'project', tldr: 'x', repos: ['github.com/example/remote'], body: '# x\n' })
    // repos に無いリポジトリの作業コピーは、報告があってもフォージへ読みに行かない
    core.reportStatus(agent, { target: 'session', action: 'start', title: 'x', host: 'laptop', project: 'github.com/example/widget', worktree_id: 'a'.repeat(32), worktree_label: 'widget', git_branch: 'feat/x' })
    core.reportStatus(agent, { target: 'session', action: 'start', title: 'y', host: 'laptop', worktree_id: 'b'.repeat(32), worktree_label: 'other', git_branch: 'main' }, { source: 'hook' })

    expect(await core.forge.syncAll()).toEqual({ repos: 2, failed: 0 })
    expect(calls.every((c) => c.url.startsWith(`${api}/widget/`) || c.url.startsWith(`${api}/remote/`))).toBe(true)

    const list = core.listWorktrees(human)
    expect(list.forge_configured).toBe(true)
    const widget = list.repos.find((r) => r.repo_key === 'github.com/example/widget')!
    expect(widget.forge).toMatchObject({ id: 'github', label: 'GitHub', error: null })
    expect(widget.pulls?.map((p) => [p.number, p.ci, p.url])).toEqual([[1, 'failure', 'https://github.com/example/widget/pull/1']])
    expect(widget.worktrees[0]!.pull?.number).toBe(1)
    // 作業コピーの無いリポジトリは remote_only に（開いている PR があるときだけ）
    expect(list.remote_only?.map((r) => r.repo_key)).toEqual(['github.com/example/remote'])
    expect(core.dashboardSummary(human).failing_pulls).toBe(1)
  })

  it('作業コピーの無いリポジトリは、読めなかったら PR が無くても理由つきで出し、読めて PR が無ければ出さない', async () => {
    const routes: Record<string, unknown> = {
      [`${api}/widget/pulls?state=open`]: { status: 403, body: { message: TOKEN } },
      [`${api}/widget/pulls?state=closed`]: { status: 403, body: { message: TOKEN } },
    }
    const { core, clock } = setup(routes)
    core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', repos: ['github.com/example/widget'], body: '# x\n' })
    await core.forge.syncAll()
    const refused = core.listWorktrees(human)
    expect(refused.repos).toEqual([])
    expect(refused.remote_only).toEqual([
      expect.objectContaining({ repo_key: 'github.com/example/widget', pulls: [], forge: expect.objectContaining({ error: expect.stringMatching(/トークンが断られました/) }) }),
    ])
    expect(JSON.stringify(refused)).not.toContain(TOKEN)

    // トークンを直して読めるようになり、PR が無ければ静かになる
    clock.advance(60_000)
    routes[`${api}/widget/pulls?state=open`] = []
    routes[`${api}/widget/pulls?state=closed`] = []
    await core.forge.syncAll()
    expect(core.listWorktrees(human).remote_only).toEqual([])
  })

  it('開いた一覧から消えた PR は閉じ、失敗したら最後に読めた時刻を残して理由を出す（トークンは出さない）', async () => {
    const routes: Record<string, unknown> = {
      [`${api}/widget/pulls?state=open`]: [ghPull(1), ghPull(2)],
      [`${api}/widget/pulls?state=closed`]: [],
    }
    const { core, clock, repos } = setup(routes)
    core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', repos: ['github.com/example/widget'], body: '# x\n' })
    await core.forge.syncAll()
    const firstAt = clock.now().toISOString()

    clock.advance(60_000)
    routes[`${api}/widget/pulls?state=open`] = [ghPull(2)]
    await core.forge.syncAll()
    expect(repos.forge.listPulls(['github.com/example/widget'], '2000-01-01').map((p) => [p.number, p.state])).toEqual([
      [2, 'open'],
      [1, 'closed'],
    ])
    const secondAt = clock.now().toISOString()

    clock.advance(60_000)
    routes[`${api}/widget/pulls?state=open`] = { status: 403, body: { message: TOKEN } }
    expect(await core.forge.syncAll()).toEqual({ repos: 1, failed: 1 })
    const [status] = repos.forge.listRepoStatus(['github.com/example/widget'])
    expect(status).toMatchObject({ fetched_at: secondAt, error: expect.stringMatching(/トークンが断られました/) })
    expect(JSON.stringify(core.listWorktrees(human))).not.toContain(TOKEN)
    expect(firstAt).not.toBe(secondAt)
  })

  it('フォージを設定していなければ読みに行かず、一覧にもそう返す', async () => {
    const repos = openSqliteRepositories(':memory:')
    const core = new SynapstorCore({ repos, clock: new ManualClock(), rateLimit: false })
    expect(core.forge.configured).toBe(false)
    expect(await core.forge.syncAll()).toEqual({ repos: 0, failed: 0 })
    expect(core.listWorktrees(human)).toMatchObject({ forge_configured: false, remote_only: [] })
  })

  it('写しは消せない', async () => {
    const { core, repos } = setup({ [`${api}/widget/pulls`]: [ghPull(1)] })
    core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', repos: ['github.com/example/widget'], body: '# x\n' })
    await core.forge.syncAll()
    expect(() => repos.db.prepare('DELETE FROM forge_pulls').run()).toThrow(/削除できません/)
  })
})
