import { randomBytes } from 'node:crypto'
import { ManualClock, openSynapstorCore, type SynapstorCore } from '@synapstor/core'
import type { ListAuthEventsResponse, ListOAuthGrantsResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type SynapstorApp } from './app.js'
import { issueApiToken } from './auth.js'
import { resolveExposure, type SynapstorConfigFile } from './config.js'
import { pastedCode, s256 } from './oauth/service.js'

const PUBLIC = 'https://syn.example.com'
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
const COOKIE_NAME = '__Host-synapstor_session'
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

type Env = { incoming: { socket: { remoteAddress: string } } }

function setup(file: Partial<SynapstorConfigFile> = {}) {
  const clock = new ManualClock()
  const core = openSynapstorCore(':memory:', { rateLimit: false, clock })
  const exposure = resolveExposure({ publicUrl: PUBLIC, ...file })
  const synapstor = createApp({
    core,
    config: { humanName: 'synaps', webDistDir: null, eventsPollMs: 20, publicUrl: exposure.publicUrl, trustProxy: exposure.trustProxy, oauth: exposure.oauth },
  })
  cleanups.push(() => synapstor.close())
  // 外向きの Web はパスキーが 1 つ以上あるときだけ開く（passkey.test.ts）。ここでは OAuth を見たいので、
  // 登録済みの状態から始める（鍵の中身は使わない）
  core.repos.webauthn.insert({
    id: '01JBQ7Z8Y6X5W4V3T2S1R0QPK0',
    actor: 'human:synaps',
    credential_id: 'seeded-credential',
    public_key: 'AA',
    counter: 0,
    transports: [],
    user_handle: 'AA',
    name: 'テスト',
    backed_up: false,
    status: 'active',
    created_at: clock.now().toISOString(),
    last_used_at: null,
    revoked_at: null,
  })
  const request = (path: string, init: RequestInit = {}, env?: Env) => synapstor.app.request(`${PUBLIC}${path}`, init, env)
  return { core, clock, synapstor, request }
}

/**
 * 人のセッション（full）を作る。ログイン URL は publicUrl で出るが、外からチケットで入ると
 * パスキーの登録しかできない（enroll）ので、ここでは同じ端末から直接開いた形にする。
 */
async function login(synapstor: SynapstorApp): Promise<string> {
  const { url } = synapstor.issueLoginUrl('http://127.0.0.1:7777')
  expect(url.startsWith(`${PUBLIC}/login?`)).toBe(true)
  const res = await synapstor.app.request(url.replace(PUBLIC, 'http://127.0.0.1:7777'))
  expect(res.status).toBe(302)
  const setCookie = res.headers.get('set-cookie') ?? ''
  expect(setCookie).toContain(`${COOKIE_NAME}=`)
  expect(setCookie).toContain('Secure')
  expect(setCookie).toContain('SameSite=Strict')
  return setCookie.split(';')[0]!
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: s256(verifier) }
}

const form = (data: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
})

type Ctx = ReturnType<typeof setup>

async function register(ctx: Ctx, redirectUris = [CALLBACK], name = 'Claude') {
  const res = await ctx.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://claude.ai' },
    body: JSON.stringify({ client_name: name, redirect_uris: redirectUris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
  })
  return { res, body: (await res.json()) as Record<string, unknown> }
}

