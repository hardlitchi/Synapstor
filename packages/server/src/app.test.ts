import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ManualClock, openSqliteRepositories, openSynapstorCore, SynapstorCore } from '@synapstor/core'
import { parseActor } from '@synapstor/shared'
import type { ApiErrorResponse, BriefResponse, DashboardSummary, DesignsResponse, HealthResponse, ListWorktreesResponse, GraphResponse, ListProposalsResponse, LookupNodesResponse, MergePreviewResponse, MutationResult, PinsResponse, NodeUsageResponse, UsageResponse, ReviewResult, TreeResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type AppConfig, type SynapstorApp } from './app.js'
import { issueApiToken, sha256, vendorFromToken } from './auth.js'
import type { CreateMcpServer } from './mcp-bridge.js'

const BASE = 'http://127.0.0.1:7777'
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function setup(config: Partial<AppConfig> = {}, createMcpServer?: CreateMcpServer) {
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null, eventsPollMs: 20, ...config }, createMcpServer })
  cleanups.push(() => synapstor.close())
  const agentToken = issueApiToken(core, { actor: 'agent:gemini-cli', label: 'gemini' }).token
  const humanToken = issueApiToken(core, { actor: 'human:synaps' }).token
  return { core, synapstor, agentToken, humanToken, request: requester(synapstor) }
}

