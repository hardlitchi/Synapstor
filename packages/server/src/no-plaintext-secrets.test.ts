// 発行した秘密（Web セッション・CSRF・ログインチケット・OAuth のコードとトークン・接続コードと接続トークン）の平文が、
// SQLite のどの表のどの列にも残らないことを確かめる。保存先を差し替えたり書き換えたりしたときに、平文が紛れ込む回帰を拾うため。
// 表と列は sqlite_master から全部読む（新しい表が増えても、ここを直さずに検査に入る）。
import { randomBytes } from 'node:crypto'
import { openSynapstorCore, type SqliteRepositories } from '@synapstor/core'
import type { ConnectCodeResponse, ExchangeConnectCodeResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp } from './app.js'
import { issueApiToken } from './auth.js'
import { resolveExposure } from './config.js'
import { s256 } from './oauth/service.js'

// ループバックの publicUrl なら OAuth が有効になり、app.request()（ソケットなし）はこの端末からの要求になる
const BASE = 'http://127.0.0.1:7777'
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function setup() {
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const exposure = resolveExposure({ publicUrl: BASE })
  const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null, eventsPollMs: 20, publicUrl: exposure.publicUrl, oauth: exposure.oauth } })
  cleanups.push(() => synapstor.close())
  expect(synapstor.oauth).not.toBeNull()
  const request = (path: string, init: RequestInit = {}) => synapstor.app.request(`${BASE}${path}`, init)
  return { core, synapstor, request }
}

const form = (data: Record<string, string>, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(data).toString(),
})

/** 全表・全 TEXT/BLOB 列の値を集める（FTS の影の表も含む。本文が入るだけで秘密は入らないはず）。 */
function allStoredValues(repos: SqliteRepositories): Array<{ where: string; value: string }> {
  const db = repos.db
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>
  const out: Array<{ where: string; value: string }> = []
  for (const { name } of tables) {
    // 仮想表（FTS5）そのものは影の表を読めば足りる。列の型宣言が無いこともあるので、型ではなく値で判定する
    const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) {
        if (typeof value === 'string') out.push({ where: `${name}.${column}`, value })
        else if (value instanceof Uint8Array) out.push({ where: `${name}.${column}`, value: Buffer.from(value).toString('latin1') })
      }
    }
  }
  return out
}

/** 接頭辞（syn_ など）を外した中身でも探す。接頭辞を付け替えて保存した、という形の漏れも拾うため。 */
function needlesOf(secret: string): string[] {
  const core = secret.replace(/^syn_(at_|rt_)?/, '')
  return [...new Set([secret, core])].filter((s) => s.length >= 16)
}