function authorizeQuery(clientId: string, challenge: string, extra: Record<string, string | undefined> = {}) {
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CALLBACK,
    state: 'st-123',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${PUBLIC}/mcp`,
    scope: 'synapstor:read synapstor:write offline_access',
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete params[k]
    else params[k] = v
  }
  return `/oauth/authorize?${new URLSearchParams(params)}`
}

/** authorize → 中継ページ → 同意画面。同意画面の HTML と request id / csrf を返す。 */
async function openConsent(ctx: Ctx, cookie: string | null, clientId: string, challenge: string, extra: Record<string, string | undefined> = {}) {
  const res = await ctx.request(authorizeQuery(clientId, challenge, extra))
  expect(res.status).toBe(200)
  const html = await res.text()
  const consentPath = /url=([^"]+)"/.exec(html)![1]!.replace(/&amp;/g, '&')
  expect(consentPath.startsWith('/oauth/consent?request=')).toBe(true)
  const requestId = new URL(consentPath, PUBLIC).searchParams.get('request')!
  const page = await ctx.request(consentPath, { headers: cookie ? { cookie } : {} })
  const pageHtml = await page.text()
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(pageHtml)?.[1] ?? null
  return { status: page.status, html: pageHtml, requestId, csrf }
}

function submitConsent(ctx: Ctx, cookie: string | null, fields: Record<string, string>, origin: string = PUBLIC) {
  return ctx.request('/oauth/consent', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin, ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(fields).toString(),
  })
}

/** 中継ページ（meta refresh）の遷移先 URL を取り出す。 */
async function refreshUrl(res: Response): Promise<URL> {
  expect(res.status).toBe(200)
  const html = await res.text()
  const raw = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(html)?.[1]
  expect(raw, '中継ページに meta refresh がある').toBeTruthy()
  return new URL(raw!.replace(/&amp;/g, '&'))
}

/** 登録から token まで一通り。 */
async function connect(ctx: Ctx, options: { readOnly?: boolean; agentName?: string } = {}) {
  const cookie = await login(ctx.synapstor)
  const { body: client } = await register(ctx)
  const clientId = client.client_id as string
  const { verifier, challenge } = pkce()
  const consent = await openConsent(ctx, cookie, clientId, challenge)
  expect(consent.status).toBe(200)
  const approved = await submitConsent(ctx, cookie, {
    request_id: consent.requestId,
    csrf_token: consent.csrf!,
    agent_name: options.agentName ?? 'claude-web',
    decision: 'approve',
    ...(options.readOnly ? { read_only: '1' } : {}),
  })
  const location = await refreshUrl(approved)
  expect(`${location.origin}${location.pathname}`).toBe(CALLBACK)
  expect(location.searchParams.get('state')).toBe('st-123')
  expect(location.searchParams.get('iss')).toBe(PUBLIC)
  const code = location.searchParams.get('code')!
  const tokenRes = await ctx.request('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier, resource: `${PUBLIC}/mcp` }))
  expect(tokenRes.status).toBe(200)
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; expires_in: number; scope: string; token_type: string }
  return { cookie, clientId, verifier, code, tokens, tokenRes }
}

const mcpHeaders = (token?: string) => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  ...(token ? { authorization: `Bearer ${token}` } : {}),
})

async function mcp(ctx: Ctx, token: string | undefined, method: string, params: unknown = {}) {
  return ctx.request('/mcp', { method: 'POST', headers: mcpHeaders(token), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
}

describe('メタデータ', () => {
  it('保護リソースと認可サーバーのメタデータを返す（CORS は *）', async () => {
    const ctx = setup()
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await ctx.request(path, { headers: { origin: 'https://claude.ai' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      const body = (await res.json()) as Record<string, unknown>
      expect(body.resource).toBe(`${PUBLIC}/mcp`)
      expect(body.authorization_servers).toEqual([PUBLIC])
      expect(body.scopes_supported).toEqual(['synapstor:read', 'synapstor:write'])
    }
    const as = (await (await ctx.request('/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>
    expect(as).toMatchObject({
      issuer: PUBLIC,
      authorization_endpoint: `${PUBLIC}/oauth/authorize`,
      token_endpoint: `${PUBLIC}/oauth/token`,
      registration_endpoint: `${PUBLIC}/oauth/register`,
      revocation_endpoint: `${PUBLIC}/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      response_types_supported: ['code'],
      authorization_response_iss_parameter_supported: true,
    })
    expect(as.scopes_supported).toEqual(['synapstor:read', 'synapstor:write', 'offline_access'])
    expect(as).not.toHaveProperty('client_id_metadata_document_supported')
  })

  it('preflight に 204 で答える', async () => {
    const ctx = setup()
    const res = await ctx.request('/oauth/token', { method: 'OPTIONS', headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' } })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('publicUrl が無ければ OAuth は無効（メタデータも 404）', async () => {
    const core = openSynapstorCore(':memory:', { rateLimit: false })
    const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null } })
    cleanups.push(() => synapstor.close())
    expect((await synapstor.app.request('http://127.0.0.1:7777/.well-known/oauth-authorization-server')).status).toBe(404)
    const res = await synapstor.app.request('http://127.0.0.1:7777/mcp', { method: 'POST', headers: mcpHeaders(), body: '{}' })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="synapstor"')
  })

  it('/mcp の 401 は resource_metadata を示す。トークンを付けていれば invalid_token', async () => {
    const ctx = setup()
    const bare = await mcp(ctx, undefined, 'tools/list')
    expect(bare.status).toBe(401)
    const challenge = bare.headers.get('www-authenticate')!
    expect(challenge).toContain(`resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`)
    expect(challenge).not.toContain('invalid_token')
    const bad = await mcp(ctx, 'syn_at_not-a-token', 'tools/list')
    expect(bad.status).toBe(401)
    expect(bad.headers.get('www-authenticate')).toContain('error="invalid_token"')
  })
})