function requester(synapstor: SynapstorApp) {
  return (path: string, init: { method?: string; token?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...init.headers }
    if (init.token) headers.authorization = `Bearer ${init.token}`
    if (init.cookie) {
      headers.cookie = init.cookie
      // 画面からの書き込みは Origin が付く
      if (init.method && init.method !== 'GET') headers.origin ??= BASE
    }
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    return synapstor.app.request(`${BASE}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  }
}

async function login(synapstor: SynapstorApp): Promise<string> {
  const { url } = synapstor.issueLoginUrl(BASE)
  const res = await synapstor.app.request(url)
  expect(res.status).toBe(302)
  const setCookie = res.headers.get('set-cookie') ?? ''
  expect(setCookie).toContain('HttpOnly')
  expect(setCookie).toContain('SameSite=Strict')
  return setCookie.split(';')[0]!
}

const SPEC = { path: '/architecture/auth', kind: 'spec', tldr: '認証の方針', body: '# 認証\n\n## 流れ\n\nPKCE を必須にする。\n' }

describe('認証', () => {
  it('トークンなしは 401（ApiErrorResponse）', async () => {
    const { request } = setup()
    const res = await request('/api/nodes')
    expect(res.status).toBe(401)
    const body = (await res.json()) as ApiErrorResponse
    expect(body.error.code).toBe('UNAUTHENTICATED')
    expect(body.error.hint).toBeTruthy()
  })

  it('不正なトークン・取り消したトークンは 401', async () => {
    const { request, core, agentToken } = setup()
    expect((await request('/api/nodes', { token: 'syn_not-a-real-token' })).status).toBe(401)
    expect((await request('/api/nodes', { token: agentToken })).status).toBe(200)
    const record = core.repos.tokens.list().find((t) => t.actor === 'agent:gemini-cli')!
    core.repos.tokens.revoke(record.id, new Date().toISOString())
    expect((await request('/api/nodes', { token: agentToken })).status).toBe(401)
  })

  it('DB にはトークンのハッシュだけが残る', () => {
    const { core, agentToken } = setup()
    const stored = core.repos.tokens.list().map((t) => t.token_sha256)
    expect(stored).not.toContain(agentToken)
    expect(stored.every((hash) => /^[0-9a-f]{64}$/.test(hash))).toBe(true)
  })

  it('ログイン URL は 1 回限りで、Cookie は human:<humanName> になる', async () => {
    const { synapstor, request } = setup()
    const { url } = synapstor.issueLoginUrl(BASE)
    const first = await synapstor.app.request(url)
    expect(first.status).toBe(302)
    const second = await synapstor.app.request(url)
    expect(second.status).toBe(401)
    const cookie = first.headers.get('set-cookie')!.split(';')[0]!
    const me = await request('/api/auth/me', { cookie })
    expect(await me.json()).toEqual({
      actor: 'human:synaps',
      role: 'human',
      via: 'cookie',
      display_name: 'synaps',
      user_role: 'owner',
      is_owner: true,
      sponsor: 'human:synaps',
      scope: 'full',
    })
  })

  it('ログイン URL は 10 分で切れる', async () => {
    const clock = new ManualClock()
    const core = new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock, rateLimit: false })
    const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null } })
    cleanups.push(() => synapstor.close())
    const { url } = synapstor.issueLoginUrl(BASE)
    clock.advance(10 * 60 * 1000 + 1)
    expect((await synapstor.app.request(url)).status).toBe(401)
  })

  it('ログアウトした Cookie は使えない（セッションの行ごと消える）', async () => {
    const { synapstor, request, core } = setup()
    const cookie = await login(synapstor)
    const hash = sha256(cookie.slice(cookie.indexOf('=') + 1))
    expect(core.repos.tokens.findWebSession(hash, new Date(0).toISOString())).not.toBeNull()
    expect((await request('/api/auth/logout', { method: 'POST', cookie })).status).toBe(204)
    expect((await request('/api/nodes', { cookie })).status).toBe(401)
    // 期限をずらすだけでなく行が無いこと（時計が戻っても生き返らない）
    expect(core.repos.tokens.findWebSession(hash, new Date(0).toISOString())).toBeNull()
  })

  describe('認証の失敗の回数制限', () => {
    const from = (ip: string) => ({ incoming: { socket: { remoteAddress: ip } } })
    const remote = (synapstor: SynapstorApp, ip: string, path: string, headers: Record<string, string> = {}) =>
      synapstor.app.request(`${BASE}${path}`, { headers }, from(ip))

    it('無効なトークンを 30 回見せた接続元でも、正しいトークンは通る。無効なものだけ 429', async () => {
      const { synapstor, agentToken, core } = setup()
      for (let i = 0; i < 30; i++) expect((await remote(synapstor, '198.51.100.40', '/api/nodes', { authorization: 'Bearer syn_bad' })).status).toBe(401)
      const blocked = await remote(synapstor, '198.51.100.40', '/api/nodes', { authorization: 'Bearer syn_bad' })
      expect(blocked.status).toBe(429)
      expect(((await blocked.json()) as ApiErrorResponse).error.code).toBe('RATE_LIMITED')
      expect((await remote(synapstor, '198.51.100.40', '/api/nodes', { authorization: `Bearer ${agentToken}` })).status).toBe(200)
      // 止めたことの記録は IP ごとに間引く（総当たりの 1 回ごとに行を足さない）
      for (let i = 0; i < 5; i++) await remote(synapstor, '198.51.100.40', '/api/nodes', { authorization: 'Bearer syn_bad' })
      expect(core.repos.oauth.listEvents({ limit: 100 }).filter((e) => e.kind === 'ratelimit')).toHaveLength(1)
    })

    it('資格情報なしの 401 は数えず、何度でも 429 にならない', async () => {
      const { synapstor } = setup()
      for (let i = 0; i < 40; i++) {
        const res = await remote(synapstor, '198.51.100.41', '/api/auth/me')
        expect(res.status).toBe(401)
        expect(res.headers.get('www-authenticate')).toContain('Bearer')
      }
      // 数えていないので、その後の無効なトークンも最初は 401
      expect((await remote(synapstor, '198.51.100.41', '/api/nodes', { authorization: 'Bearer syn_bad' })).status).toBe(401)
    })

    it('ログアウト済みの Cookie は 401 で消させ、正しい Cookie は失敗の後でも通る', async () => {
      const { synapstor, request } = setup()
      const stale = await login(synapstor)
      await request('/api/auth/logout', { method: 'POST', cookie: stale })
      const res = await remote(synapstor, '198.51.100.42', '/api/auth/me', { cookie: stale })
      expect(res.status).toBe(401)
      expect(res.headers.get('set-cookie')).toMatch(/synapstor_session=;.*Max-Age=0/)
      for (let i = 0; i < 30; i++) await remote(synapstor, '198.51.100.42', '/api/auth/me', { cookie: stale })
      expect((await remote(synapstor, '198.51.100.42', '/api/auth/me', { cookie: stale })).status).toBe(429)
      const fresh = await login(synapstor)
      expect((await remote(synapstor, '198.51.100.42', '/api/auth/me', { cookie: fresh })).status).toBe(200)
    })

    it('Bearer でない Authorization（前段のプロキシの Basic）は資格情報として数えない', async () => {
      const { synapstor } = setup()
      const basic = { authorization: 'Basic dXNlcjpwYXNz' }
      for (let i = 0; i < 40; i++) expect((await remote(synapstor, '198.51.100.45', '/api/auth/me', basic)).status).toBe(401)
      for (let i = 0; i < 40; i++) {
        const res = await synapstor.app.request(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...basic }, body: '{}' }, from('198.51.100.45'))
        expect(res.status).toBe(401)
      }
      // 空の Bearer も見せたことにならない
      for (let i = 0; i < 40; i++) expect((await remote(synapstor, '198.51.100.45', '/api/auth/me', { authorization: 'Bearer ' })).status).toBe(401)
      expect((await remote(synapstor, '198.51.100.45', '/api/nodes', { authorization: 'Bearer syn_bad' })).status).toBe(401)
    })

    it('/mcp も Authorization を見せたときだけ数える', async () => {
      const { synapstor, agentToken } = setup()
      const mcp = (headers: Record<string, string>) =>
        synapstor.app.request(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' }, from('198.51.100.43'))
      for (let i = 0; i < 40; i++) expect((await mcp({})).status).toBe(401)
      for (let i = 0; i < 30; i++) expect((await mcp({ authorization: 'Bearer syn_bad' })).status).toBe(401)
      expect((await mcp({ authorization: 'Bearer syn_bad' })).status).toBe(429)
      expect((await mcp({})).status).toBe(401)
      // 正しいトークンは止めない（fake の MCP が無いので 501 か、それ以外の 401/429 でないこと）
      expect([401, 429]).not.toContain((await mcp({ authorization: `Bearer ${agentToken}` })).status)
    })

    it('ログイン URL の失敗も数え、続けば無効なトークンが 429 になる', async () => {
      const { synapstor } = setup()
      // ログインの入口は別に 1 分 10 回の上限があるので、1 分ずつ空けずに済むよう 10 回だけ
      for (let i = 0; i < 10; i++) expect((await remote(synapstor, '198.51.100.44', `/login?ticket=bad${i}`)).status).toBe(401)
      for (let i = 0; i < 20; i++) expect((await remote(synapstor, '198.51.100.44', '/api/nodes', { authorization: 'Bearer syn_bad' })).status).toBe(401)
      expect((await remote(synapstor, '198.51.100.44', '/api/nodes', { authorization: 'Bearer syn_bad' })).status).toBe(429)
    })
  })

  describe('Web セッションの最長の寿命', () => {
    const DAY = 24 * 60 * 60 * 1000
    function clocked(config: Partial<AppConfig> = {}) {
      const clock = new ManualClock()
      const core = new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock, rateLimit: false })
      const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null, ...config } })
      cleanups.push(() => synapstor.close())
      const signIn = async () => {
        const res = await synapstor.app.request(synapstor.issueLoginUrl(BASE).url)
        const header = res.headers.get('set-cookie')!
        const cookie = header.split(';')[0]!
        return { cookie, header, hash: sha256(cookie.slice(cookie.indexOf('=') + 1)) }
      }
      return { clock, core, synapstor, signIn, request: requester(synapstor) }
    }

    it('既定はログインから 30 日。使い続けても延びず、越えたら 401', async () => {
      const { clock, core, signIn, request } = clocked()
      const start = clock.now().getTime()
      const { cookie, header, hash } = await signIn()
      expect(header).toContain(`Max-Age=${(30 * DAY) / 1000}`)
      for (let day = 0; day < 29; day++) {
        clock.advance(DAY)
        expect((await request('/api/auth/me', { cookie })).status).toBe(200)
      }
      // 使っていても期限はログインから 30 日のまま
      expect(core.repos.tokens.findWebSession(hash, clock.now().toISOString())!.expires_at).toBe(new Date(start + 30 * DAY).toISOString())
      clock.advance(DAY)
      expect((await request('/api/auth/me', { cookie })).status).toBe(401)
    })

    it('0 なら上限なし（使うたびに延びる、以前の動き）', async () => {
      const { clock, signIn, request } = clocked({ sessionMaxAgeMs: 0 })
      const { cookie } = await signIn()
      for (let i = 0; i < 4; i++) {
        clock.advance(20 * DAY)
        expect((await request('/api/auth/me', { cookie })).status).toBe(200)
      }
    })

    it('上限が TTL より短ければ、期限と Cookie の Max-Age をそれに合わせる', async () => {
      const { clock, core, signIn, request } = clocked({ sessionMaxAgeMs: 7 * DAY })
      const start = clock.now().getTime()
      const { cookie, header, hash } = await signIn()
      expect(header).toContain(`Max-Age=${(7 * DAY) / 1000}`)
      clock.advance(2 * DAY)
      expect((await request('/api/auth/me', { cookie })).status).toBe(200)
      expect(core.repos.tokens.findWebSession(hash, clock.now().toISOString())!.expires_at).toBe(new Date(start + 7 * DAY).toISOString())
      clock.advance(5 * DAY)
      expect((await request('/api/auth/me', { cookie })).status).toBe(401)
    })

    it('上限を入れる前に延びた行も、ログインから数えて終わらせ、行も消す', async () => {
      const { clock, core, signIn, request } = clocked({ sessionMaxAgeMs: 7 * DAY })
      const { cookie, hash } = await signIn()
      core.repos.tokens.touchWebSession(hash, clock.now().toISOString(), new Date(clock.now().getTime() + 300 * DAY).toISOString())
      clock.advance(7 * DAY)
      expect((await request('/api/auth/me', { cookie })).status).toBe(401)
      expect(core.repos.tokens.findWebSession(hash, new Date(0).toISOString())).toBeNull()
    })
  })

  it('ほかの端末をログアウト: 今の Cookie は残し、同じ人のほかのセッションだけ消す。Bearer では使えない', async () => {
    const { synapstor, request, core, agentToken, humanToken } = setup()
    const current = await login(synapstor)
    const other = await login(synapstor)
    const third = await login(synapstor)
    expect((await request('/api/auth/sessions/revoke-others', { method: 'POST', token: humanToken })).status).toBe(403)
    expect((await request('/api/auth/sessions/revoke-others', { method: 'POST', token: agentToken })).status).toBe(403)
    const res = await request('/api/auth/sessions/revoke-others', { method: 'POST', cookie: current })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ended: 2 })
    expect((await request('/api/auth/me', { cookie: current })).status).toBe(200)
    expect((await request('/api/auth/me', { cookie: other })).status).toBe(401)
    expect((await request('/api/auth/me', { cookie: third })).status).toBe(401)
    // 接続トークンは Web のログインではないので残る
    expect((await request('/api/nodes', { token: agentToken })).status).toBe(200)
    const event = core.repos.oauth.listEvents({ limit: 20 }).find((e) => e.kind === 'session.revoke_others')!
    expect(event.detail).toBe('sessions ended: 2')
    expect(event.actor).toBe('human:synaps')
  })

  it('想定外の例外は 500 の INTERNAL（ApiErrorResponse の形）で、中身を漏らさない', async () => {
    const { request, agentToken } = setup({}, () => {
      throw new Error('secret detail')
    })
    const res = await request('/mcp', { method: 'POST', token: agentToken, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })
    expect(res.status).toBe(500)
    const body = (await res.json()) as ApiErrorResponse
    expect(body.error.code).toBe('INTERNAL')
    expect(body.error.hint).toBeTruthy()
    expect(JSON.stringify(body)).not.toContain('secret detail')
  })

  it('Cookie での書き込みは Origin が無いと 403', async () => {
    const { synapstor } = setup()
    const cookie = await login(synapstor)
    const res = await synapstor.app.request(`${BASE}/api/nodes`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify(SPEC),
    })
    expect(res.status).toBe(403)
  })

  it('ベンダーはトークンの actor から推す', () => {
    expect(vendorFromToken('agent:gemini-cli', null)).toBe('gemini')
    expect(vendorFromToken('agent:claude-code', null)).toBe('claude')
    expect(vendorFromToken('agent:ag', 'antigravity')).toBe('antigravity')
    expect(vendorFromToken('agent:mybot-1', null)).toBe('mybot')
    expect(vendorFromToken('human:synaps', null)).toBeNull()
  })
})

describe('/healthz', () => {
  it('認証なしで ok を返し、DB が閉じていれば 503', async () => {
    const { request, core } = setup()
    const res = await request('/healthz')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    ;(core.repos as { db?: { close(): void } }).db?.close()
    expect((await request('/healthz')).status).toBe(503)
  })
})

describe('Host / Origin', () => {
  it('許可していない Host は 403', async () => {
    const { synapstor, agentToken } = setup()
    const res = await synapstor.app.request('http://evil.example:7777/api/nodes', { headers: { authorization: `Bearer ${agentToken}` } })
    expect(res.status).toBe(403)
    const body = (await res.json()) as ApiErrorResponse
    expect(body.error.hint).toContain('allowedHosts')
  })

  it('許可していない Origin は 403、許可した Origin は通る', async () => {
    const { request, agentToken } = setup()
    expect((await request('/api/nodes', { token: agentToken, headers: { origin: 'http://evil.example' } })).status).toBe(403)
    expect((await request('/api/nodes', { token: agentToken, headers: { origin: 'null' } })).status).toBe(403)
    expect((await request('/api/nodes', { token: agentToken, headers: { origin: 'http://localhost:5173' } })).status).toBe(200)
  })

  it('allowedHosts に足したホスト名（Tailscale の IP など）は通る', async () => {
    const { synapstor, agentToken } = setup({ allowedHosts: ['100.64.0.5'] })
    const res = await synapstor.app.request('http://100.64.0.5:7777/api/nodes', { headers: { authorization: `Bearer ${agentToken}` } })
    expect(res.status).toBe(200)
  })

  it('/login も Host を確かめる', async () => {
    const { synapstor } = setup()
    const { url } = synapstor.issueLoginUrl(BASE)
    const evil = url.replace('127.0.0.1', 'evil.example')
    expect((await synapstor.app.request(evil)).status).toBe(403)
  })
})

describe('ノード', () => {
  it('作成 → 取得 → 変更、古い base_rev は 409 と衝突の材料', async () => {
    const { request, humanToken } = setup()
    const created = await request('/api/nodes', { method: 'POST', token: humanToken, body: SPEC })
    expect(created.status).toBe(201)
    const result = (await created.json()) as MutationResult
    expect(result.outcome).toBe('applied')
    expect(result.node.author).toBe('human:synaps')
    const id = result.node.id

    const got = await request(`/api/nodes/${id}`, { token: humanToken })
    expect(got.status).toBe(200)
    expect(((await got.json()) as { body: string }).body).toContain('PKCE')

    const mutated = await request(`/api/nodes/${id}/mutations`, {
      method: 'POST',
      token: humanToken,
      body: { base_rev: 1, ops: [{ op: 'append', section: '流れ', text: 'state は 1 回で消費する。' }], tldr: '認証の方針（state）' },
    })
    expect(mutated.status).toBe(200)
    expect(((await mutated.json()) as MutationResult).node.rev).toBe(2)

    const conflict = await request(`/api/nodes/${id}/mutations`, { method: 'POST', token: humanToken, body: { base_rev: 1, title: '別の変更' } })
    expect(conflict.status).toBe(409)
    const body = (await conflict.json()) as ApiErrorResponse
    expect(body.error.code).toBe('REVISION_CONFLICT')
    expect(body.error.conflict).toMatchObject({ base_rev: 1, head_rev: 2 })
    expect(body.error.conflict?.diff_base_to_head).toContain('state は 1 回で消費する。')
  })

  it('本文の author は無視して、トークンの actor を作者にする', async () => {
    const { request, agentToken } = setup()
    const res = await request('/api/nodes', {
      method: 'POST',
      token: agentToken,
      body: { path: '/memory/x', kind: 'memory', tldr: 'メモ', body: 'x', author: 'human:synaps' },
    })
    expect(res.status).toBe(201)
    expect(((await res.json()) as MutationResult).node.author).toBe('agent:gemini-cli')
  })

  it('検証エラーは 400、無い id は 404、ULID 以外の id も 404', async () => {
    const { request, humanToken } = setup()
    const bad = await request('/api/nodes', { method: 'POST', token: humanToken, body: { path: 'no-slash', kind: 'spec' } })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as ApiErrorResponse).error.issues?.length).toBeGreaterThan(0)
    expect((await request('/api/nodes/01ARZ3NDEKTSV4RRFFQ69G5FAV', { token: humanToken })).status).toBe(404)
    expect((await request('/api/nodes/architecture', { token: humanToken })).status).toBe(404)
  })

  it('一覧・版・差分・保管', async () => {
    const { request, humanToken } = setup()
    const id = ((await (await request('/api/nodes', { method: 'POST', token: humanToken, body: SPEC })).json()) as MutationResult).node.id
    await request(`/api/nodes/${id}/mutations`, { method: 'POST', token: humanToken, body: { base_rev: 1, ops: [{ op: 'replace_body', text: '# 認証\n\n新しい本文\n' }], tldr: '新しい方針' } })

    const list = (await (await request('/api/nodes?kind=spec&limit=10', { token: humanToken })).json()) as { items: Array<{ id: string }> }
    expect(list.items.map((item) => item.id)).toContain(id)

    const revisions = (await (await request(`/api/nodes/${id}/revisions`, { token: humanToken })).json()) as { items: Array<{ id: string; rev: number }> }
    expect(revisions.items.map((r) => r.rev).sort()).toEqual([1, 2])

    const revisionId = revisions.items.find((r) => r.rev === 1)!.id
    const revision = await request(`/api/revisions/${revisionId}`, { token: humanToken })
    expect(((await revision.json()) as { revision: { body: string } }).revision.body).toContain('PKCE')

    const diff = (await (await request(`/api/nodes/${id}/diff?from=1`, { token: humanToken })).json()) as { diff: string; to_rev: number }
    expect(diff.to_rev).toBe(2)
    expect(diff.diff).toContain('+新しい本文')
    expect((await request(`/api/nodes/${id}/diff`, { token: humanToken })).status).toBe(400)

    const archived = await request(`/api/nodes/${id}/archive`, { method: 'POST', token: humanToken, body: { base_rev: 2, reason: '不要になった' } })
    expect(archived.status).toBe(200)
    expect(((await archived.json()) as MutationResult).node.status).toBe('archived')
  })

  it('保管の記録（/api/archive-log）と復元（Cookie の人だけ）', async () => {
    const { request, synapstor, humanToken, agentToken } = setup()
    const id = ((await (await request('/api/nodes', { method: 'POST', token: agentToken, body: { path: '/notes/x', kind: 'memory', tldr: 'x', body: 'x' } })).json()) as MutationResult).node.id
    expect((await request(`/api/nodes/${id}/archive`, { method: 'POST', token: agentToken, body: { base_rev: 1, reason: '不要' } })).status).toBe(200)

    const node = (await (await request(`/api/nodes/${id}`, { token: humanToken })).json()) as { archived?: { by: string; reason: string } }
    expect(node.archived).toMatchObject({ by: 'agent:gemini-cli', reason: '不要' })

    const log = (await (await request('/api/archive-log', { token: agentToken })).json()) as { items: Array<{ action: string; revision: { author: string } }> }
    expect(log.items).toMatchObject([{ action: 'archived', revision: { author: 'agent:gemini-cli' } }])

    // エージェントも、人のトークンも戻せない（承認と同じく Web の Cookie だけ）
    expect((await request(`/api/nodes/${id}/restore`, { method: 'POST', token: agentToken, body: { base_rev: 2, reason: '戻す' } })).status).toBe(403)
    expect((await request(`/api/nodes/${id}/restore`, { method: 'POST', token: humanToken, body: { base_rev: 2, reason: '戻す' } })).status).toBe(403)
    const cookie = await login(synapstor)
    const restored = await request(`/api/nodes/${id}/restore`, { method: 'POST', cookie, body: { base_rev: 2, reason: '戻す' } })
    expect(restored.status).toBe(200)
    expect(((await restored.json()) as MutationResult).node).toMatchObject({ status: 'draft', rev: 3 })
  })

  it('完全に消す（/api/nodes/:id/purge）は Cookie の人だけ。消したパスは resolve で理由つきの 404', async () => {
    const { request, synapstor, humanToken, agentToken } = setup()
    const id = ((await (await request('/api/nodes', { method: 'POST', token: agentToken, body: { path: '/notes/p', kind: 'memory', tldr: 'x', body: 'x' } })).json()) as MutationResult).node.id
    expect((await request(`/api/nodes/${id}/archive`, { method: 'POST', token: agentToken, body: { base_rev: 1, reason: '不要' } })).status).toBe(200)
    const resolved = (await (await request('/api/nodes/resolve?path=/notes/p', { token: agentToken })).json()) as { node: { id: string; status: string } }
    expect(resolved.node).toMatchObject({ id, status: 'archived' })

    const body = { confirm_path: '/notes/p', reason: '完全に要らない', base_rev: 2 }
    expect((await request(`/api/nodes/${id}/purge`, { method: 'POST', token: agentToken, body })).status).toBe(403)
    expect((await request(`/api/nodes/${id}/purge`, { method: 'POST', token: humanToken, body })).status).toBe(403)
    const cookie = await login(synapstor)
    const plan = (await (await request(`/api/nodes/${id}/purge`, { method: 'POST', cookie, body: { ...body, dry_run: true } })).json()) as { dry_run: boolean; plan: { revisions: number } }
    expect(plan).toMatchObject({ dry_run: true, plan: { revisions: 2 } })
    const done = await request(`/api/nodes/${id}/purge`, { method: 'POST', cookie, body })
    expect(done.status).toBe(200)
    expect((await request(`/api/nodes/${id}`, { token: humanToken })).status).toBe(404)
    const gone = await request('/api/nodes/resolve?path=/notes/p', { token: agentToken })
    expect(gone.status).toBe(404)
    expect(((await gone.json()) as ApiErrorResponse).error.message).toContain('完全に要らない')
    const log = (await (await request('/api/purge-log', { token: agentToken })).json()) as { items: Array<{ path: string }> }
    expect(log.items).toMatchObject([{ path: '/notes/p' }])
  })

  it('最近の更新（/api/activity）: 認証が要り、groups はカンマ区切り、ノードごとに cursor は 400', async () => {
    const { request, humanToken, agentToken } = setup()
    expect((await request('/api/activity')).status).toBe(401)
    const id = ((await (await request('/api/nodes', { method: 'POST', token: agentToken, body: { path: '/notes/x', kind: 'memory', tldr: 'x', body: 'x' } })).json()) as MutationResult).node.id
    expect((await request(`/api/nodes/${id}/archive`, { method: 'POST', token: agentToken, body: { base_rev: 1, reason: '不要' } })).status).toBe(200)

    const byNode = (await (await request('/api/activity', { token: humanToken })).json()) as { items: Array<{ action: string; node: { id: string; status: string } }> }
    expect(byNode.items).toMatchObject([{ action: 'archived', node: { id, status: 'archived' } }])
    const edits = (await (await request('/api/activity?view=all&groups=edit,lease', { token: humanToken })).json()) as { items: Array<{ action: string }> }
    expect(edits.items.map((item) => item.action)).toEqual(['created'])
    expect((await request('/api/activity?groups=nope', { token: humanToken })).status).toBe(400)
    expect((await request('/api/activity?cursor=x', { token: humanToken })).status).toBe(400)
  })

  it('保護（/api/nodes/:id/protect）: 人の Cookie だけ。エージェント・人のトークンは 403、base_rev が古ければ 409', async () => {
    const { synapstor, request, agentToken, humanToken } = setup()
    // エージェントが作ったメモ（agent_owned）。作成者は承認なしで書き換えられる
    const created = await request('/api/nodes', { method: 'POST', token: agentToken, body: { path: '/notes/user-preferences', kind: 'memory', tldr: '規則', body: 'x' } })
    expect(created.status).toBe(201)
    const id = ((await created.json()) as MutationResult).node.id

    expect((await request(`/api/nodes/${id}/protect`, { method: 'POST', token: agentToken, body: { protected: true, base_rev: 1 } })).status).toBe(403)
    expect((await request(`/api/nodes/${id}/protect`, { method: 'POST', token: humanToken, body: { protected: true, base_rev: 1 } })).status).toBe(403)
    const cookie = await login(synapstor)
    expect((await request(`/api/nodes/${id}/protect`, { method: 'POST', cookie, body: { protected: true, base_rev: 9 } })).status).toBe(409)
    expect((await request(`/api/nodes/${id}/protect`, { method: 'POST', cookie, body: { protected: 'yes', base_rev: 1 } })).status).toBe(400)

    const res = await request(`/api/nodes/${id}/protect`, { method: 'POST', cookie, body: { protected: true, base_rev: 1 } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as MutationResult).node).toMatchObject({ rev: 2, protected: true })
    // 以後は作成者のエージェントの変更も提案になる
    const mutated = await request(`/api/nodes/${id}/mutations`, { method: 'POST', token: agentToken, body: { base_rev: 2, reason: 'r', title: 'a' } })
    expect(((await mutated.json()) as MutationResult).outcome).toBe('proposed')
    // エージェントが mutations に protected を混ぜても外れない
    const sneaky = await request(`/api/nodes/${id}/mutations`, { method: 'POST', token: agentToken, body: { base_rev: 2, reason: 'r', title: 'b', protected: false } })
    const sneakyResult = (await sneaky.json()) as MutationResult
    expect(sneakyResult.outcome).toBe('proposed')
    expect(sneakyResult.node.protected).toBe(true)
  })

  it('つながり（/api/graph）: 起点の周辺と全体、クエリの types は csv、無い起点は 404', async () => {
    const { request, humanToken } = setup()
    const create = async (body: Record<string, unknown>) =>
      ((await (await request('/api/nodes', { method: 'POST', token: humanToken, body })).json()) as MutationResult).node.id
    const b = await create({ path: '/g/b', kind: 'memory', tldr: 'b', body: 'b' })
    const a = await create({ path: '/g/a', kind: 'memory', tldr: 'a', body: '[[g/b]]', refs: [b] })

    const around = (await (await request(`/api/graph?ref=${a}&depth=2&types=link`, { token: humanToken })).json()) as GraphResponse
    expect(around.root).toBe(a)
    expect(around.nodes.map((n) => n.path)).toEqual(['/g/a', '/g/b'])
    expect(around.edges).toEqual([{ src: a, dst: b, type: 'link' }])

    const all = (await (await request('/api/graph', { token: humanToken })).json()) as GraphResponse
    expect(all).toMatchObject({ root: null, total_nodes: 2, truncated: false })
    expect(all.edges).toHaveLength(2)

    expect((await request('/api/graph?ref=/g/zzz', { token: humanToken })).status).toBe(404)
    expect((await request('/api/graph?depth=9', { token: humanToken })).status).toBe(400)
  })

  it('describe schema を返す', async () => {
    const { request, agentToken } = setup()
    const res = await request('/api/schema?kind=spec', { token: agentToken })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { kinds: Array<{ name: string }> }).kinds.map((k) => k.name)).toEqual(['spec'])
  })
})

describe('提案', () => {
  async function proposalFixture() {
    const ctx = setup()
    const { request, humanToken, agentToken } = ctx
    const id = ((await (await request('/api/nodes', { method: 'POST', token: humanToken, body: SPEC })).json()) as MutationResult).node.id
    const proposed = await request(`/api/nodes/${id}/mutations`, {
      method: 'POST',
      token: agentToken,
      body: { base_rev: 1, reason: '補足', ops: [{ op: 'append', section: '流れ', text: 'エージェントの補足。' }], tldr: '認証の方針（補足）' },
    })
    expect(proposed.status).toBe(200)
    const result = (await proposed.json()) as MutationResult
    expect(result.outcome).toBe('proposed')
    return { ...ctx, id, revisionId: result.revision.id }
  }

  it('エージェントのトークンでは承認できない（403）', async () => {
    const { request, agentToken, revisionId } = await proposalFixture()
    const res = await request(`/api/proposals/${revisionId}/approve`, { method: 'POST', token: agentToken, body: {} })
    expect(res.status).toBe(403)
    expect(((await res.json()) as ApiErrorResponse).error.code).toBe('FORBIDDEN')
  })

  it('人のトークンでも Bearer では承認できない（Web のみ）', async () => {
    const { request, humanToken, revisionId } = await proposalFixture()
    expect((await request(`/api/proposals/${revisionId}/approve`, { method: 'POST', token: humanToken, body: {} })).status).toBe(403)
  })

  it('人の Cookie で一覧 → 承認すると反映される', async () => {
    const { synapstor, request, revisionId, id } = await proposalFixture()
    const cookie = await login(synapstor)
    const list = (await (await request('/api/proposals', { cookie })).json()) as ListProposalsResponse
    expect(list.items.map((item) => item.revision.id)).toEqual([revisionId])
    expect(list.items[0]!.stale).toBe(false)

    const res = await request(`/api/proposals/${revisionId}/approve`, { method: 'POST', cookie, body: { comment: 'OK' } })
    expect(res.status).toBe(200)
    const review = (await res.json()) as ReviewResult
    expect(review.outcome).toBe('applied')
    expect(review.node.id).toBe(id)
    expect(review.node.rev).toBe(2)

    const after = (await (await request('/api/proposals', { cookie })).json()) as ListProposalsResponse
    expect(after.items).toEqual([])
  })

  it('土台が古い提案: merge-preview の head_rev を添えて承認すると merged、古い head_rev は 409', async () => {
    const { synapstor, request, humanToken, revisionId, id } = await proposalFixture()
    const direct = await request(`/api/nodes/${id}/mutations`, {
      method: 'POST',
      token: humanToken,
      body: { base_rev: 1, reason: '見出し', ops: [{ op: 'replace_body', text: SPEC.body.replace('# 認証', '# 認証と認可') }], tldr_unchanged_ack: true },
    })
    expect(((await direct.json()) as MutationResult).node.rev).toBe(3)
    const cookie = await login(synapstor)
    const preview = (await (await request(`/api/proposals/${revisionId}/merge-preview`, { cookie })).json()) as MergePreviewResponse
    expect(preview).toMatchObject({ stale: true, mergeable: true, head_rev: 3, base_rev: 1 })
    expect(preview.merged_diff).toContain('+エージェントの補足。')

    const stale = await request(`/api/proposals/${revisionId}/approve`, { method: 'POST', cookie, body: { head_rev: 2 } })
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as ApiErrorResponse).error.code).toBe('REVISION_CONFLICT')

    const res = await request(`/api/proposals/${revisionId}/approve`, { method: 'POST', cookie, body: { head_rev: preview.head_rev } })
    expect(res.status).toBe(200)
    const review = (await res.json()) as ReviewResult
    expect(review).toMatchObject({ outcome: 'merged', node: { rev: 4 }, merged_revision: { rev: 4, state: 'applied' } })
    const merged = (await (await request('/api/proposals?state=merged', { cookie })).json()) as ListProposalsResponse
    expect(merged.items.map((item) => [item.revision.state, item.merged_rev])).toEqual([['merged', 4]])
  })

  it('却下は本文なしでも受ける', async () => {
    const { synapstor, revisionId } = await proposalFixture()
    const cookie = await login(synapstor)
    const res = await synapstor.app.request(`${BASE}/api/proposals/${revisionId}/reject`, { method: 'POST', headers: { cookie, origin: BASE } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as ReviewResult).outcome).toBe('rejected')
  })
})

describe('状況', () => {
  it('ダッシュボードの要約', async () => {
    const { core, request, humanToken } = setup()
    core.createNode({ actor: 'human:synaps', role: 'human' }, { path: '/projects/synapstor', kind: 'project', tldr: '本体', body: '# Synapstor\n' })
    core.reportStatus({ actor: 'agent:gemini-cli', role: 'agent' }, { target: 'session', action: 'start', title: 'M2-E', message: '始めます' }, { vendor: 'gemini' })
    const res = await request('/api/dashboard', { token: humanToken })
    expect(res.status).toBe(200)
    const summary = (await res.json()) as DashboardSummary
    expect(summary.projects.map((p) => p.path)).toEqual(['/projects/synapstor'])
    expect(summary.sessions[0]).toMatchObject({ actor: 'agent:gemini-cli', vendor: 'gemini', liveness: 'working' })
    expect(summary.recent_changes[0]?.kind).toBe('created')

    const sessions = (await (await request('/api/sessions?state=active', { token: humanToken })).json()) as { items: unknown[] }
    expect(sessions.items).toHaveLength(1)
  })

  it('GET /api/worktrees は作業コピーをリポジトリごとに返し、片付け済みは Cookie の人だけ', async () => {
    const { core, request, humanToken } = setup()
    core.reportStatus(
      { actor: 'agent:claude-code.laptop', role: 'agent' },
      { target: 'session', action: 'start', title: 'x', host: 'laptop', worktree_id: 'b'.repeat(32), worktree_label: 'widget', git_branch: 'main', git_dirty: 1 },
    )
    const list = (await (await request('/api/worktrees', { token: humanToken })).json()) as ListWorktreesResponse
    expect(list.repos).toHaveLength(1)
    const id = list.repos[0]!.worktrees[0]!.id
    expect(list.repos[0]!.worktrees[0]).toMatchObject({ label: 'widget', branch: 'main', dirty: 1, host: 'laptop' })
    // Bearer の人（CLI のトークン）からは片付けられない。Web で見て決める操作のため
    expect((await request(`/api/worktrees/${id}/gone`, { token: humanToken, method: 'POST' })).status).toBe(403)
    expect((await request('/api/worktrees/not-an-id/gone', { token: humanToken, method: 'POST' })).status).toBe(403)
  })

  it('POST /api/forge/refresh は人の Web だけ・設定があるときだけ・1 分に 1 回まで', async () => {
    const forgeConfig = { id: 'github', type: 'github' as const, url: 'https://github.com', apiUrl: 'https://api.github.com', host: 'github.com', token: 't', allowPrivate: false }
    const core = openSynapstorCore(':memory:', { rateLimit: false, forges: [forgeConfig], forgeGet: async () => ({ status: 200, body: [] }) })
    const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null, eventsPollMs: 20 } })
    cleanups.push(() => synapstor.close())
    const request = requester(synapstor)
    const humanToken = issueApiToken(core, { actor: 'human:synaps' }).token
    expect((await request('/api/forge/refresh', { token: humanToken, method: 'POST' })).status).toBe(403)
    const cookie = await login(synapstor)
    const first = await request('/api/forge/refresh', { cookie, method: 'POST' })
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ repos: 0, failed: 0 })
    expect((await request('/api/forge/refresh', { cookie, method: 'POST' })).status).toBe(429)

    // 設定が無ければ 400 で案内する
    const plain = setup()
    const plainCookie = await login(plain.synapstor)
    expect((await plain.request('/api/forge/refresh', { cookie: plainCookie, method: 'POST' })).status).toBe(400)
    const list = (await (await plain.request('/api/worktrees', { cookie: plainCookie })).json()) as ListWorktreesResponse
    expect(list.forge_configured).toBe(false)
  })

  it('POST /api/todos/quick でクイックメモが作成できる', async () => {
    const { request, humanToken } = setup()
    const res = await request('/api/todos/quick', {
      token: humanToken,
      method: 'POST',
      body: { text: '新しいタスクメモ', prio: 'p1', for_human: true },
    })
    expect(res.status).toBe(201)
    const outcome = (await res.json()) as MutationResult
    expect(outcome.outcome).toBe('applied')
    expect(outcome.node.title).toBe('新しいタスクメモ')
    expect(outcome.node.tags).toContain('quick-memo')
  })
})

describe('SSE /api/events', () => {
  async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, state: { text: string }, timeoutMs = 2000): Promise<string> {
    const decoder = new TextDecoder()
    const deadline = Date.now() + timeoutMs
    while (!state.text.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for ${needle}; got:\n${state.text}`)
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), deadline - Date.now())),
      ])
      if (chunk.done) {
        if (Date.now() > deadline) continue
        throw new Error('stream closed')
      }
      state.text += decoder.decode(chunk.value, { stream: true })
    }
    return state.text
  }

  it('書き込みの後に change イベントが届き、Last-Event-ID から再送できる', async () => {
    const { request, humanToken } = setup()
    const res = await request('/api/events', { token: humanToken })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    // リバースプロキシ（nginx）に溜めさせない
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    const reader = res.body!.getReader()
    const state = { text: '' }
    await readUntil(reader, 'event: ready', state)

    const created = await request('/api/nodes', { method: 'POST', token: humanToken, body: SPEC })
    const id = ((await created.json()) as MutationResult).node.id
    const text = await readUntil(reader, 'event: change', state)
    expect(text).toContain(id)
    expect(text).toMatch(/id: \d+/)
    await reader.cancel()

    const replay = await request('/api/events', { token: humanToken, headers: { 'last-event-id': '0' } })
    const replayReader = replay.body!.getReader()
    const replayed = await readUntil(replayReader, 'event: change', { text: '' })
    expect(replayed).toContain(id)
    await replayReader.cancel()
  })

  it('ほかの端末をログアウトすると、開いたままの流れも心拍で閉じる（トークンの取り消しも同じ）', async () => {
    const { synapstor, request, core, agentToken } = setup({ heartbeatMs: 20 })
    const current = await login(synapstor)
    const other = await login(synapstor)
    const res = await request('/api/events', { cookie: other })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const state = { text: '' }
    await readUntil(reader, ': ping', state)
    expect((await request('/api/auth/sessions/revoke-others', { method: 'POST', cookie: current })).status).toBe(200)
    await expect(readUntil(reader, 'never-sent', state)).rejects.toThrow('stream closed')

    const bearer = await request('/api/events', { token: agentToken })
    const bearerReader = bearer.body!.getReader()
    const bearerState = { text: '' }
    await readUntil(bearerReader, ': ping', bearerState)
    core.repos.tokens.revoke(core.repos.tokens.list().find((t) => t.actor === 'agent:gemini-cli')!.id, new Date().toISOString())
    await expect(readUntil(bearerReader, 'never-sent', bearerState)).rejects.toThrow('stream closed')
  })

  it('セッションの報告も session イベントで届く', async () => {
    const { core, request, humanToken } = setup()
    const res = await request('/api/events', { token: humanToken })
    const reader = res.body!.getReader()
    const state = { text: '' }
    await readUntil(reader, 'event: ready', state)
    core.reportStatus({ actor: 'agent:gemini-cli', role: 'agent' }, { target: 'session', action: 'start', title: '作業', message: '始めます' })
    const text = await readUntil(reader, 'event: session', state)
    expect(text).toContain('agent:gemini-cli')
    await reader.cancel()
  })

  it('認証なしは 401', async () => {
    const { request } = setup()
    expect((await request('/api/events')).status).toBe(401)
  })
})

