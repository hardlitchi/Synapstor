import { createHash, randomBytes } from 'node:crypto'
import { ManualClock, openSynapstorCore, type SynapstorCore } from '@synapstor/core'
import type {
  AuthMeResponse,
  ConnectCodeResponse,
  CreateUserResponse,
  ExchangeConnectCodeResponse,
  ListApiTokensResponse,
  ListUsersResponse,
  LoginTicketResponse,
  MutationResult,
  SuspendUserResponse,
  UpdateTokenOwnerResponse,
} from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type SynapstorApp } from './app.js'
import { issueApiToken } from './auth.js'
import { resolveExposure } from './config.js'

const PUBLIC = 'https://syn.example.com'
const LOCAL = 'http://127.0.0.1:7777'
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function setup() {
  const clock = new ManualClock()
  const core: SynapstorCore = openSynapstorCore(':memory:', { rateLimit: false, clock })
  const exposure = resolveExposure({ publicUrl: PUBLIC })
  const synapstor: SynapstorApp = createApp({
    core,
    config: {
      humanName: 'synaps',
      webDistDir: null,
      eventsPollMs: 20,
      publicUrl: exposure.publicUrl,
      trustProxy: exposure.trustProxy,
      oauth: exposure.oauth,
    },
  })
  cleanups.push(() => synapstor.close())

  // 外向きに関所が開くようオーナーのパスキーを 1 つだけシードする
  core.repos.webauthn.insert({
    id: '01JBQ7Z8Y6X5W4V3T2S1R0QPK0',
    actor: 'human:synaps',
    credential_id: 'owner-seeded-cred',
    public_key: 'AA',
    counter: 0,
    transports: [],
    user_handle: 'AA',
    name: 'Owner Key',
    backed_up: false,
    status: 'active',
    created_at: clock.now().toISOString(),
    last_used_at: null,
    revoked_at: null,
  })

  const req =
    (origin: string) =>
    (path: string, init: { method?: string; token?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
      const headers: Record<string, string> = { ...init.headers }
      if (init.token) headers.authorization = `Bearer ${init.token}`
      if (init.cookie) {
        headers.cookie = init.cookie
        if (init.method && init.method !== 'GET') headers.origin ??= origin
      }
      if (init.body !== undefined) headers['content-type'] ??= 'application/json'
      if (path === '/mcp') headers.accept ??= 'application/json, text/event-stream'
      return synapstor.app.request(`${origin}${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
      })
    }

  const loginLocal = async (actor?: 'human:synaps' | `human:${string}`) => {
    const { url } = synapstor.issueLoginUrl(LOCAL, actor ? { actor } : {})
    const res = await synapstor.app.request(url.replace(PUBLIC, LOCAL))
    expect(res.status).toBe(302)
    return res.headers.get('set-cookie')!.split(';')[0]!
  }

  return { core, clock, synapstor, local: req(LOCAL), external: req(PUBLIC), loginLocal }
}

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

async function issueOAuthTokensFor(
  ctx: ReturnType<typeof setup>,
  cookie: string,
  agentName = 'claude-web',
): Promise<{ access_token: string; refresh_token: string; client_id: string }> {
  const reg = await ctx.external('/oauth/register', {
    method: 'POST',
    headers: { origin: 'https://claude.ai' },
    body: { client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] },
  })
  const client_id = ((await reg.json()) as { client_id: string }).client_id
  const verifier = randomBytes(32).toString('base64url')
  const authRes = await ctx.external(
    `/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: CALLBACK,
      state: 'st1',
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
      resource: `${PUBLIC}/mcp`,
      scope: 'synapstor:read synapstor:write offline_access',
    })}`,
  )
  const consentPath = /url=([^"]+)"/.exec(await authRes.text())![1]!.replace(/&amp;/g, '&')
  const page = await ctx.external(consentPath, { cookie })
  const html = await page.text()
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(html)![1]!
  const requestId = new URL(consentPath, PUBLIC).searchParams.get('request')!
  const consent = await ctx.external('/oauth/consent', {
    method: 'POST',
    cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC },
    body: new URLSearchParams({ request_id: requestId, csrf_token: csrf, agent_name: agentName, decision: 'approve' }).toString(),
  })
  expect(consent.status).toBe(200)
  const returnUrl = /url=([^"]+)"/.exec(await consent.text())![1]!.replace(/&amp;/g, '&')
  const code = new URL(returnUrl).searchParams.get('code')!
  const tok = await ctx.external('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: CALLBACK,
      client_id,
      code_verifier: verifier,
      resource: `${PUBLIC}/mcp`,
    }).toString(),
  })
  expect(tok.status).toBe(200)
  return { ...((await tok.json()) as { access_token: string; refresh_token: string }), client_id }
}

describe('マルチユーザーとメンバー管理セキュリティ（decisions §30）', () => {
  it('メンバー管理はオーナー限定、一般メンバーは 403。知識操作（承認・保護・一覧）は全員フラット', async () => {
    const ctx = setup()
    const ownerCookie = await ctx.loginLocal()

    // オーナーが alice を登録して招待 URL を発行
    const created = await ctx.external('/api/users', {
      method: 'POST',
      cookie: ownerCookie,
      body: { actor: 'alice', display_name: 'Alice' },
    })
    expect(created.status).toBe(201)
    const body = (await created.json()) as CreateUserResponse
    expect(body.user).toMatchObject({ actor: 'human:alice', display_name: 'Alice', role: 'member', status: 'active' })
    expect(body.login_url).toMatch(/^https:\/\/syn\.example\.com\/login\?ticket=/)

    const aliceCookie = await ctx.loginLocal('human:alice')
    const me = (await (await ctx.external('/api/auth/me', { cookie: aliceCookie })).json()) as AuthMeResponse
    expect(me).toMatchObject({ actor: 'human:alice', role: 'human', display_name: 'Alice', user_role: 'member', is_owner: false, sponsor: 'human:alice' })

    // 一覧はログイン中の人間全員が見られる
    const listRes = await ctx.external('/api/users', { cookie: aliceCookie })
    expect(listRes.status).toBe(200)
    expect(((await listRes.json()) as ListUsersResponse).items.map((u) => u.actor).sort()).toEqual(['human:alice', 'human:synaps'])

    // 非オーナーはメンバー追加・停止・再開・他メンバー宛てチケット発行ができない（403）
    expect((await ctx.external('/api/users', { method: 'POST', cookie: aliceCookie, body: { actor: 'bob' } })).status).toBe(403)
    expect((await ctx.external('/api/users/human:synaps/suspend', { method: 'POST', cookie: aliceCookie })).status).toBe(403)
    expect((await ctx.external('/api/users/human:synaps/activate', { method: 'POST', cookie: aliceCookie })).status).toBe(403)
    expect((await ctx.external('/api/auth/tickets', { method: 'POST', cookie: aliceCookie, body: { actor: 'human:synaps' } })).status).toBe(403)

    // 自分自身のための端末追加チケットは一般メンバーでも出せる
    expect((await ctx.external('/api/auth/tickets', { method: 'POST', cookie: aliceCookie })).status).toBe(201)

    // 知識操作（提案の承認・保護切替）は一般メンバーでも実行できる（フラット信頼モデル）
    const spec = ctx.core.createNode({ actor: 'human:synaps', role: 'human' }, { path: '/spec/team', kind: 'spec', tldr: 'Team', body: '# Team\n', status: 'active' })
    const agentTok = issueApiToken(ctx.core, { actor: 'agent:synaps.claude', issuedBy: 'human:synaps' }).token
    const prop = await ctx.external(`/api/nodes/${spec.node.id}/mutations`, {
      method: 'POST',
      token: agentTok,
      body: { base_rev: 1, reason: 'update', tldr_unchanged_ack: true, ops: [{ op: 'append', text: '\nMore\n' }] },
    })
    expect(prop.status).toBe(200)
    const revId = ((await prop.json()) as MutationResult).revision.id
    expect((await ctx.external(`/api/proposals/${revId}/approve`, { method: 'POST', cookie: aliceCookie, body: {} })).status).toBe(200)
    expect((await ctx.external(`/api/nodes/${spec.node.id}/protect`, { method: 'POST', cookie: aliceCookie, body: { protected: true, base_rev: 2 } })).status).toBe(200)
  })

  it('/oauth/connect: 別ユーザーが同じ端末名で接続しても衝突せず、再接続時も他人のトークンを消さない', async () => {
    const ctx = setup()
    const ownerCookie = await ctx.loginLocal()
    await ctx.external('/api/users', { method: 'POST', cookie: ownerCookie, body: { actor: 'alice', display_name: 'Alice' } })
    const aliceCookie = await ctx.loginLocal('human:alice')

    const codeFor = async (cookie: string) =>
      ((await (await ctx.external('/api/connect-codes', { method: 'POST', cookie, body: { host: 'laptop' } })).json()) as ConnectCodeResponse).code

    const synapsRes = await ctx.external('/oauth/connect', { method: 'POST', body: { code: await codeFor(ownerCookie), clients: ['codex'] } })
    expect(synapsRes.status).toBe(201)
    const synapsBody = (await synapsRes.json()) as ExchangeConnectCodeResponse
    expect(synapsBody.tokens[0]!.actor).toBe('agent:synaps.codex.laptop')

    const aliceRes = await ctx.external('/oauth/connect', { method: 'POST', body: { code: await codeFor(aliceCookie), clients: ['codex'] } })
    expect(aliceRes.status).toBe(201)
    const aliceBody = (await aliceRes.json()) as ExchangeConnectCodeResponse
    expect(aliceBody.tokens[0]!.actor).toBe('agent:alice.codex.laptop')
    expect(aliceBody.revoked).toBe(0)

    // オーナーが再接続しても alice のトークンは失効しない
    const reconnect = await ctx.external('/oauth/connect', { method: 'POST', body: { code: await codeFor(ownerCookie), clients: ['codex'] } })
    const reconnectBody = (await reconnect.json()) as ExchangeConnectCodeResponse
    expect(reconnectBody.revoked).toBe(1)

    expect((await ctx.external('/mcp', { method: 'POST', token: synapsBody.tokens[0]!.token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(401)
    expect((await ctx.external('/mcp', { method: 'POST', token: reconnectBody.tokens[0]!.token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(200)
    expect((await ctx.external('/mcp', { method: 'POST', token: aliceBody.tokens[0]!.token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(200)
  })

  it('退職・停止時の一括キルスイッチ: 1 トランザクションでセッション・パスキー・本人と配下エージェントの全トークン・OAuth grant を即遮断する', async () => {
    const ctx = setup()
    const ownerCookie = await ctx.loginLocal()
    await ctx.external('/api/users', { method: 'POST', cookie: ownerCookie, body: { actor: 'alice', display_name: 'Alice' } })
    const aliceCookie = await ctx.loginLocal('human:alice')

    // alice のパスキー・静的トークン（本人 & 配下エージェント）・OAuth・保留中チケット/コードを用意
    ctx.core.repos.webauthn.insert({
      id: '01JBQ7Z8Y6X5W4V3T2S1R0QPK1',
      actor: 'human:alice',
      credential_id: 'alice-cred',
      public_key: 'AA',
      counter: 0,
      transports: [],
      user_handle: 'BB',
      name: 'Alice Mac',
      backed_up: false,
      status: 'active',
      created_at: ctx.clock.now().toISOString(),
      last_used_at: null,
      revoked_at: null,
    })
    const aliceHumanToken = issueApiToken(ctx.core, { actor: 'human:alice' }).token
    const aliceAgentToken = issueApiToken(ctx.core, { actor: 'agent:alice.cli', issuedBy: 'human:alice' }).token
    const ownerAgentToken = issueApiToken(ctx.core, { actor: 'agent:synaps.cli', issuedBy: 'human:synaps' }).token
    const aliceOAuth = await issueOAuthTokensFor(ctx, aliceCookie, 'alice-web')

    const pendingTicket = (await (await ctx.external('/api/auth/tickets', { method: 'POST', cookie: aliceCookie })).json()) as LoginTicketResponse
    const pendingConnect = (await (await ctx.external('/api/connect-codes', { method: 'POST', cookie: aliceCookie, body: {} })).json()) as ConnectCodeResponse

    // 停止前はすべて有効
    expect((await ctx.external('/api/nodes', { cookie: aliceCookie })).status).toBe(200)
    expect((await ctx.local('/api/nodes', { token: aliceHumanToken })).status).toBe(200)
    expect((await ctx.external('/mcp', { method: 'POST', token: aliceAgentToken, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(200)
    expect((await ctx.external('/mcp', { method: 'POST', token: aliceOAuth.access_token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(200)

    // オーナーが alice を停止（suspend）
    const suspendRes = await ctx.external('/api/users/human:alice/suspend', {
      method: 'POST',
      cookie: ownerCookie,
      body: { reason: '退職のため' },
    })
    expect(suspendRes.status).toBe(200)
    const suspended = (await suspendRes.json()) as SuspendUserResponse
    expect(suspended.user.status).toBe('suspended')
    expect(suspended.revoked).toEqual({ passkeys: 1, web_sessions: 1, api_tokens: 2, oauth_grants: 1 })

    // 停止された瞬間に alice の全経路が遮断される
    expect((await ctx.external('/api/nodes', { cookie: aliceCookie })).status).toBe(401)
    expect((await ctx.local('/api/nodes', { token: aliceHumanToken })).status).toBe(401)
    expect((await ctx.external('/mcp', { method: 'POST', token: aliceAgentToken, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(401)
    expect((await ctx.external('/mcp', { method: 'POST', token: aliceOAuth.access_token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(401)
    const refreshRes = await ctx.external('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: aliceOAuth.refresh_token, client_id: aliceOAuth.client_id }).toString(),
    })
    expect(refreshRes.status).toBe(400)
    expect((await ctx.external(new URL(pendingTicket.login_url).pathname + new URL(pendingTicket.login_url).search)).status).toBe(401)
    expect((await ctx.external('/oauth/connect', { method: 'POST', body: { code: pendingConnect.code, host: 'x', clients: ['codex'] } })).status).toBe(401)

    // オーナーが停止中の alice にチケットを出そうとしても拒まれる
    expect((await ctx.external('/api/auth/tickets', { method: 'POST', cookie: ownerCookie, body: { actor: 'human:alice' } })).status).toBe(403)
    // オーナー自身のエージェントやセッションは影響を受けない
    expect((await ctx.external('/mcp', { method: 'POST', token: ownerAgentToken, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(200)
    // 最後のアクティブオーナー自身は停止できない
    expect((await ctx.external('/api/users/human:synaps/suspend', { method: 'POST', cookie: ownerCookie })).status).toBe(403)

    // 再有効化しても古い資格情報は復活せず、新しい招待 URL を発行すれば復帰できる
    const actRes = await ctx.external('/api/users/human:alice/activate', { method: 'POST', cookie: ownerCookie })
    expect(actRes.status).toBe(200)
    expect((await ctx.external('/mcp', { method: 'POST', token: aliceAgentToken, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(401)
    const reinvite = await ctx.external('/api/auth/tickets', { method: 'POST', cookie: ownerCookie, body: { actor: 'human:alice' } })
    expect(reinvite.status).toBe(201)
  })

  it('Web（Cookie）から接続トークンの所有者を設定・変更でき、認証時の sponsor と停止時の一括失効に即反映される', async () => {
    const ctx = setup()
    const ownerCookie = await ctx.loginLocal()
    await ctx.external('/api/users', { method: 'POST', cookie: ownerCookie, body: { actor: 'alice', display_name: 'Alice' } })
    const aliceCookie = await ctx.loginLocal('human:alice')

    const ownerHumanToken = issueApiToken(ctx.core, { actor: 'human:synaps' }).token
    const legacy = issueApiToken(ctx.core, { actor: 'agent:legacy-gemini', label: 'legacy', host: 'mini', issuedBy: null })

    // 一覧はオーナーも一般メンバーも Cookie で見られるが、平文もハッシュも含まない
    const ownerListRes = await ctx.external('/api/tokens', { cookie: ownerCookie })
    expect(ownerListRes.status).toBe(200)
    const ownerList = (await ownerListRes.json()) as ListApiTokensResponse
    const target = ownerList.items.find((t) => t.id === legacy.record.id)
    expect(target).toMatchObject({ id: legacy.record.id, actor: 'agent:legacy-gemini', issued_by: null, host: 'mini' })
    expect('token_sha256' in (target as unknown as Record<string, unknown>)).toBe(false)
    expect((await ctx.external('/api/tokens', { cookie: aliceCookie })).status).toBe(200)

    // 変更前は sponsor が null
    const meBefore = (await (await ctx.external('/api/auth/me', { token: legacy.token })).json()) as AuthMeResponse
    expect(meBefore.sponsor).toBeNull()

    // 一般メンバーや人の Bearer トークンからは所有者を変更できない
    expect((await ctx.external(`/api/tokens/${legacy.record.id}/owner`, { method: 'POST', cookie: aliceCookie, body: { owner: 'human:alice' } })).status).toBe(403)
    expect((await ctx.local(`/api/tokens/${legacy.record.id}/owner`, { method: 'POST', token: ownerHumanToken, body: { owner: 'human:alice' } })).status).toBe(403)

    // オーナーが Web（Cookie）から所有者を human:alice に設定
    const setRes = await ctx.external(`/api/tokens/${legacy.record.id}/owner`, {
      method: 'POST',
      cookie: ownerCookie,
      body: { owner: 'human:alice' },
    })
    expect(setRes.status).toBe(200)
    const updated = (await setRes.json()) as UpdateTokenOwnerResponse
    expect(updated.token.issued_by).toBe('human:alice')

    // 次の認証から即座に sponsor が human:alice になる
    const meAfter = (await (await ctx.external('/api/auth/me', { token: legacy.token })).json()) as AuthMeResponse
    expect(meAfter.sponsor).toBe('human:alice')

    // human:alice を停止すると、所有者を移したトークンも即座に 401 で遮断される
    const suspendRes = await ctx.external('/api/users/human:alice/suspend', { method: 'POST', cookie: ownerCookie })
    expect(suspendRes.status).toBe(200)
    expect((await ctx.external('/api/auth/me', { token: legacy.token })).status).toBe(401)
  })
})