describe('動的登録', () => {
  it('許可したホストの https と、ループバックだけを受け付ける', async () => {
    const ctx = setup()
    const ok = await register(ctx)
    expect(ok.res.status).toBe(201)
    expect(ok.body.token_endpoint_auth_method).toBe('none')
    expect(ok.body).not.toHaveProperty('client_secret')
    expect((await register(ctx, ['http://127.0.0.1:33418/callback'], 'Claude Code')).res.status).toBe(201)
    for (const bad of ['https://evil.example/callback', 'http://claude.ai/api/mcp/auth_callback', `${CALLBACK}#frag`, 'https://claude.ai:8443/cb', 'javascript:alert(1)']) {
      const { res, body } = await register(ctx, [bad])
      expect(res.status, bad).toBe(400)
      expect(body.error).toBe('invalid_redirect_uri')
    }
    const longName = await register(ctx, [CALLBACK], 'x'.repeat(101))
    expect(longName.res.status).toBe(400)
  })

  it('Gemini カスタムコネクタの 6 個の redirect_uris（本番・sandbox・test × /r/・/a/）と vertexaisearch を既定で受け付ける', async () => {
    const ctx = setup()
    const geminiUris = [
      'https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-123',
      'https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-123',
      'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-123',
      'https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-123',
      'https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-123',
      'https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-123',
    ]
    const res = await ctx.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Google',
        redirect_uris: geminiUris,
        response_types: ['code'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'client_secret_post',
      }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as Record<string, unknown>
    // シークレットを求められても公開クライアント（none）として返す
    expect(body.token_endpoint_auth_method).toBe('none')
    expect(body).not.toHaveProperty('client_secret')
    expect(body.redirect_uris).toEqual(geminiUris)

    // Gemini Enterprise / Team の戻り先も既定で通る
    const enterprise = await register(ctx, ['https://vertexaisearch.cloud.google.com/oauth-redirect'], 'Gemini Enterprise')
    expect(enterprise.res.status).toBe(201)

    // googleusercontent.com の別のサブドメインは拒む（ワイルドカードで開かない）
    const otherSubdomain = await register(ctx, ['https://evil.googleusercontent.com/r/user_bound_custom-mcp-123'])
    expect(otherSubdomain.res.status).toBe(400)
    expect(otherSubdomain.body.error).toBe('invalid_redirect_uri')

    // 上限（10 個）を超える redirect_uris は拒み、auth_events に理由を残す
    const tooMany = Array.from({ length: 11 }, (_, i) => `https://oauth-redirect.googleusercontent.com/r/p-${i}`)
    const rejected = await register(ctx, tooMany, 'TooMany')
    expect(rejected.res.status).toBe(400)
    expect(rejected.body.error).toBe('invalid_redirect_uri')
    const events = ctx.core.repos.oauth.listEvents({ limit: 5 })
    expect(events[0]).toMatchObject({ kind: 'oauth.register', outcome: 'fail' })
    expect(events[0]!.detail).toContain('1-10')
  })

  it('trustProxy が空なら X-Forwarded-For を一切読まない（記録と回数制限はソケットの相手）', async () => {
    const ctx = setup()
    const env = { incoming: { socket: { remoteAddress: '198.51.100.30' } } }
    const send = (xff: string) =>
      ctx.request(
        '/oauth/register',
        { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff, 'x-forwarded-proto': 'http', 'x-forwarded-host': 'evil.example' }, body: JSON.stringify({ redirect_uris: [CALLBACK] }) },
        env,
      )
    const first = await send('203.0.113.50')
    expect(first.status).toBe(201)
    const event = ctx.core.repos.oauth.listEvents({ limit: 1 })[0]!
    expect(event.kind).toBe('oauth.register')
    expect(event.ip).toBe('198.51.100.30')
    // X-Forwarded-Host / -Proto でメタデータの URL は変わらない
    const meta = (await (await ctx.request('/.well-known/oauth-authorization-server', { headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' } }, env)).json()) as { issuer: string }
    expect(meta.issuer).toBe(PUBLIC)
    for (let i = 0; i < 9; i++) expect((await send(`203.0.113.${60 + i}`)).status).toBe(201)
    // XFF を毎回変えても、数えるのはソケットの相手
    expect((await send('203.0.113.99')).status).toBe(429)
  })

  it('信頼したプロキシからなら、X-Forwarded-For の接続元を記録に残す', async () => {
    const ctx = setup({ trustProxy: ['192.0.2.10'] })
    const res = await ctx.request(
      '/oauth/register',
      { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77' }, body: JSON.stringify({ redirect_uris: [CALLBACK] }) },
      { incoming: { socket: { remoteAddress: '::ffff:192.0.2.10' } } },
    )
    expect(res.status).toBe(201)
    expect(ctx.core.repos.oauth.listEvents({ limit: 1 })[0]!.ip).toBe('203.0.113.77')
  })

  it('ループバックを止める設定では拒む', async () => {
    const ctx = setup({ oauth: { allowLoopbackRedirects: false } })
    expect((await register(ctx, ['http://127.0.0.1:33418/callback'])).res.status).toBe(400)
  })

  it('IP ごとに 1 時間 10 回まで。信頼したプロキシからのときだけ X-Forwarded-For で数える', async () => {
    const ctx = setup({ trustProxy: ['10.0.0.2'] })
    const viaProxy = (ip: string) =>
      ctx.request(
        '/oauth/register',
        { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `1.2.3.4, ${ip}` }, body: JSON.stringify({ redirect_uris: [CALLBACK] }) },
        { incoming: { socket: { remoteAddress: '10.0.0.2' } } },
      )
    for (let i = 0; i < 10; i++) expect((await viaProxy('203.0.113.7')).status).toBe(201)
    const blocked = await viaProxy('203.0.113.7')
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toBeTruthy()
    // 別の接続元は数えが別
    expect((await viaProxy('203.0.113.8')).status).toBe(201)
    // 信頼していない相手の X-Forwarded-For は無視し、ソケットの相手で数える
    const direct = (xff: string) =>
      ctx.request(
        '/oauth/register',
        { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: JSON.stringify({ redirect_uris: [CALLBACK] }) },
        { incoming: { socket: { remoteAddress: '198.51.100.9' } } },
      )
    for (let i = 0; i < 10; i++) expect((await direct(`192.0.2.${i}`)).status).toBe(201)
    expect((await direct('192.0.2.200')).status).toBe(429)
  })
})

describe('認可と同意', () => {
  it('一通り: 登録 → 同意 → token → MCP。作者は同意したエージェント', async () => {
    const ctx = setup()
    const { tokens, tokenRes } = await connect(ctx, { agentName: 'claude-web' })
    expect(tokenRes.headers.get('cache-control')).toBe('no-store')
    expect(tokens.token_type).toBe('Bearer')
    expect(tokens.access_token.startsWith('syn_at_')).toBe(true)
    expect(tokens.refresh_token.startsWith('syn_rt_')).toBe(true)
    expect(tokens.expires_in).toBe(3600)
    expect(tokens.scope).toBe('synapstor:read synapstor:write')

    const list = await mcp(ctx, tokens.access_token, 'tools/list')
    expect(list.status).toBe(200)
    const names = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name)
    expect(names).toContain('create_node')
    expect(names).toContain('search_index')

    const created = await mcp(ctx, tokens.access_token, 'tools/call', {
      name: 'create_node',
      arguments: { path: '/memory/claude/oauth', kind: 'memory', tldr: 'OAuth で書いた', body: '# OAuth\n\n書けた。\n' },
    })
    const result = ((await created.json()) as { result: { isError?: boolean } }).result
    expect(result.isError).toBeFalsy()
    const node = ctx.core.listNodes({ actor: 'human:synaps', role: 'human' }, { path_prefix: '/memory/claude' }).items[0]!
    expect(node.author).toBe('agent:claude-web')

    // 同じトークンは /api では使えない（宛先は /mcp だけ）
    expect((await ctx.request('/api/nodes', { headers: { authorization: `Bearer ${tokens.access_token}` } })).status).toBe(401)
  })

  it('同意画面: 戻り先のホスト・自己申告の名前・登録からの時間・既定のエージェント名・警告', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const { body } = await register(ctx)
    ctx.clock.advance(12_000)
    const { challenge } = pkce()
    const consent = await openConsent(ctx, cookie, body.client_id as string, challenge)
    expect(consent.status).toBe(200)
    expect(consent.html).toContain('claude.ai')
    expect(consent.html).toContain('自己申告')
    expect(consent.html).toContain('12 秒前に登録')
    expect(consent.html).toContain('value="claude-web"')
    expect(consent.html).toContain('今あなた自身が接続元のアプリ（Claude・Gemini など）で「接続」を押した場合だけ承認してください')
    expect(consent.html).toContain('読み取りのみ')
    expect(consent.html).not.toContain('<script')
  })

  it('Gemini カスタムコネクタ: 長い state（1500 字）で認可 → 既定名 gemini-web → token → MCP が通る', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const redirectUri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc'
    const { body } = await register(
      ctx,
      [
        'https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-abc',
        'https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-abc',
        redirectUri,
        'https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-abc',
        'https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-abc',
        'https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-abc',
      ],
      'Google',
    )
    const clientId = body.client_id as string
    const { verifier, challenge } = pkce()
    const longState = 's'.repeat(1500)
    const consent = await openConsent(ctx, cookie, clientId, challenge, { redirect_uri: redirectUri, state: longState })
    expect(consent.status).toBe(200)
    expect(consent.html).toContain('oauth-redirect.googleusercontent.com')
    expect(consent.html).toContain('value="gemini-web"')
    const approved = await submitConsent(ctx, cookie, {
      request_id: consent.requestId,
      csrf_token: consent.csrf!,
      agent_name: 'gemini-web',
      decision: 'approve',
    })
    const location = await refreshUrl(approved)
    expect(`${location.origin}${location.pathname}`).toBe(redirectUri)
    expect(location.searchParams.get('state')).toBe(longState)
    expect(location.searchParams.get('iss')).toBe(PUBLIC)
    const code = location.searchParams.get('code')!
    const tokenRes = await ctx.request(
      '/oauth/token',
      form({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource: `${PUBLIC}/mcp` }),
    )
    expect(tokenRes.status).toBe(200)
    const tokens = (await tokenRes.json()) as { access_token: string }
    const created = await mcp(ctx, tokens.access_token, 'tools/call', {
      name: 'create_node',
      arguments: { path: '/memory/gemini/oauth', kind: 'memory', tldr: 'Gemini から書いた', body: '# Gemini\n\n書けた。\n' },
    })
    expect(((await created.json()) as { result: { isError?: boolean } }).result.isError).toBeFalsy()
    const node = ctx.core.listNodes({ actor: 'human:synaps', role: 'human' }, { path_prefix: '/memory/gemini' }).items[0]!
    expect(node.author).toBe('agent:gemini-web')

    // 4096 字を超える state は拒む
    const tooLong = await ctx.request(authorizeQuery(clientId, challenge, { redirect_uri: redirectUri, state: 'x'.repeat(4097) }))
    expect(tooLong.status).toBe(302)
    expect(new URL(tooLong.headers.get('location')!).searchParams.get('error')).toBe('invalid_request')
  })

  it('ループバックの戻り先は警告を出し、既定の名前は claude-code', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const { body } = await register(ctx, ['http://127.0.0.1/callback'], 'Claude Code')
    const { challenge } = pkce()
    const consent = await openConsent(ctx, cookie, body.client_id as string, challenge, { redirect_uri: 'http://127.0.0.1:41234/callback' })
    expect(consent.status).toBe(200)
    expect(consent.html).toContain('ループバック')
    expect(consent.html).toContain('value="claude-code"')
  })

  it('未ログインなら同意画面の代わりにログインの案内（要求は残り、ログイン後に押せる）', async () => {
    const ctx = setup()
    const { body } = await register(ctx)
    const { challenge } = pkce()
    const consent = await openConsent(ctx, null, body.client_id as string, challenge)
    expect(consent.status).toBe(401)
    expect(consent.html).toContain('synapstor login-url')
    expect(consent.csrf).toBeNull()
    const cookie = await login(ctx.synapstor)
    const again = await ctx.request(`/oauth/consent?request=${consent.requestId}`, { headers: { cookie } })
    expect(again.status).toBe(200)
  })

  it('エージェントのトークンでは同意できない', async () => {
    const ctx = setup()
    const agent = issueApiToken(ctx.core, { actor: 'agent:gemini-cli' }).token
    const human = await login(ctx.synapstor)
    const { body } = await register(ctx)
    const { challenge } = pkce()
    const consent = await openConsent(ctx, human, body.client_id as string, challenge)
    const res = await ctx.request('/oauth/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC, authorization: `Bearer ${agent}` },
      body: new URLSearchParams({ request_id: consent.requestId, csrf_token: consent.csrf!, agent_name: 'x', decision: 'approve' }).toString(),
    })
    expect(res.status).toBe(401)
    expect(await res.text()).toContain('ログインしてください')
    // 接続中のアプリの一覧も人の Web だけ
    expect((await ctx.request('/api/oauth/grants', { headers: { authorization: `Bearer ${agent}` } })).status).toBe(403)
  })

  it('CSRF トークン違い・Origin 違いは受け付けない', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const { body } = await register(ctx)
    const { challenge } = pkce()
    const consent = await openConsent(ctx, cookie, body.client_id as string, challenge)
    const base = { request_id: consent.requestId, agent_name: 'claude-web', decision: 'approve' }
    expect((await submitConsent(ctx, cookie, { ...base, csrf_token: 'wrong' })).status).toBe(400)
    // 別のサイトからの POST（Origin が外向きと一致しない）
    expect((await submitConsent(ctx, cookie, { ...base, csrf_token: consent.csrf! }, 'https://evil.example')).status).toBe(403)
    // 同じホスト名でも http は別の origin
    expect((await submitConsent(ctx, cookie, { ...base, csrf_token: consent.csrf! }, 'http://syn.example.com')).status).toBe(403)
    const csrfFailed = await ctx.request('/oauth/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC, 'sec-fetch-site': 'cross-site', cookie },
      body: new URLSearchParams({ ...base, csrf_token: consent.csrf! }).toString(),
    })
    expect(csrfFailed.status).toBe(403)
  })

  it('拒否すると access_denied で戻す', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const { body } = await register(ctx)
    const { challenge } = pkce()
    const consent = await openConsent(ctx, cookie, body.client_id as string, challenge)
    const res = await submitConsent(ctx, cookie, { request_id: consent.requestId, csrf_token: consent.csrf!, decision: 'deny' })
    const location = await refreshUrl(res)
    expect(location.searchParams.get('error')).toBe('access_denied')
    expect(location.searchParams.get('state')).toBe('st-123')
    expect(location.searchParams.get('code')).toBeNull()
  })

  it('不正な authorize: 戻り先が違えば画面でエラー（戻さない）、PKCE や state が無ければ戻り先へエラー', async () => {
    const ctx = setup()
    const { body } = await register(ctx)
    const clientId = body.client_id as string
    const { challenge } = pkce()
    const wrongRedirect = await ctx.request(authorizeQuery(clientId, challenge, { redirect_uri: 'https://claude.ai/other' }))
    expect(wrongRedirect.status).toBe(400)
    expect(wrongRedirect.headers.get('location')).toBeNull()
    expect((await ctx.request(authorizeQuery('unknown-client', challenge))).status).toBe(400)
    for (const [extra, error] of [
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ state: undefined }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
    ] as const) {
      const res = await ctx.request(authorizeQuery(clientId, challenge, extra))
      expect(res.status, JSON.stringify(extra)).toBe(302)
      const location = new URL(res.headers.get('location')!)
      expect(location.searchParams.get('error')).toBe(error)
      expect(location.searchParams.get('iss')).toBe(PUBLIC)
    }
  })

  it('読み取りのみで許可すると、書き込みのツールは見えず、呼ぶとツールのエラー', async () => {
    const ctx = setup()
    const { tokens } = await connect(ctx, { readOnly: true })
    expect(tokens.scope).toBe('synapstor:read')
    const list = await mcp(ctx, tokens.access_token, 'tools/list')
    const names = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name).sort()
    expect(names).toEqual(['describe_schema', 'fetch_attachment', 'fetch_node', 'get_graph', 'list_revisions', 'search_index'])
    const call = await mcp(ctx, tokens.access_token, 'tools/call', { name: 'report_status', arguments: { target: 'session', action: 'start', title: 'x' } })
    expect(call.status).toBe(200)
    const result = ((await call.json()) as { result: { isError: boolean; content: Array<{ text: string }> } }).result
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('read-only')
  })

  it('使えない名前は確認画面に戻す', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const { body } = await register(ctx)
    const { challenge } = pkce()
    const consent = await openConsent(ctx, cookie, body.client_id as string, challenge)
    const res = await submitConsent(ctx, cookie, { request_id: consent.requestId, csrf_token: consent.csrf!, agent_name: 'Bad Name', decision: 'approve' })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('確認画面に戻る')
  })
})