describe('/mcp', () => {
  const fakeMcp: CreateMcpServer = (_core, principal, options) => {
    const server = new McpServer({ name: 'fake', version: '0.0.0' })
    server.registerTool('whoami', { description: 'who am i' }, async () => ({
      content: [{ type: 'text', text: `${principal.actor} ${options.vendor ?? '-'}` }],
    }))
    return server
  }

  const rpc = (body: unknown, token?: string) => ({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })

  it('Bearer が無いと 401、Cookie でも 401', async () => {
    const { synapstor } = setup({}, fakeMcp)
    expect((await synapstor.app.request(`${BASE}/mcp`, rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))).status).toBe(401)
    const cookie = await login(synapstor)
    const res = await synapstor.app.request(`${BASE}/mcp`, { ...rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), headers: { ...rpc({}).headers, cookie } })
    expect(res.status).toBe(401)
  })

  it('リクエストごとにトークンの principal でサーバーを作る（ステートレス）', async () => {
    const { synapstor, agentToken } = setup({}, fakeMcp)
    const init = await synapstor.app.request(
      `${BASE}/mcp`,
      rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }, agentToken),
    )
    expect(init.status).toBe(200)
    expect(init.headers.get('mcp-session-id')).toBeNull()

    const call = await synapstor.app.request(`${BASE}/mcp`, rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } }, agentToken))
    expect(call.status).toBe(200)
    const body = (await call.json()) as { result: { content: Array<{ text: string }> } }
    expect(body.result.content[0]!.text).toBe('agent:gemini-cli gemini')
  })

  it('X-Synapstor-Text-Only（1 / 0）がインスタンスの既定より勝ち、読めない値は既定に従う（decisions §54）', async () => {
    const seen: Array<boolean | undefined> = []
    const recording: CreateMcpServer = (core, principal, options) => {
      seen.push(options.textOnly)
      return fakeMcp(core, principal, options)
    }
    const call = (synapstor: SynapstorApp, token: string, flag?: string) =>
      synapstor.app.request(`${BASE}/mcp`, {
        ...rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }, token),
        headers: { ...rpc({}, token).headers, ...(flag !== undefined ? { 'x-synapstor-text-only': flag } : {}) },
      })
    const off = setup({}, recording)
    for (const flag of [undefined, '1', 'true', 'maybe']) expect((await call(off.synapstor, off.agentToken, flag)).status).toBe(200)
    const on = setup({ mcpTextOnly: true }, recording)
    for (const flag of [undefined, '0', 'off']) expect((await call(on.synapstor, on.agentToken, flag)).status).toBe(200)
    expect(seen).toEqual([false, true, true, false, true, false, false])
  })

  it('GET は 405（ステートレス）', async () => {
    const { synapstor, agentToken } = setup({}, fakeMcp)
    const res = await synapstor.app.request(`${BASE}/mcp`, { headers: { authorization: `Bearer ${agentToken}` } })
    expect(res.status).toBe(405)
  })
})