describe('平文の秘密が DB に残らない', () => {
  it('ログイン・同意・OAuth・接続コード・接続トークンを一通り発行しても、どの列にも平文が無い', async () => {
    const ctx = setup()
    const secrets: Record<string, string> = {}

    // 静的な接続トークン（人・エージェント）
    secrets.humanToken = issueApiToken(ctx.core, { actor: 'human:synaps' }).token
    secrets.agentToken = issueApiToken(ctx.core, { actor: 'agent:gemini-cli', label: 'gemini' }).token

    // ログインチケット → Web セッション（Cookie）
    const { url } = ctx.synapstor.issueLoginUrl(BASE)
    secrets.loginTicket = new URL(url).searchParams.get('ticket')!
    const loggedIn = await ctx.synapstor.app.request(url)
    expect(loggedIn.status).toBe(302)
    const cookie = (loggedIn.headers.get('set-cookie') ?? '').split(';')[0]!
    secrets.webSession = decodeURIComponent(cookie.split('=').slice(1).join('='))

    // 画面から出す別端末用のチケット
    const ticketRes = await ctx.request('/api/auth/tickets', { method: 'POST', headers: { cookie, origin: BASE, 'content-type': 'application/json' }, body: '{}' })
    expect(ticketRes.status).toBe(201)
    secrets.handoffTicket = new URL(((await ticketRes.json()) as { login_url: string }).login_url).searchParams.get('ticket')!

    // 接続コード → 接続トークン
    const codeRes = await ctx.request('/api/connect-codes', { method: 'POST', headers: { authorization: `Bearer ${secrets.humanToken}`, 'content-type': 'application/json' }, body: '{}' })
    expect(codeRes.status).toBe(201)
    secrets.connectCode = ((await codeRes.json()) as ConnectCodeResponse).code
    const exchanged = await ctx.request('/oauth/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: secrets.connectCode, host: 'laptop', clients: ['claude-code'] }),
    })
    expect(exchanged.status).toBe(201)
    secrets.connectToken = ((await exchanged.json()) as ExchangeConnectCodeResponse).tokens[0]!.token

    // OAuth: 登録 → authorize → 同意（CSRF） → コード → access / refresh → refresh で回す
    const registered = await ctx.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://claude.ai' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }),
    })
    expect(registered.status).toBe(201)
    const clientId = ((await registered.json()) as { client_id: string }).client_id
    const verifier = randomBytes(32).toString('base64url')
    secrets.pkceVerifier = verifier
    const authorize = await ctx.request(
      `/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: CALLBACK,
        state: 'st-123',
        code_challenge: s256(verifier),
        code_challenge_method: 'S256',
        resource: `${BASE}/mcp`,
        scope: 'synapstor:read synapstor:write offline_access',
      })}`,
    )
    expect(authorize.status).toBe(200)
    const consentPath = /url=([^"]+)"/.exec(await authorize.text())![1]!.replace(/&amp;/g, '&')
    const requestId = new URL(consentPath, BASE).searchParams.get('request')!
    const page = await ctx.request(consentPath, { headers: { cookie } })
    expect(page.status).toBe(200)
    secrets.csrf = /name="csrf_token" value="([^"]+)"/.exec(await page.text())![1]!
    const approved = await ctx.request(
      '/oauth/consent',
      form({ request_id: requestId, csrf_token: secrets.csrf, agent_name: 'claude-web', decision: 'approve' }, { cookie, origin: BASE }),
    )
    expect(approved.status).toBe(200)
    const returnUrl = /url=([^"]+)"/.exec(await approved.text())![1]!.replace(/&amp;/g, '&')
    secrets.authCode = new URL(returnUrl).searchParams.get('code')!
    const tokenRes = await ctx.request(
      '/oauth/token',
      form({ grant_type: 'authorization_code', code: secrets.authCode, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }),
    )
    expect(tokenRes.status).toBe(200)
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string }
    secrets.accessToken = tokens.access_token
    secrets.refreshToken = tokens.refresh_token
    const refreshed = await ctx.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))
    expect(refreshed.status).toBe(200)
    const rotated = (await refreshed.json()) as { access_token: string; refresh_token: string }
    secrets.accessToken2 = rotated.access_token
    secrets.refreshToken2 = rotated.refresh_token

    // 発行したものを使っておく（last_used_at などの更新の経路でも平文を書かないか）
    expect((await ctx.request('/api/nodes', { headers: { authorization: `Bearer ${secrets.agentToken}` } })).status).toBe(200)
    expect((await ctx.request('/api/nodes', { headers: { cookie } })).status).toBe(200)

    for (const [name, value] of Object.entries(secrets)) expect(value, `${name} を取り出せていない`).toBeTruthy()

    const stored = allStoredValues(ctx.core.repos as SqliteRepositories)
    // 走査が空振りしていないこと（秘密のハッシュを入れる表に行がある）
    const where = new Set(stored.map((s) => s.where.split('.')[0]))
    for (const table of ['api_tokens', 'web_sessions', 'oauth_codes', 'oauth_tokens', 'auth_events']) expect(where.has(table), `${table} に行が無い`).toBe(true)

    const leaks: string[] = []
    for (const [name, secret] of Object.entries(secrets)) {
      for (const needle of needlesOf(secret)) {
        for (const { where: at, value } of stored) if (value.includes(needle)) leaks.push(`${name} → ${at}`)
      }
    }
    expect(leaks, '平文の秘密が DB に残っています。保存はハッシュ（sha256）だけにしてください').toEqual([])
  })
})