describe('トークン', () => {
  it('PKCE の検証に失敗すると invalid_grant', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const { body } = await register(ctx)
    const clientId = body.client_id as string
    const { challenge } = pkce()
    const consent = await openConsent(ctx, cookie, clientId, challenge)
    const approved = await submitConsent(ctx, cookie, { request_id: consent.requestId, csrf_token: consent.csrf!, agent_name: 'claude-web', decision: 'approve' })
    const code = (await refreshUrl(approved)).searchParams.get('code')!
    const res = await ctx.request('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: pkce().verifier }))
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant')
  })

  it('コードの再利用は拒み、1 回目で出したトークンも止める', async () => {
    const ctx = setup()
    const { tokens, code, clientId, verifier } = await connect(ctx)
    expect((await mcp(ctx, tokens.access_token, 'tools/list')).status).toBe(200)
    const again = await ctx.request('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier }))
    expect(again.status).toBe(400)
    expect(((await again.json()) as { error: string }).error).toBe('invalid_grant')
    expect((await mcp(ctx, tokens.access_token, 'tools/list')).status).toBe(401)
    const refreshed = await ctx.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))
    expect(refreshed.status).toBe(400)
  })

  it('コードは 5 分で切れる', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const { body } = await register(ctx)
    const clientId = body.client_id as string
    const { verifier, challenge } = pkce()
    const consent = await openConsent(ctx, cookie, clientId, challenge)
    const approved = await submitConsent(ctx, cookie, { request_id: consent.requestId, csrf_token: consent.csrf!, agent_name: 'claude-web', decision: 'approve' })
    const code = (await refreshUrl(approved)).searchParams.get('code')!
    ctx.clock.advance(5 * 60_000 + 1_000)
    const res = await ctx.request('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier }))
    expect(res.status).toBe(400)
  })

  it('別のクライアントに出したコードは理由つきで拒み、コードは本来のクライアントで使える（貼った前後の空白は落とす）', async () => {
    const ctx = setup()
    const cookie = await login(ctx.synapstor)
    const first = (await register(ctx)).body.client_id as string
    // 同意の途中で登録し直したクライアント（Antigravity CLI のやり直し）
    const second = (await register(ctx)).body.client_id as string
    const { verifier, challenge } = pkce()
    const consent = await openConsent(ctx, cookie, first, challenge)
    const approved = await submitConsent(ctx, cookie, { request_id: consent.requestId, csrf_token: consent.csrf!, agent_name: 'antigravity', decision: 'approve' })
    const code = (await refreshUrl(approved)).searchParams.get('code')!
    const wrong = await ctx.request('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: second, code_verifier: verifier }))
    expect(wrong.status).toBe(400)
    const body = (await wrong.json()) as { error: string; error_description: string }
    expect(body.error).toBe('invalid_grant')
    expect(body.error_description).toContain('different client')
    const events = (await (await ctx.request('/api/auth/events', { headers: { cookie } })).json()) as ListAuthEventsResponse
    expect(events.items.some((e) => e.kind === 'oauth.token' && e.outcome === 'fail' && (e.detail ?? '').includes(first))).toBe(true)
    const ok = await ctx.request('/oauth/token', form({ grant_type: 'authorization_code', code: `  ${code}\n`, redirect_uri: CALLBACK, client_id: first, code_verifier: verifier }))
    expect(ok.status).toBe(200)
  })

  it('貼られた戻り先の URL からコードを取り出す', () => {
    expect(pastedCode(' abc_DEF-123 \n')).toBe('abc_DEF-123')
    expect(pastedCode('https://antigravity.google/oauth-callback?code=abc_DEF-123&state=s&iss=https%3A%2F%2Fx')).toBe('abc_DEF-123')
    expect(pastedCode('code=abc_DEF-123&state=s')).toBe('abc_DEF-123')
    expect(pastedCode(undefined)).toBeUndefined()
  })

  it('リフレッシュは入れ替え。30 秒以内の再送は通し、それ以降の再使用は系列ごと止める', async () => {
    const ctx = setup()
    const { tokens, clientId } = await connect(ctx)
    const refresh = (token: string) => ctx.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId }))
    const first = await refresh(tokens.refresh_token)
    expect(first.status).toBe(200)
    const second = (await first.json()) as { access_token: string; refresh_token: string }
    expect(second.refresh_token).not.toBe(tokens.refresh_token)
    expect((await mcp(ctx, second.access_token, 'tools/list')).status).toBe(200)
    const grantId = ctx.core.repos.oauth.listActiveGrants(ctx.clock.now().toISOString())[0]!.id
    const live = () => ctx.core.repos.oauth.countLiveRefreshTokens(grantId, ctx.clock.now().toISOString())
    expect(live()).toBe(1)
    // 応答を取りこぼしたクライアントの再送（猶予内）: 新しい組を返し、先に出した後継は取り消す
    ctx.clock.advance(10_000)
    const resent = await refresh(tokens.refresh_token)
    expect(resent.status).toBe(200)
    const third = (await resent.json()) as { access_token: string; refresh_token: string }
    expect(live()).toBe(1)
    expect((await mcp(ctx, second.access_token, 'tools/list')).status).toBe(401)
    expect((await mcp(ctx, third.access_token, 'tools/list')).status).toBe(200)
    // 猶予を過ぎた再使用は盗用とみなし、系列ごと止める
    ctx.clock.advance(25_000)
    const reused = await refresh(tokens.refresh_token)
    expect(reused.status).toBe(400)
    expect(((await reused.json()) as { error: string }).error).toBe('invalid_grant')
    expect((await mcp(ctx, third.access_token, 'tools/list')).status).toBe(401)
    expect((await refresh(third.refresh_token)).status).toBe(400)
    expect(live()).toBe(0)
    expect(ctx.core.repos.oauth.findGrant(grantId)!.revoked_at).not.toBeNull()
    const events = ctx.core.repos.oauth.listEvents({ limit: 50 })
    expect(events.some((e) => e.kind === 'oauth.refresh_reuse' && e.outcome === 'warn')).toBe(true)
  })

  it('期限切れのアクセストークンは 401 と WWW-Authenticate', async () => {
    const ctx = setup()
    const { tokens } = await connect(ctx)
    ctx.clock.advance(3601_000)
    const res = await mcp(ctx, tokens.access_token, 'tools/list')
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"')
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=')
  })

  it('期限だけが切れたアクセストークンは数えず、IP の予算が尽きていても 401（更新できるように）', async () => {
    const ctx = setup()
    const { tokens } = await connect(ctx)
    ctx.clock.advance(3601_000)
    const env = { incoming: { socket: { remoteAddress: '198.51.100.60' } } }
    const send = (token: string) => ctx.request('/mcp', { method: 'POST', headers: mcpHeaders(token), body: '{}' }, env)
    for (let i = 0; i < 30; i++) expect((await send('syn_bad')).status).toBe(401)
    expect((await send('syn_bad')).status).toBe(429)
    for (let i = 0; i < 5; i++) {
      const res = await send(tokens.access_token)
      expect(res.status).toBe(401)
      expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"')
    }
  })

  it('別のクライアントの client_id ではリフレッシュできない', async () => {
    const ctx = setup()
    const { tokens } = await connect(ctx)
    const { body: other } = await register(ctx)
    const res = await ctx.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: other.client_id as string }))
    expect(res.status).toBe(400)
  })

  it('大きすぎる本文は読み切らずに 413', async () => {
    const ctx = setup()
    const big = 'a='.concat('x'.repeat(100 * 1024))
    const res = await ctx.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: big })
    expect(res.status).toBe(413)
    // Content-Length を付けない（chunked の）本文でも止まる
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(new TextEncoder().encode('x'.repeat(16 * 1024)))
        controller.close()
      },
    })
    const chunked = await ctx.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: stream,
      duplex: 'half',
    } as RequestInit)
    expect(chunked.status).toBe(413)
  })

  it('form 以外の本文は拒む', async () => {
    const ctx = setup()
    const res = await ctx.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('invalid_request')
  })

  it('revoke（RFC 7009）: リフレッシュトークンを取り消すと系列ごと止まる', async () => {
    const ctx = setup()
    const { tokens, clientId } = await connect(ctx)
    const res = await ctx.request('/oauth/revoke', form({ token: tokens.refresh_token, client_id: clientId }))
    expect(res.status).toBe(200)
    expect((await mcp(ctx, tokens.access_token, 'tools/list')).status).toBe(401)
  })
})