describe('ミラーと Web 配信', () => {
  it('書き込みの後にミラーへ書き出す', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-mirror-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const { synapstor, request, humanToken } = setup({ mirror: { enabled: true, dir }, mirrorDebounceMs: 5 })
    await request('/api/nodes', { method: 'POST', token: humanToken, body: SPEC })
    synapstor.mirror!.flush()
    const file = join(dir, 'architecture', 'auth.md')
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('PKCE')
  })

  it('dist があれば配信し、画面のパスは index.html に落とす', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-web-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Synapstor</title>')
    mkdirSync(join(dir, 'assets'))
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)')
    const { synapstor } = setup({ webDistDir: dir })
    const index = await synapstor.app.request(`${BASE}/`)
    expect(await index.text()).toContain('<title>Synapstor</title>')
    const asset = await synapstor.app.request(`${BASE}/assets/app.js`)
    expect(asset.headers.get('content-type')).toContain('text/javascript')
    const spa = await synapstor.app.request(`${BASE}/nodes/abc`, { headers: { accept: 'text/html' } })
    expect(spa.status).toBe(200)
    expect(await spa.text()).toContain('Synapstor')
    expect((await synapstor.app.request(`${BASE}/assets/missing.js`)).status).toBe(404)
    expect((await synapstor.app.request(`${BASE}/..%2f..%2fetc%2fpasswd`)).status).toBe(404)
  })
})

