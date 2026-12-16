import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ManualClock, openSynapstorCore } from '@synapstor/core'
import type { ConnectCodeResponse, ExchangeConnectCodeResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp } from './app.js'
import { ConnectCodeStore, issueApiToken, normalizeConnectCode } from './auth.js'
import { resolveExposure, type ExposeMode } from './config.js'
import type { CreateMcpServer } from './mcp-bridge.js'

/**
 * 端末をつなぐ（synapstor connect）: 人が出した 1 回限りのコードを、端末の CLI がクライアントごとの
 * agent トークンに換える。コードを出せるのは人だけ・1 回だけ・10 分だけ、外からの当て推量は回数で止まる、
 * 出たトークンは端末名に結び付き report_status の既定になる、を確かめる。
 */

const PUBLIC = 'https://syn.example.com'
const LOCAL = 'http://127.0.0.1:7777'
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function setup(options: { expose?: ExposeMode; publicUrl?: string | null } = {}) {
  const clock = new ManualClock()
  const core = openSynapstorCore(':memory:', { rateLimit: false, clock })
  const publicUrl = options.publicUrl === null ? undefined : (options.publicUrl ?? PUBLIC)
  const exposure = resolveExposure({ publicUrl, expose: options.expose })
  const seen: Array<{ actor: string; host: string | null | undefined }> = []
  const fakeMcp: CreateMcpServer = (_core, principal, opts) => {
    seen.push({ actor: principal.actor, host: opts.host })
    return new McpServer({ name: 'fake', version: '0.0.0' })
  }
  const synapstor = createApp({
    core,
    config: { humanName: 'synaps', webDistDir: null, eventsPollMs: 20, publicUrl: exposure.publicUrl, trustProxy: exposure.trustProxy, expose: exposure.expose, oauth: exposure.oauth },
    createMcpServer: fakeMcp,
  })
  cleanups.push(() => synapstor.close())
  const humanToken = issueApiToken(core, { actor: 'human:synaps' }).token
  const agentToken = issueApiToken(core, { actor: 'agent:gemini-cli' }).token
  const send = (origin: string) => (path: string, init: { method?: string; token?: string; body?: unknown } = {}) =>
    synapstor.app.request(`${origin}${path}`, {
      method: init.method ?? 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  return { core, clock, synapstor, humanToken, agentToken, seen, local: send(LOCAL), external: send(publicUrl ?? LOCAL) }
}

type Ctx = ReturnType<typeof setup>

async function issueCode(ctx: Ctx, body: Record<string, unknown> = {}): Promise<ConnectCodeResponse> {
  const res = await ctx.local('/api/connect-codes', { token: ctx.humanToken, body })
  expect(res.status).toBe(201)
  return (await res.json()) as ConnectCodeResponse
}

describe('端末をつなぐコード', () => {
  it('人がコードを出し、端末がクライアントごとのトークンに換える。トークンは端末名に結び付く', async () => {
    const ctx = setup()
    const issued = await issueCode(ctx)
    expect(issued.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    expect(issued.command).toBe(`synapstor connect ${PUBLIC} --code ${issued.code}`)

    // 区切りや小文字は無視して受ける（手で打ち写すため）
    const typed = issued.code.toLowerCase().replaceAll('-', ' ')
    const res = await ctx.external('/oauth/connect', { body: { code: typed, host: 'Synaps-MacBook.local', clients: ['claude-code', 'gemini-cli', 'claude-code'] } })
    expect(res.status).toBe(201)
    const body = (await res.json()) as ExchangeConnectCodeResponse
    expect(body.mcp_url).toBe(`${PUBLIC}/mcp`)
    expect(body.host).toBe('synaps-macbook')
    expect(body.tokens.map((t) => t.actor)).toEqual(['agent:synaps.claude-code.synaps-macbook', 'agent:synaps.gemini-cli.synaps-macbook'])

    const records = ctx.core.repos.tokens.list().filter((t) => t.host === 'synaps-macbook')
    expect(records.map((t) => t.role)).toEqual(['agent', 'agent'])
    expect(records.map((t) => t.issued_by)).toEqual(['human:synaps', 'human:synaps'])
    // 平文は DB に残らない
    expect(records.map((t) => t.token_sha256)).not.toContain(body.tokens[0]!.token)

    // 同じコードは 2 回使えない
    expect((await ctx.external('/oauth/connect', { body: { code: issued.code, host: 'other', clients: ['codex'] } })).status).toBe(401)

    // 出たトークンで /mcp に入ると、端末名が report_status の既定として渡る
    const mcp = await ctx.external('/mcp', { token: body.tokens[0]!.token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })
    expect(mcp.status).toBe(200)
    expect(ctx.seen.at(-1)).toEqual({ actor: 'agent:synaps.claude-code.synaps-macbook', host: 'synaps-macbook' })
  })

  it('画面で端末名を決めたコードは、端末の hostname より優先する', async () => {
    const ctx = setup()
    const issued = await issueCode(ctx, { host: 'Build Server' })
    expect(issued.host).toBe('build-server')
    const res = await ctx.external('/oauth/connect', { body: { code: issued.code, host: 'ip-10-0-0-12', clients: ['codex'] } })
    expect(((await res.json()) as ExchangeConnectCodeResponse).tokens[0]!.actor).toBe('agent:synaps.codex.build-server')
  })

  it('コードを出せるのは人だけ', async () => {
    const ctx = setup()
    expect((await ctx.local('/api/connect-codes', { token: ctx.agentToken, body: {} })).status).toBe(403)
    expect((await ctx.local('/api/connect-codes', { body: {} })).status).toBe(401)
    // 人のトークンでも外からは通らない（人の固定トークンはホストからだけ）
    expect((await ctx.external('/api/connect-codes', { token: ctx.humanToken, body: {} })).status).toBe(403)
  })

  it('10 分で切れる', async () => {
    const ctx = setup()
    const issued = await issueCode(ctx)
    ctx.clock.advance(10 * 60 * 1000 + 1)
    expect((await ctx.external('/oauth/connect', { body: { code: issued.code, host: 'laptop', clients: ['codex'] } })).status).toBe(401)
  })

  it('本文が不正ならコードを使わずに断る（打ち直せる）', async () => {
    const ctx = setup()
    const issued = await issueCode(ctx)
    expect((await ctx.external('/oauth/connect', { body: { code: issued.code, host: 'laptop', clients: ['vim'] } })).status).toBe(400)
    expect((await ctx.external('/oauth/connect', { body: { code: issued.code, host: 'laptop', clients: [] } })).status).toBe(400)
    expect((await ctx.external('/oauth/connect', { body: { code: issued.code, host: 'laptop', clients: ['codex'] } })).status).toBe(201)
  })

  it('端末名が決まらない要求は、コードを使わずに断る', async () => {
    const ctx = setup()
    const issued = await issueCode(ctx)
    expect((await ctx.external('/oauth/connect', { body: { code: issued.code, host: '...', clients: ['codex'] } })).status).toBe(400)
    expect((await ctx.external('/oauth/connect', { body: { code: issued.code, host: 'laptop', clients: ['codex'] } })).status).toBe(201)
  })

  it('人が端末名を決めて出したコードなら、同じ端末・同じクライアントの前のトークンを取り消して入れ替える', async () => {
    const ctx = setup()
    const exchange = async (codeHost: string | undefined, clients: string[]) =>
      (await (await ctx.external('/oauth/connect', { body: { code: (await issueCode(ctx, codeHost ? { host: codeHost } : {})).code, host: 'laptop', clients } })).json()) as ExchangeConnectCodeResponse
    const ping = (token: string) => ctx.external('/mcp', { token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })

    const first = await exchange(undefined, ['codex', 'claude-code'])
    // 端末側が名乗っただけの端末名では取り消さない（漏れたコードで別の端末の接続を切れないように）
    const claimed = await exchange(undefined, ['codex'])
    expect(claimed.revoked).toBe(0)
    expect((await ping(first.tokens[0]!.token)).status).toBe(200)

    const replaced = await exchange('laptop', ['codex'])
    expect(replaced.revoked).toBe(2)
    expect((await ping(first.tokens[0]!.token)).status).toBe(401)
    expect((await ping(claimed.tokens[0]!.token)).status).toBe(401)
    expect((await ping(replaced.tokens[0]!.token)).status).toBe(200)
    // 別のクライアントのトークンは残る
    expect((await ping(first.tokens[1]!.token)).status).toBe(200)
  })

  it('EXPOSE=connector でパスキーが無くても、外から交換できる（/mcp と同じ扱い）', async () => {
    const ctx = setup({ expose: 'connector' })
    const issued = await issueCode(ctx)
    expect((await ctx.external('/oauth/connect', { body: { code: issued.code, host: 'laptop', clients: ['codex'] } })).status).toBe(201)
    // コードを出す側（/api）は外からは閉じたまま
    expect((await ctx.external('/api/connect-codes', { body: {} })).status).toBe(403)
  })

  it('外からの当て推量は回数で止まる', async () => {
    const ctx = setup()
    const statuses: number[] = []
    for (let i = 0; i < 31; i++) {
      statuses.push((await ctx.external('/oauth/connect', { body: { code: 'AAAA-AAAA-AAAA', host: 'x', clients: ['codex'] } })).status)
    }
    // 1 回の失敗を 1 回だけ数える（2 回数えると 16 回目で止まる）
    expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true)
    expect(statuses.at(-1)).toBe(429)
  })
})

describe('ConnectCodeStore', () => {
  it('使われていないコードを出しすぎたら断る', () => {
    const store = new ConnectCodeStore(() => 0)
    for (let i = 0; i < 20; i++) expect(store.issue('human:synaps', null)).not.toBeNull()
    expect(store.issue('human:synaps', null)).toBeNull()
  })

  it('形の違うものは照合の前に弾く', () => {
    expect(normalizeConnectCode('abcd-efgh-jkmn')).toBe('ABCDEFGHJKMN')
    expect(normalizeConnectCode('ABCD-EFGH-JKM0')).toBeNull() // 0 は使わない
    expect(normalizeConnectCode('ABCD-EFGH')).toBeNull()
  })
})