describe('接続中のアプリと認証の記録（Web）', () => {
  it('一覧に出て、取り消せる。記録に秘密は入らない', async () => {
    const ctx = setup()
    const { tokens, cookie, code } = await connect(ctx)
    const list = (await (await ctx.request('/api/oauth/grants', { headers: { cookie } })).json()) as ListOAuthGrantsResponse
    expect(list.enabled).toBe(true)
    expect(list.items).toHaveLength(1)
    expect(list.items[0]).toMatchObject({ client_name: 'Claude', actor: 'agent:claude-web', redirect_hosts: ['claude.ai'], scopes: ['synapstor:read', 'synapstor:write'] })
    const revoked = await ctx.request(`/api/oauth/grants/${list.items[0]!.id}/revoke`, { method: 'POST', headers: { cookie, origin: PUBLIC } })
    expect(revoked.status).toBe(204)
    expect((await mcp(ctx, tokens.access_token, 'tools/list')).status).toBe(401)
    expect(((await (await ctx.request('/api/oauth/grants', { headers: { cookie } })).json()) as ListOAuthGrantsResponse).items).toHaveLength(0)

    const events = (await (await ctx.request('/api/auth/events', { headers: { cookie } })).json()) as ListAuthEventsResponse
    const kinds = events.items.map((e) => e.kind)
    for (const kind of ['login', 'oauth.register', 'oauth.consent', 'oauth.token', 'oauth.revoke']) expect(kinds).toContain(kind)
    const dump = JSON.stringify(events)
    for (const secret of [tokens.access_token, tokens.refresh_token, code]) expect(dump).not.toContain(secret)
  })

  it('auth_events は書き換えられず、90 日以内のものは消せない', () => {
    const ctx = setup()
    ctx.core.repos.oauth.appendEvent({ at: new Date().toISOString(), kind: 'login', outcome: 'ok' })
    const db = (ctx.core.repos as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
    expect(() => db.prepare(`UPDATE auth_events SET kind = 'x'`).run()).toThrow(/追記のみ/)
    expect(() => db.prepare('DELETE FROM auth_events').run()).toThrow(/90 日/)
    ctx.core.repos.oauth.appendEvent({ at: '2020-01-01T00:00:00.000Z', kind: 'login', outcome: 'ok' })
    expect(ctx.core.repos.oauth.purgeEventsOlderThan('2021-01-01T00:00:00.000Z')).toBe(1)
  })
})

describe('外向きの設定', () => {
  it('人の静的トークンは外から使えない（ループバックからは使える）', async () => {
    const ctx = setup()
    const human = issueApiToken(ctx.core, { actor: 'human:synaps' }).token
    const agent = issueApiToken(ctx.core, { actor: 'agent:gemini-cli' }).token
    // 外向きのホスト名宛て = プロキシ経由
    expect((await ctx.request('/api/nodes', { headers: { authorization: `Bearer ${human}` } })).status).toBe(403)
    expect((await ctx.request('/api/nodes', { headers: { authorization: `Bearer ${agent}` } })).status).toBe(200)
    // 同じ端末から直接
    expect((await ctx.synapstor.app.request('http://127.0.0.1:7777/api/nodes', { headers: { authorization: `Bearer ${human}` } })).status).toBe(200)
    expect((await ctx.synapstor.app.request('http://localhost:7777/api/nodes', { headers: { authorization: `Bearer ${human}` } }, { incoming: { socket: { remoteAddress: '::1' } } })).status).toBe(200)
    // ループバックからでも、転送のヘッダが付いていればプロキシ経由とみなす
    expect(
      (await ctx.synapstor.app.request('http://127.0.0.1:7777/api/nodes', { headers: { authorization: `Bearer ${human}`, 'x-forwarded-for': '203.0.113.1' } })).status,
    ).toBe(403)
    // ループバックの相手でも、Host がループバックの名前でなければ外（同じ端末のプロキシが X-Forwarded-For を付けない場合）
    const loopbackPeer = { incoming: { socket: { remoteAddress: '127.0.0.1' } } }
    expect((await ctx.request('/api/nodes', { headers: { authorization: `Bearer ${human}` } }, loopbackPeer)).status).toBe(403)
    // ループバックの名前の Host でも、相手がループバックでなければ外（ポートに直接届いた要求）
    expect(
      (await ctx.synapstor.app.request('http://127.0.0.1:7777/api/nodes', { headers: { authorization: `Bearer ${human}` } }, { incoming: { socket: { remoteAddress: '198.51.100.40' } } }))
        .status,
    ).toBe(403)
  })

  it('許可ホスト（Tailscale の IP など）宛ての人の静的トークンも外とみなす', async () => {
    const core = openSynapstorCore(':memory:', { rateLimit: false })
    const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null, allowedHosts: ['100.64.0.5'] } })
    cleanups.push(() => synapstor.close())
    const human = issueApiToken(core, { actor: 'human:synaps' }).token
    const res = await synapstor.app.request('http://100.64.0.5:7777/api/nodes', { headers: { authorization: `Bearer ${human}` } }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } })
    expect(res.status).toBe(403)
  })

  it('セキュリティのヘッダ（CSP・COOP・HSTS・no-store）', async () => {
    const ctx = setup()
    const res = await ctx.request('/.well-known/oauth-authorization-server')
    const csp = res.headers.get('content-security-policy')!
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("form-action 'self'")
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('strict-transport-security')).toContain('max-age=')
    const api = await ctx.request('/api/nodes')
    expect(api.headers.get('cache-control')).toBe('no-store')
    expect(api.headers.get('cross-origin-opener-policy')).toBe('same-origin')
    // /oauth/* はポップアップで開かれた際の window.opener を壊さないよう COOP を付けない
    const oauthRes = await ctx.request('/oauth/consent')
    expect(oauthRes.headers.get('cross-origin-opener-policy')).toBeNull()
  })

  it('外向きのホスト名は Host として受け付け、知らないホスト名は拒む', async () => {
    const ctx = setup()
    expect((await ctx.request('/.well-known/oauth-protected-resource')).status).toBe(200)
    expect((await ctx.synapstor.app.request('https://evil.example/.well-known/oauth-protected-resource')).status).toBe(403)
  })

  it('無効なトークンを繰り返す接続元は 429 になる（アカウントは締め出さない）', async () => {
    const ctx = setup()
    const env = { incoming: { socket: { remoteAddress: '198.51.100.20' } } }
    for (let i = 0; i < 30; i++) expect((await ctx.request('/mcp', { method: 'POST', headers: mcpHeaders('syn_bad'), body: '{}' }, env)).status).toBe(401)
    expect((await ctx.request('/mcp', { method: 'POST', headers: mcpHeaders('syn_bad'), body: '{}' }, env)).status).toBe(429)
    // 別の接続元は影響を受けない
    const other = { incoming: { socket: { remoteAddress: '198.51.100.21' } } }
    expect((await ctx.request('/mcp', { method: 'POST', headers: mcpHeaders('syn_bad'), body: '{}' }, other)).status).toBe(401)
  })

  it('publicUrl は https の origin だけ（http はループバックだけ）', () => {
    expect(() => resolveExposure({ publicUrl: 'http://syn.example.com' })).toThrow(/https/)
    expect(() => resolveExposure({ publicUrl: 'https://syn.example.com/base' })).toThrow(/origin/)
    expect(resolveExposure({ publicUrl: 'https://syn.example.com/' }).publicUrl).toBe('https://syn.example.com')
    expect(resolveExposure({ publicUrl: 'http://127.0.0.1:7777' }).oauth.enabled).toBe(true)
    expect(resolveExposure({}).oauth.enabled).toBe(false)
    expect(() => resolveExposure({ oauth: { enabled: true } })).toThrow(/publicUrl/)
    expect(() => resolveExposure({ trustProxy: ['10.0.0.0/8'] })).toThrow(/IP/)
  })
})

export type { SynapstorCore }