describe('壊れた本文', () => {
  it('JSON でない本文は 400', async () => {
    const { synapstor, humanToken } = setup()
    const res = await synapstor.app.request(`${BASE}/api/nodes`, {
      method: 'POST',
      headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
      body: '{oops',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as ApiErrorResponse).error.code).toBe('VALIDATION_FAILED')
  })
})

describe('木と lookup（GET /api/tree, /api/nodes/lookup）', () => {
  it('段ごとに返し、lookup は :id より先に解決される', async () => {
    const { request, humanToken } = setup()
    const created = await request('/api/nodes', { method: 'POST', token: humanToken, body: SPEC })
    const { node } = (await created.json()) as { node: { id: string } }

    const top = (await (await request('/api/tree', { token: humanToken })).json()) as TreeResponse
    expect(top.total).toBe(1)
    expect(top.children).toMatchObject([{ name: 'architecture', path: '/architecture', node: null, descendants: 1 }])

    const level = (await (await request('/api/tree?parent=/architecture', { token: humanToken })).json()) as TreeResponse
    expect(level.children[0]?.node?.id).toBe(node.id)

    const res = await request('/api/nodes/lookup?paths=/architecture/auth,/nope', { token: humanToken })
    expect(res.status).toBe(200)
    expect(((await res.json()) as LookupNodesResponse).items.map((item) => item.id)).toEqual([node.id])

    expect((await request('/api/tree?parent=/Bad', { token: humanToken })).status).toBe(400)
  })

  it('status で絞れる。未指定は今まで通りで、空と archived は 400', async () => {
    const { core, request, humanToken } = setup()
    const owner = parseActor('human:synaps')
    core.createNode(owner, { path: '/t/live', kind: 'memory', tldr: '現役', status: 'active', body: '本文' })
    core.createNode(owner, { path: '/t/wip', kind: 'memory', tldr: '下書き', status: 'draft', body: '本文' })
    const old = core.createNode(owner, { path: '/t/old', kind: 'memory', tldr: '引退', status: 'active', body: '本文' })
    core.proposeMutation(owner, { ref: old.node.id, base_rev: 1, reason: '終わった', status: 'deprecated', tags: ['lifecycle:done'] })

    const get = async (query: string) => (await (await request(`/api/tree${query}`, { token: humanToken })).json()) as TreeResponse
    expect((await get('')).total).toBe(3)
    expect((await get('?parent=/t&status=draft,deprecated')).children.map((child) => child.name)).toEqual(['old', 'wip'])
    const hidden = await get('?status=draft,active')
    expect(hidden).toMatchObject({ total: 2, children: [{ name: 't', descendants: 2 }] })
    expect((await get('?status=deprecated&parent=/t')).children.map((child) => child.name)).toEqual(['old'])
    for (const bad of ['status=', 'status=archived', 'status=draft,archived']) {
      expect((await request(`/api/tree?${bad}`, { token: humanToken })).status).toBe(400)
    }
  })
})

describe('内容の近さ（/api/similar、decisions §27）', () => {
  it('近いノード・重複の候補・地図を返し、ベクトルそのものは返さない。まとめる・別物として扱うは Web の人だけ', async () => {
    const { core, synapstor, request, agentToken, humanToken } = setup()
    const owner = parseActor('human:synaps')
    const text = 'アクセストークンは SHA-256 のハッシュだけを保存し、照合は timing-safe で行う。漏れても使えないようにするため。'
    const a = core.createNode(owner, { path: '/k/token-a', kind: 'memory', tldr: 'トークンはハッシュで保存する', body: text })
    const b = core.createNode(owner, { path: '/k/token-b', kind: 'memory', tldr: 'トークンはハッシュで保存する', body: `${text}追記。` })
    core.createNode(owner, { path: '/k/curry', kind: 'memory', tldr: 'カレーの隠し味', body: 'チョコレートを少し入れる。' })

    const similar = (await (await request('/api/similar?node=/k/token-a', { token: agentToken })).json()) as { items: Array<{ node: { id: string }; level: string }> }
    expect(similar.items[0]).toMatchObject({ node: { id: b.node.id }, level: 'very_close' })
    const map = await (await request('/api/similar/map?dims=3', { token: agentToken })).text()
    expect(map).toContain('"points"')
    expect(map).not.toContain('vector')
    const pairs = (await (await request('/api/similar/pairs', { token: agentToken })).json()) as { items: unknown[] }
    expect(pairs.items).toHaveLength(1)
    expect((await request('/api/similar/status', { token: agentToken })).status).toBe(200)

    const merge = { keep: a.node.id, keep_base_rev: 1, drop: b.node.id, drop_base_rev: 1 }
    expect((await request('/api/similar/merge', { method: 'POST', token: agentToken, body: merge })).status).toBe(403)
    expect((await request('/api/similar/merge', { method: 'POST', token: humanToken, body: merge })).status).toBe(403)
    expect((await request('/api/similar/dismiss', { method: 'POST', token: agentToken, body: { a: a.node.id, b: b.node.id } })).status).toBe(403)
    const cookie = await login(synapstor)
    expect((await request('/api/similar/dismiss', { method: 'POST', cookie, body: { a: a.node.id, b: b.node.id } })).status).toBe(200)
    const merged = await request('/api/similar/merge', { method: 'POST', cookie, body: merge })
    expect(merged.status).toBe(200)
    expect(core.getNode(owner, b.node.id).node.status).toBe('archived')
  })
})

describe('ピン（/api/pins、decisions §45）', () => {
  it('置く・外すは Web の人だけ。エージェントのトークンでは 403 で、状況画面のピンは空', async () => {
    const { core, synapstor, request, agentToken, humanToken } = setup()
    const owner = parseActor('human:synaps')
    const node = core.createNode(owner, { path: '/k/pinned', kind: 'memory', tldr: 'x', status: 'active', body: '本文' })
    expect((await request(`/api/pins/${node.node.id}`, { method: 'POST', token: agentToken })).status).toBe(403)
    expect((await request(`/api/pins/${node.node.id}`, { method: 'POST', token: humanToken })).status).toBe(403)
    const cookie = await login(synapstor)
    const pinned = await request(`/api/pins/${node.node.id}`, { method: 'POST', cookie })
    expect(pinned.status).toBe(200)
    expect(((await pinned.json()) as PinsResponse).items.map((p) => p.id)).toEqual([node.node.id])
    expect(((await (await request('/api/dashboard', { cookie })).json()) as DashboardSummary).pins?.map((p) => p.id)).toEqual([node.node.id])
    expect(((await (await request('/api/dashboard', { token: agentToken })).json()) as DashboardSummary).pins).toEqual([])
    const removed = await request(`/api/pins/${node.node.id}/unpin`, { method: 'POST', cookie })
    expect(((await removed.json()) as PinsResponse).items).toEqual([])
    // 版は作らない
    expect(core.getNode(owner, node.node.id).node.rev).toBe(1)
  })
})

describe('読まれ方（/api/usage、decisions §57）', () => {
  it('Web で開いた記録は人の Cookie だけ。一覧とノードの読まれ方は人だけが見られる', async () => {
    const { core, synapstor, request, agentToken, humanToken } = setup()
    const owner = parseActor('human:synaps')
    const node = core.createNode(owner, { path: '/k/read', kind: 'memory', tldr: 'x', status: 'active', body: '本文' })
    expect((await request(`/api/nodes/${node.node.id}/read`, { method: 'POST', token: agentToken })).status).toBe(403)
    expect((await request(`/api/nodes/${node.node.id}/read`, { method: 'POST', token: humanToken })).status).toBe(403)
    const cookie = await login(synapstor)
    expect((await request(`/api/nodes/${node.node.id}/read`, { method: 'POST', cookie })).status).toBe(200)
    const usage = (await (await request(`/api/nodes/${node.node.id}/usage`, { cookie })).json()) as NodeUsageResponse
    expect(usage.actors.find((a) => a.actor === 'human:synaps')?.reads).toBe(1)
    const report = await request('/api/usage?days=7&stale_days=30', { cookie })
    expect(report.status).toBe(200)
    expect(((await report.json()) as UsageResponse).days).toBe(7)
    expect((await request('/api/usage', { token: agentToken })).status).toBe(403)
    expect((await request('/api/usage?days=0', { cookie })).status).toBe(400)
    // 版は作らない
    expect(core.getNode(owner, node.node.id).node.rev).toBe(1)
  })
})

describe('デザイン（/api/designs、decisions §42）', () => {
  it('直下の active なデザインを返し、資格情報なしは 401。不正な本文は 400 で断る', async () => {
    const { core, synapstor, request, agentToken } = setup()
    const owner = parseActor('human:synaps')
    const body = '```synapstor-design\n{"version":1,"table":{"headBg":"#1f3a5f","headColor":"#ffffff"}}\n```\n'
    core.createNode(owner, { path: '/ops/design/report', kind: 'spec', status: 'active', tldr: 'Display design', body })
    core.createNode(owner, { path: '/ops/design/wip', kind: 'spec', tldr: 'Display design', body })
    expect((await request('/api/designs')).status).toBe(401)
    const res = (await (await request('/api/designs', { token: agentToken })).json()) as DesignsResponse
    expect(res.designs).toHaveLength(1)
    expect(res.designs[0]).toMatchObject({ name: 'report', path: '/ops/design/report', status: 'active', design: { version: 1, table: { headBg: '#1f3a5f' } } })
    expect(res.invalid).toEqual([])

    const cookie = await login(synapstor)
    const bad = await request('/api/nodes', { method: 'POST', cookie, body: { path: '/ops/design/bad', kind: 'spec', tldr: 'x', body: '```synapstor-design\n{"version":1,"body":{"color":"red"}}\n```' } })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as ApiErrorResponse).error.code).toBe('VALIDATION_FAILED')
  })
})

describe('整理の点検（/api/health、decisions §50）', () => {
  it('エージェントのトークンでも読め、資格情報なしは 401、規則・プロジェクトで絞れ、知らない規則は 400', async () => {
    const { core, request, agentToken } = setup()
    const owner = parseActor('human:synaps')
    core.createNode(owner, { path: '/projects/alpha/knowledge/a', kind: 'memory', tldr: 'a', body: 'x', tags: ['bare'] })
    expect((await request('/api/health')).status).toBe(401)
    const all = (await (await request('/api/health', { token: agentToken })).json()) as HealthResponse
    expect(all.counts.map((c) => c.rule)).toEqual(['PROJECT_NODE_MISSING', 'TAG_UNNAMESPACED'])
    const only = (await (await request('/api/health?project=alpha&rules=TAG_UNNAMESPACED', { token: agentToken })).json()) as HealthResponse
    expect(only.findings.map((f) => [f.rule, f.path])).toEqual([['TAG_UNNAMESPACED', '/projects/alpha/knowledge/a']])
    expect((await request('/api/health?rules=NOPE', { token: agentToken })).status).toBe(400)
  })
})

describe('開始時のブリーフィング（/api/brief、decisions §53）', () => {
  it('エージェントのトークンで読め、report_status と同じ text を返す。project を作らず、セッションも始めない', async () => {
    const { core, request, agentToken } = setup({ rulesRef: '/ops/agent-protocol' })
    const owner = parseActor('human:synaps')
    const rules = core.createNode(owner, { path: '/ops/agent-protocol', kind: 'spec', tldr: '規約', status: 'active', body: '<!-- brief:start -->\n1. 書く前に検索する。\n<!-- brief:end -->' }).node
    const project = core.createNode(owner, { path: '/projects/alpha', kind: 'project', tldr: 'アルファ', status: 'active', repos: ['github.com/example/alpha'], body: '# a\n\n## 現況\n- 実装中' }).node
    expect((await request('/api/brief')).status).toBe(401)

    const only = (await (await request('/api/brief', { token: agentToken })).json()) as BriefResponse
    expect(only.project).toBeNull()
    expect(only.text).toContain('1. 書く前に検索する。')

    // git の remote でも引ける（report_status の project と同じ）
    const byRemote = (await (await request(`/api/brief?project=${encodeURIComponent('git@github.com:example/alpha.git')}&rules_rev=${rules.rev}`, { token: agentToken })).json()) as BriefResponse
    expect(byRemote.project).toEqual({ id: project.id, path: '/projects/alpha' })
    expect(byRemote.text!.startsWith('--- briefing ---\n')).toBe(true)
    expect(byRemote.text).toContain('- 実装中')
    expect(byRemote.text).toContain('unchanged; card not resent')
    expect(byRemote.briefing).toMatchObject({ rules_unchanged: { rev: rules.rev }, project: { path: '/projects/alpha' } })

    // 当たらない名前は候補付きの 400 で、project を作らない（report_status の自動作成は効かない）
    const missing = await request('/api/brief?project=nope', { token: agentToken })
    expect(missing.status).toBe(400)
    expect(core.repos.nodes.findByPath('/projects/nope')).toBeNull()
    // project でないノードは 400
    core.createNode(owner, { path: '/notes/x', kind: 'memory', tldr: 'x', body: 'x' })
    expect((await request('/api/brief?project=/notes/x', { token: agentToken })).status).toBe(400)
  })
})

describe('まとめて移す（/api/nodes/:id/move、decisions §31）', () => {
  it('Web の人（Cookie）だけが使え、dry_run で計画を返し、実行すると子とリンクも動く', async () => {
    const { core, synapstor, request, agentToken, humanToken } = setup()
    const owner = parseActor('human:synaps')
    const root = core.createNode(owner, { path: '/k/guide', kind: 'memory', tldr: 'ガイド', body: '# ガイド\n' })
    const child = core.createNode(owner, { path: '/k/guide/setup', kind: 'memory', tldr: '手順', body: '# 手順\n' })
    const ref = core.createNode(owner, { path: '/k/ref', kind: 'memory', tldr: '参照', body: '[g](/k/guide/setup)\n' })
    const body = { base_rev: root.node.rev, new_path: '/m/guide' }
    const url = `/api/nodes/${root.node.id}/move`
    expect((await request(url, { method: 'POST', token: agentToken, body })).status).toBe(403)
    expect((await request(url, { method: 'POST', token: humanToken, body })).status).toBe(403)
    const cookie = await login(synapstor)
    const dry = await request(url, { method: 'POST', cookie, body: { ...body, dry_run: true } })
    expect(dry.status).toBe(200)
    const plan = (await dry.json()) as { applied: boolean; plan: { moves: unknown[]; rewrites: Array<{ path: string }> } }
    expect(plan.applied).toBe(false)
    expect(plan.plan.moves).toHaveLength(2)
    expect(plan.plan.rewrites.map((r) => r.path)).toEqual(['/k/ref'])
    const done = await request(url, { method: 'POST', cookie, body })
    expect(done.status).toBe(200)
    expect(core.getNode(owner, child.node.id).node.path).toBe('/m/guide/setup')
    expect(core.getNode(owner, ref.node.id).body).toBe('[g](/m/guide/setup)\n')
  })
})

describe('リンクカードの動画（decisions §48 の 2026-12-08 の追記）', () => {
  it('置き場の MP4 を Range つきで配り（iPhone の Safari 向け）、名前の形が違えば 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'link-card-videos-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const core = openSynapstorCore(':memory:', { rateLimit: false, linkCards: { videoDir: dir } })
    const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null } })
    cleanups.push(() => synapstor.close())
    const token = issueApiToken(core, { actor: 'human:synaps' }).token
    const request = requester(synapstor)
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.from([0, 0, 2, 0]), Buffer.from('isommp41'), Buffer.alloc(100)])
    const sha = core.linkCards.videos!.save(new Uint8Array(mp4))!
    const full = await request(`/api/link-cards/videos/${sha}`, { token })
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('video/mp4')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('content-security-policy')).toContain('sandbox')
    expect(Buffer.from(await full.arrayBuffer()).equals(mp4)).toBe(true)
    const part = await request(`/api/link-cards/videos/${sha}`, { token, headers: { range: 'bytes=0-1' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(`bytes 0-1/${mp4.length}`)
    expect((await part.arrayBuffer()).byteLength).toBe(2)
    expect((await request('/api/link-cards/videos/..%2Fx', { token })).status).toBe(404)
    expect((await request(`/api/link-cards/videos/${sha}`)).status).toBe(401)
  })

  it('CSP は YouTube の nocookie の埋め込みだけを許す', async () => {
    const { request, humanToken } = setup()
    const csp = (await request('/api/nodes', { token: humanToken })).headers.get('content-security-policy') ?? ''
    expect(csp).toContain("frame-src 'self' https://www.youtube-nocookie.com")
    expect(csp).not.toContain('https://www.youtube.com')
  })
})
