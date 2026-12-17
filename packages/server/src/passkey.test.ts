import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ManualClock, openSynapstorCore, type SynapstorCore } from '@synapstor/core'
import { parseActor } from '@synapstor/shared'
import type { ApiErrorResponse, AuthMeResponse, ListAuthEventsResponse, ListPasskeysResponse, LoginTicketResponse, PasskeyRegisteredResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type SynapstorApp } from './app.js'
import { issueApiToken } from './auth.js'
import { resolveExposure, type ExposeMode } from './config.js'
import { CHALLENGE_TTL_MS, ChallengeStore, normalizePasskeyName, relyingPartyFor } from './passkey.js'

/**
 * パスキー（WebAuthn）の登録・ログインと、外に出す範囲（SYNAPSTOR_EXPOSE）の関所。
 *
 * ブラウザの代わりに、node:crypto で ES256 の鍵を持つ小さな認証器（SoftAuthenticator）を作り、
 * 本物と同じ形の attestation（fmt: none）と assertion を組み立てる。署名・RP ID のハッシュ・フラグ・
 * カウンタを自分で決められるので、ユーザー検証なし・カウンタの巻き戻り（複製）などの悪い応答も作れる。
 */

const PUBLIC = 'https://syn.example.com'
const LOCAL = 'http://127.0.0.1:7777'
const COOKIE = '__Host-synapstor_session'
const PREAUTH = '__Host-synapstor_webauthn'
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

// --- 小さな CBOR（attestationObject と COSE の鍵に要る分だけ） ---------------------------------

function cborHead(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n])
  if (n < 0x10000) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff])
  const b = Buffer.alloc(5)
  b[0] = (major << 5) | 26
  b.writeUInt32BE(n, 1)
  return b
}

type Cbor = number | string | Buffer | Map<Cbor, Cbor>

function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value)
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8')
    return Buffer.concat([cborHead(3, bytes.length), bytes])
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value])
  const parts = [cborHead(5, value.size)]
  for (const [k, v] of value) parts.push(cbor(k), cbor(v))
  return Buffer.concat(parts)
}

const b64url = (b: Buffer) => b.toString('base64url')
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest()

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_AT = 0x40

/** ソフトウェアの認証器（resident key・ES256）。 */
class SoftAuthenticator {
  readonly credentialId = randomBytes(16)
  private readonly privateKey: KeyObject
  private readonly publicKey: KeyObject
  userHandle: string | null = null

  constructor(
    public counter = 0,
    /** 毎回カウンタを進めるか（同期されるパスキーは 0 のまま）。 */
    private readonly step = 1,
  ) {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    this.privateKey = pair.privateKey
    this.publicKey = pair.publicKey
  }

  get id(): string {
    return b64url(this.credentialId)
  }

  private cose(): Buffer {
    const jwk = this.publicKey.export({ format: 'jwk' })
    return cbor(
      new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    )
  }

  private authData(rpId: string, flags: number, withCredential: boolean): Buffer {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(this.counter)
    // TS 5.9 以降は Buffer の土台（ArrayBuffer / SharedArrayBuffer）を型で区別する。最初の要素から狭く推論させない
    const parts: Buffer[] = [sha(rpId), Buffer.from([flags]), count]
    if (withCredential) {
      const len = Buffer.alloc(2)
      len.writeUInt16BE(this.credentialId.length)
      parts.push(Buffer.alloc(16), len, this.credentialId, this.cose())
    }
    return Buffer.concat(parts)
  }

  /** navigator.credentials.create の結果（RegistrationResponseJSON）。 */
  create(options: { challenge: string; rp: { id?: string }; user: { id: string } }, init: { origin?: string; flags?: number } = {}) {
    this.userHandle = options.user.id
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin: init.origin ?? PUBLIC, crossOrigin: false }))
    const authData = this.authData(options.rp.id!, init.flags ?? FLAG_UP | FLAG_UV | FLAG_AT, true)
    const attestationObject = cbor(
      new Map<Cbor, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    )
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: { clientDataJSON: b64url(clientData), attestationObject: b64url(attestationObject), transports: ['internal', 'hybrid'] },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    }
  }

  /** navigator.credentials.get の結果（AuthenticationResponseJSON）。 */
  get(options: { challenge: string; rpId?: string }, init: { origin?: string; flags?: number; counter?: number } = {}) {
    this.counter = init.counter ?? this.counter + this.step
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: init.origin ?? PUBLIC, crossOrigin: false }))
    const authData = this.authData(options.rpId!, init.flags ?? FLAG_UP | FLAG_UV, false)
    const signature = sign('sha256', Buffer.concat([authData, sha(clientData)]), this.privateKey)
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        userHandle: this.userHandle ?? undefined,
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    }
  }
}

// --- 組み立て -----------------------------------------------------------------------

type Env = { incoming: { socket: { remoteAddress: string } } }

function setup(options: { expose?: ExposeMode; publicUrl?: string | null; web?: boolean; allowInsecureHttp?: boolean } = {}) {
  const clock = new ManualClock()
  const core = openSynapstorCore(':memory:', { rateLimit: false, clock })
  const publicUrl = options.publicUrl === null ? undefined : (options.publicUrl ?? PUBLIC)
  const exposure = resolveExposure({ publicUrl, expose: options.expose, ...(options.allowInsecureHttp ? { allowInsecureHttp: true } : {}) })
  let webDistDir: string | null = null
  if (options.web) {
    webDistDir = mkdtempSync(join(tmpdir(), 'synapstor-web-'))
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><title>Synapstor</title><div id="app"></div>')
    const dir = webDistDir
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  }
  const synapstor = createApp({
    core,
    config: { humanName: 'synaps', webDistDir, eventsPollMs: 20, publicUrl: exposure.publicUrl, trustProxy: exposure.trustProxy, expose: exposure.expose, oauth: exposure.oauth },
  })
  cleanups.push(() => synapstor.close())
  return { core, clock, synapstor, ...clients(synapstor, publicUrl ?? LOCAL) }
}

function clients(synapstor: SynapstorApp, origin: string) {
  /** 外（プロキシ越し）からの要求: 外向きのホスト名宛て。 */
  const external = (path: string, init: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}, env?: Env) => {
    const headers: Record<string, string> = { ...init.headers }
    if (init.cookie) headers.cookie = init.cookie
    if (init.method && init.method !== 'GET') headers.origin ??= origin
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    return synapstor.app.request(`${origin}${path}`, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }, env)
  }
  /** この端末から直接の要求（ループバックの Host、転送ヘッダなし）。 */
  const local = (path: string, init: { method?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...init.headers }
    if (init.cookie) headers.cookie = init.cookie
    if (init.method && init.method !== 'GET') headers.origin ??= LOCAL
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    return synapstor.app.request(`${LOCAL}${path}`, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) })
  }
  return { external, local }
}

type Ctx = ReturnType<typeof setup>

/** 応答の JSON。中身の形はテストの中で確かめるので、ここでは型を付けない。 */
async function json(res: Response | Promise<Response>): Promise<any> {
  return (await res).json()
}

function cookieFrom(res: Response, name: string): string | null {
  for (const line of res.headers.getSetCookie()) {
    if (line.startsWith(`${name}=`) && !line.startsWith(`${name}=;`)) return line.split(';')[0]!
  }
  return null
}

/** ログイン URL を外から開く（初期設定・復旧と同じ道筋）。 */
async function ticketLoginFromOutside(ctx: Ctx): Promise<string> {
  const { url } = ctx.synapstor.issueLoginUrl(LOCAL)
  const path = new URL(url).pathname + new URL(url).search
  const res = await ctx.external(path)
  expect(res.status).toBe(302)
  return cookieFrom(res, COOKIE)!
}

async function ticketLoginLocal(ctx: Ctx): Promise<string> {
  const { url } = ctx.synapstor.issueLoginUrl(LOCAL)
  const res = await ctx.local(new URL(url).pathname + new URL(url).search)
  expect(res.status).toBe(302)
  return cookieFrom(res, COOKIE)!
}

async function registerPasskey(ctx: Ctx, cookie: string, authenticator = new SoftAuthenticator(), name?: string) {
  const options = await ctx.external('/api/auth/passkeys/register/options', { method: 'POST', cookie })
  expect(options.status).toBe(200)
  const response = authenticator.create(await json(options))
  const res = await ctx.external('/api/auth/passkeys/register/verify', { method: 'POST', cookie, body: { response, ...(name ? { name } : {}) } })
  return { res, authenticator }
}

async function passkeyLogin(ctx: Ctx, authenticator: SoftAuthenticator, init: Parameters<SoftAuthenticator['get']>[1] = {}) {
  const options = await ctx.external('/api/auth/passkeys/login/options', { method: 'POST' })
  expect(options.status).toBe(200)
  const preauth = cookieFrom(options, PREAUTH)!
  expect(preauth).toBeTruthy()
  const response = authenticator.get(await json(options), init)
  const res = await ctx.external('/api/auth/passkeys/login/verify', { method: 'POST', cookie: preauth, body: response })
  return { res, session: cookieFrom(res, COOKIE), preauth, response }
}

async function events(ctx: Ctx, cookie: string) {
  return ((await json(ctx.local('/api/auth/events', { cookie }))) as ListAuthEventsResponse).items
}

// --- 登録 -----------------------------------------------------------------------

describe('パスキーの登録', () => {
  it('外からチケットで入ると登録しかできず、登録し終えるとふつうのセッションになる', async () => {
    const ctx = setup()
    const cookie = await ticketLoginFromOutside(ctx)
    const me = (await json(ctx.external('/api/auth/me', { cookie }))) as AuthMeResponse
    expect(me.scope).toBe('enroll')
    // 登録するまでは、ナレッジにも同意にも届かない
    expect((await ctx.external('/api/nodes', { cookie })).status).toBe(403)

    const { res } = await registerPasskey(ctx, cookie, undefined, 'iPhone')
    expect(res.status).toBe(201)
    const registered = (await res.json()) as PasskeyRegisteredResponse
    expect(registered.passkey.name).toBe('iPhone')
    expect(registered.web_available).toBe(true)
    expect(((await json(ctx.external('/api/auth/me', { cookie }))) as AuthMeResponse).scope).toBe('full')
    expect((await ctx.external('/api/nodes', { cookie })).status).toBe(200)

    // DB には公開鍵だけ。秘密の鍵は送られない
    const stored = ctx.core.repos.webauthn.listActive()
    expect(stored).toHaveLength(1)
    expect(stored[0]!.transports).toEqual(['internal', 'hybrid'])
    const list = (await json(ctx.external('/api/auth/passkeys', { cookie }))) as ListPasskeysResponse
    expect(list.rp_id).toBe('syn.example.com')
    expect(list.items.map((p) => p.name)).toEqual(['iPhone'])
    expect(JSON.stringify(list)).not.toContain(stored[0]!.public_key)
  })

  it('enroll のセッションではノードの保護を立てられない', async () => {
    const ctx = setup()
    const node = ctx.core.createNode(parseActor('agent:gemini-cli'), { path: '/notes/rules', kind: 'memory', tldr: 't', body: 'x' })
    const cookie = await ticketLoginFromOutside(ctx)
    const res = await ctx.external(`/api/nodes/${node.node.id}/protect`, { method: 'POST', cookie, body: { protected: true, base_rev: 1 } })
    expect(res.status).toBe(403)
    expect(ctx.core.repos.nodes.findById(node.node.id)?.protected).toBe(false)
  })

  it('パスキーがあると、ふつうのチケットでは外から 2 つ目を足せない（--recover か、ログイン済みの画面から出したものだけ）', async () => {
    const ctx = setup()
    const first = await ticketLoginFromOutside(ctx)
    expect((await registerPasskey(ctx, first)).res.status).toBe(201)

    // 起動ログやふだんの login-url の URL が漏れても、外からは入れない
    const plain = ctx.synapstor.issueLoginUrl(LOCAL)
    const refused = await ctx.external(new URL(plain.url).pathname + new URL(plain.url).search)
    expect(refused.status).toBe(403)
    expect(cookieFrom(refused, COOKIE)).toBeNull()
    // チケットは使い切られ、同じ URL をこの端末から開き直しても通らない
    expect((await ctx.local(new URL(plain.url).pathname + new URL(plain.url).search)).status).toBe(401)

    // ホストで --recover を付けたものは通り、登録しか許されない enroll になる
    const recover = ctx.synapstor.issueLoginUrl(LOCAL, { recover: true })
    const res = await ctx.external(new URL(recover.url).pathname + new URL(recover.url).search)
    expect(res.status).toBe(302)
    const cookie = cookieFrom(res, COOKIE)!
    expect(((await json(ctx.external('/api/auth/me', { cookie }))) as AuthMeResponse).scope).toBe('enroll')

    // パスキーでログイン済みの画面から出した URL は、別の端末を足すためのものなので通る
    const issued = (await json(ctx.external('/api/auth/tickets', { method: 'POST', cookie: first }))) as { login_url: string }
    const fromUi = await ctx.external(new URL(issued.login_url).pathname + new URL(issued.login_url).search)
    expect(fromUi.status).toBe(302)
  })

  it('パスキーが 0 件の enroll は、スマホへ渡す URL（ふつうのチケット）を出せ、スマホで開くと enroll になる', async () => {
    const ctx = setup()
    const pc = await ticketLoginFromOutside(ctx)
    const me = (await json(ctx.external('/api/auth/me', { cookie: pc }))) as AuthMeResponse
    expect(me.handoff_available).toBe(true)

    // recover を頼んでも、enroll から出るのはふつうのチケット
    const res = await ctx.external('/api/auth/tickets', { method: 'POST', cookie: pc, body: { recover: true } })
    expect(res.status).toBe(201)
    const issued = (await res.json()) as LoginTicketResponse
    expect(issued.login_url).toMatch(/^https:\/\/syn\.example\.com\/login\?ticket=/)
    expect(issued.handoff).toBe('passkey')
    const ttl = Date.parse(issued.expires_at) - ctx.clock.now().getTime()
    expect(ttl).toBe(10 * 60 * 1000)

    // スマホ（外）で開くと enroll。登録すれば full に上がる
    const phoneRes = await ctx.external(new URL(issued.login_url).pathname + new URL(issued.login_url).search)
    expect(phoneRes.status).toBe(302)
    const phone = cookieFrom(phoneRes, COOKIE)!
    expect(((await json(ctx.external('/api/auth/me', { cookie: phone }))) as AuthMeResponse).scope).toBe('enroll')
    expect((await registerPasskey(ctx, phone, undefined, 'iPhone')).res.status).toBe(201)
    expect(((await json(ctx.external('/api/auth/me', { cookie: phone }))) as AuthMeResponse).scope).toBe('full')

    // 記録には handoff と残る。チケットの平文は残さない
    const recorded = await events(ctx, phone)
    const handoff = recorded.find((e) => e.kind === 'login.ticket' && e.detail === 'handoff')
    expect(handoff?.outcome).toBe('ok')
    expect(JSON.stringify(recorded)).not.toContain(new URL(issued.login_url).searchParams.get('ticket')!)
    expect(recorded.some((e) => e.kind === 'login.ticket' && e.detail === 'recover')).toBe(false)

    // スマホで登録が済んだので、PC の enroll はもう URL を出せない（パスキーがある）
    expect(((await json(ctx.external('/api/auth/me', { cookie: pc }))) as AuthMeResponse).handoff_available).toBe(false)
    expect((await ctx.external('/api/auth/tickets', { method: 'POST', cookie: pc })).status).toBe(403)
  })

  it('パスキーがある復旧の enroll（--recover で入った）からは、スマホへ渡す URL を出せない', async () => {
    const ctx = setup()
    const first = await ticketLoginFromOutside(ctx)
    expect((await registerPasskey(ctx, first)).res.status).toBe(201)
    const recover = ctx.synapstor.issueLoginUrl(LOCAL, { recover: true })
    const res = await ctx.external(new URL(recover.url).pathname + new URL(recover.url).search)
    const cookie = cookieFrom(res, COOKIE)!
    const me = (await json(ctx.external('/api/auth/me', { cookie }))) as AuthMeResponse
    expect(me.scope).toBe('enroll')
    expect(me.handoff_available).toBe(false)

    const refused = await ctx.external('/api/auth/tickets', { method: 'POST', cookie, body: { recover: true } })
    expect(refused.status).toBe(403)
    const body = (await refused.json()) as ApiErrorResponse
    expect(body.error.message).toContain('login-url --recover')
    const recorded = await events(ctx, first)
    expect(recorded.some((e) => e.kind === 'login.ticket' && e.outcome === 'fail' && e.detail?.startsWith('handoff refused'))).toBe(true)
    // EXPOSE=connector でも同じく断る（関所は通るが、中で断る）
    const connector = setup({ expose: 'connector' })
    const c1 = await ticketLoginFromOutside(connector)
    expect((await registerPasskey(connector, c1)).res.status).toBe(201)
    const r = connector.synapstor.issueLoginUrl(LOCAL, { recover: true })
    const c2 = cookieFrom(await connector.external(new URL(r.url).pathname + new URL(r.url).search), COOKIE)!
    expect((await connector.external('/api/auth/tickets', { method: 'POST', cookie: c2 })).status).toBe(403)
  })

  it('enroll からスマホへ渡す URL は、セッションごとに 10 分で 5 回まで', async () => {
    const ctx = setup()
    const cookie = await ticketLoginFromOutside(ctx)
    for (let i = 0; i < 5; i++) expect((await ctx.external('/api/auth/tickets', { method: 'POST', cookie })).status).toBe(201)
    const limited = await ctx.external('/api/auth/tickets', { method: 'POST', cookie })
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    // 別の enroll セッションは別に数える
    const other = await ticketLoginFromOutside(ctx)
    expect((await ctx.external('/api/auth/tickets', { method: 'POST', cookie: other })).status).toBe(201)
    // 時間が経てば戻る
    ctx.clock.advance(10 * 60 * 1000)
    expect((await ctx.external('/api/auth/tickets', { method: 'POST', cookie })).status).toBe(201)
    const recorded = await events(ctx, await ticketLoginLocal(ctx))
    expect(recorded.filter((e) => e.kind === 'login.ticket' && e.detail === 'handoff')).toHaveLength(7)
    expect(recorded.some((e) => e.kind === 'ratelimit' && e.detail === 'login.ticket handoff')).toBe(true)
  })

  it('ログイン済み（full）の画面からは、従来どおり recover のチケットを出す', async () => {
    const ctx = setup()
    const first = await ticketLoginFromOutside(ctx)
    expect((await registerPasskey(ctx, first)).res.status).toBe(201)
    const list = (await json(ctx.external('/api/auth/passkeys', { cookie: first }))) as ListPasskeysResponse
    expect(list.handoff).toBe('passkey')
    // 回数の上限は enroll だけ。full は 6 回目も出せる
    let issued: LoginTicketResponse | null = null
    for (let i = 0; i < 6; i++) {
      const res = await ctx.external('/api/auth/tickets', { method: 'POST', cookie: first })
      expect(res.status).toBe(201)
      issued = (await res.json()) as LoginTicketResponse
    }
    expect(issued!.handoff).toBe('passkey')
    const recorded = await events(ctx, first)
    expect(recorded.filter((e) => e.kind === 'login.ticket' && e.detail === 'recover').length).toBeGreaterThanOrEqual(6)
    // recover なので、パスキーがあっても外で開けて enroll になる
    const res = await ctx.external(new URL(issued!.login_url).pathname + new URL(issued!.login_url).search)
    expect(res.status).toBe(302)
    expect(((await json(ctx.external('/api/auth/me', { cookie: cookieFrom(res, COOKIE)! }))) as AuthMeResponse).scope).toBe('enroll')
    // full のセッションの me には handoff_available を付けない
    expect(((await json(ctx.external('/api/auth/me', { cookie: first }))) as AuthMeResponse).handoff_available).toBeUndefined()
  })

  it('この端末から直接チケットで入ったときは、従来どおりふつうのセッション', async () => {
    const ctx = setup()
    const cookie = await ticketLoginLocal(ctx)
    expect(((await json(ctx.local('/api/auth/me', { cookie }))) as AuthMeResponse).scope).toBe('full')
  })

  it('ユーザー検証（UV）の無い認証器・違う origin・違う RP ID は登録できない', async () => {
    const ctx = setup()
    const cookie = await ticketLoginFromOutside(ctx)
    for (const tamper of [{ flags: FLAG_UP | FLAG_AT }, { origin: 'https://evil.example' }]) {
      const options = await json(ctx.external('/api/auth/passkeys/register/options', { method: 'POST', cookie }))
      const response = new SoftAuthenticator().create(options, tamper)
      expect((await ctx.external('/api/auth/passkeys/register/verify', { method: 'POST', cookie, body: { response } })).status).toBe(403)
    }
    const options = await json(ctx.external('/api/auth/passkeys/register/options', { method: 'POST', cookie }))
    const response = new SoftAuthenticator().create({ ...options, rp: { id: 'evil.example' } })
    expect((await ctx.external('/api/auth/passkeys/register/verify', { method: 'POST', cookie, body: { response } })).status).toBe(403)
    expect(ctx.core.repos.webauthn.countActive()).toBe(0)
  })

  it('登録のチャレンジはセッションに縛られ、1 回限りで、5 分で切れる', async () => {
    const ctx = setup()
    const a = await ticketLoginFromOutside(ctx)
    const b = await ticketLoginFromOutside(ctx)
    // a のセッションで取ったチャレンジを b で使えない
    const options = await json(ctx.external('/api/auth/passkeys/register/options', { method: 'POST', cookie: a }))
    const response = new SoftAuthenticator().create(options)
    expect((await ctx.external('/api/auth/passkeys/register/verify', { method: 'POST', cookie: b, body: { response } })).status).toBe(403)
    // 1 回目は通り、同じ応答の 2 回目は通らない
    expect((await ctx.external('/api/auth/passkeys/register/verify', { method: 'POST', cookie: a, body: { response } })).status).toBe(201)
    expect((await ctx.external('/api/auth/passkeys/register/verify', { method: 'POST', cookie: a, body: { response } })).status).toBe(403)
    // 期限切れ
    const late = await json(ctx.external('/api/auth/passkeys/register/options', { method: 'POST', cookie: a }))
    ctx.clock.advance(CHALLENGE_TTL_MS + 1)
    const lateResponse = new SoftAuthenticator().create(late)
    expect((await ctx.external('/api/auth/passkeys/register/verify', { method: 'POST', cookie: a, body: { response: lateResponse } })).status).toBe(403)
    expect(ctx.core.repos.webauthn.countActive()).toBe(1)
  })

  it('登録済みの認証器は options の excludeCredentials に入り、user.id は揃う', async () => {
    const ctx = setup()
    const cookie = await ticketLoginFromOutside(ctx)
    const { authenticator } = await registerPasskey(ctx, cookie)
    const options = await json(ctx.external('/api/auth/passkeys/register/options', { method: 'POST', cookie }))
    expect(options.excludeCredentials.map((c: { id: string }) => c.id)).toEqual([authenticator.id])
    expect(options.user.id).toBe(authenticator.userHandle)
    expect(options.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' })
  })

  it('Bearer（人のトークン）では登録できない（Web からだけ）', async () => {
    const ctx = setup()
    const human = issueApiToken(ctx.core, { actor: 'human:synaps' }).token
    expect((await ctx.local('/api/auth/passkeys/register/options', { method: 'POST', headers: { authorization: `Bearer ${human}` } })).status).toBe(403)
  })
})

// --- ログイン -----------------------------------------------------------------------

describe('パスキーでのログイン', () => {
  async function withPasskey(options: Parameters<typeof setup>[0] = {}, authenticator = new SoftAuthenticator()) {
    const ctx = setup(options)
    const cookie = await ticketLoginFromOutside(ctx)
    expect((await registerPasskey(ctx, cookie, authenticator, 'Mac')).res.status).toBe(201)
    return { ctx, authenticator, owner: cookie }
  }

  it('セッションなしで options → verify と進み、チケットと同じ Cookie を受け取る', async () => {
    const { ctx, authenticator, owner } = await withPasskey()
    const options = await json(ctx.external('/api/auth/passkeys/login/options', { method: 'POST' }))
    // 未ログインの相手に資格情報の ID を見せない（発見可能な資格情報で選ばせる）
    expect(options.allowCredentials ?? []).toEqual([])
    expect(options.userVerification).toBe('required')
    expect(options.rpId).toBe('syn.example.com')

    const { res, session } = await passkeyLogin(ctx, authenticator)
    expect(res.status).toBe(200)
    expect(session).toBeTruthy()
    const raw = res.headers.getSetCookie().find((l) => l.startsWith(`${COOKIE}=`))!
    expect(raw).toContain('HttpOnly')
    expect(raw).toContain('Secure')
    expect(raw).toContain('SameSite=Strict')
    const me = (await json(ctx.external('/api/auth/me', { cookie: session! }))) as AuthMeResponse
    expect(me).toMatchObject({ actor: 'human:synaps', role: 'human', via: 'cookie', scope: 'full' })
    expect((await ctx.external('/api/nodes', { cookie: session! })).status).toBe(200)
    expect(ctx.core.repos.webauthn.listActive()[0]!.last_used_at).not.toBeNull()
    expect((await events(ctx, owner)).some((e) => e.kind === 'login.passkey' && e.outcome === 'ok' && e.detail === 'Mac')).toBe(true)
  })

  it('チャレンジは 1 回限り: 同じ応答をもう一度送っても入れない', async () => {
    const { ctx, authenticator } = await withPasskey()
    const { res, preauth, response } = await passkeyLogin(ctx, authenticator)
    expect(res.status).toBe(200)
    const replay = await ctx.external('/api/auth/passkeys/login/verify', { method: 'POST', cookie: preauth, body: response })
    expect(replay.status).toBe(401)
    expect(cookieFrom(replay, COOKIE)).toBeNull()
  })

  it('チャレンジはログイン前の Cookie に縛られる: 別のブラウザの Cookie・Cookie なしでは通らない', async () => {
    const { ctx, authenticator } = await withPasskey()
    const first = await ctx.external('/api/auth/passkeys/login/options', { method: 'POST' })
    const response = authenticator.get(await json(first))
    const other = cookieFrom(await ctx.external('/api/auth/passkeys/login/options', { method: 'POST' }), PREAUTH)!
    expect((await ctx.external('/api/auth/passkeys/login/verify', { method: 'POST', cookie: other, body: response })).status).toBe(401)
    expect((await ctx.external('/api/auth/passkeys/login/verify', { method: 'POST', body: response })).status).toBe(401)
  })

  it('チャレンジは 5 分で切れる', async () => {
    const { ctx, authenticator } = await withPasskey()
    const options = await ctx.external('/api/auth/passkeys/login/options', { method: 'POST' })
    const preauth = cookieFrom(options, PREAUTH)!
    const response = authenticator.get(await json(options))
    ctx.clock.advance(CHALLENGE_TTL_MS + 1)
    expect((await ctx.external('/api/auth/passkeys/login/verify', { method: 'POST', cookie: preauth, body: response })).status).toBe(401)
  })

  it('ユーザー検証の無い応答・違う origin・知らない資格情報は入れない', async () => {
    const { ctx, authenticator } = await withPasskey()
    expect((await passkeyLogin(ctx, authenticator, { flags: FLAG_UP })).res.status).toBe(401)
    expect((await passkeyLogin(ctx, authenticator, { origin: 'https://syn.example.com.evil.example' })).res.status).toBe(401)
    expect((await passkeyLogin(ctx, new SoftAuthenticator())).res.status).toBe(401)
    // 正しい応答なら通る（上の失敗でカウンタが進んでいても、記録より大きければよい）
    expect((await passkeyLogin(ctx, authenticator)).res.status).toBe(200)
  })

  it('署名カウンタが進まない応答は、複製を疑って拒み、記録に残す', async () => {
    const { ctx, authenticator, owner } = await withPasskey({}, new SoftAuthenticator(5))
    expect((await passkeyLogin(ctx, authenticator)).res.status).toBe(200) // 6
    expect(ctx.core.repos.webauthn.listActive()[0]!.counter).toBe(6)
    // 複製された認証器は、同じ値か小さい値を出す
    expect((await passkeyLogin(ctx, authenticator, { counter: 6 })).res.status).toBe(401)
    expect((await passkeyLogin(ctx, authenticator, { counter: 3 })).res.status).toBe(401)
    expect((await passkeyLogin(ctx, authenticator, { counter: 0 })).res.status).toBe(401)
    expect(ctx.core.repos.webauthn.listActive()[0]!.counter).toBe(6)
    const warned = (await events(ctx, owner)).filter((e) => e.kind === 'passkey.clone_suspected')
    expect(warned).toHaveLength(3)
    expect(warned.every((e) => e.outcome === 'warn')).toBe(true)
    // 本物の認証器（先へ進んだ値）は引き続き使える
    expect((await passkeyLogin(ctx, authenticator, { counter: 7 })).res.status).toBe(200)
  })

  it('カウンタを持たない（いつも 0 の）同期パスキーは、何度でも使える', async () => {
    const { ctx, authenticator } = await withPasskey({}, new SoftAuthenticator(0, 0))
    for (let i = 0; i < 3; i++) expect((await passkeyLogin(ctx, authenticator)).res.status).toBe(200)
  })

  it('パスキーが無ければ options の段階で、その旨を返す', async () => {
    const ctx = setup()
    const res = await ctx.external('/api/auth/passkeys/login/options', { method: 'POST' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as ApiErrorResponse).error.message).toContain('パスキーがまだ登録されていません')
  })

  it('入口は回数で絞る（IP あたり 1 分に 20 回）', async () => {
    const ctx = setup()
    const cookie = await ticketLoginFromOutside(ctx)
    await registerPasskey(ctx, cookie)
    const env: Env = { incoming: { socket: { remoteAddress: '198.51.100.7' } } }
    const statuses: number[] = []
    for (let i = 0; i < 22; i++) statuses.push((await ctx.external('/api/auth/passkeys/login/options', { method: 'POST' }, env)).status)
    expect(statuses.slice(0, 18).every((s) => s === 200)).toBe(true)
    expect(statuses.at(-1)).toBe(429)
  })
})

// --- 一覧・名前・取り消し -------------------------------------------------------------

describe('パスキーの管理', () => {
  it('名前を変えられる（空・長すぎ・制御文字は拒む）', async () => {
    const ctx = setup()
    const cookie = await ticketLoginFromOutside(ctx)
    await registerPasskey(ctx, cookie)
    const id = ctx.core.repos.webauthn.listActive()[0]!.id
    expect((await ctx.local(`/api/auth/passkeys/${id}/rename`, { method: 'POST', cookie, body: { name: '  仕事の PC  ' } })).status).toBe(200)
    expect(ctx.core.repos.webauthn.findById(id)!.name).toBe('仕事の PC')
    for (const name of ['', '   ', 'x'.repeat(65), 'a\nb', 42]) {
      expect((await ctx.local(`/api/auth/passkeys/${id}/rename`, { method: 'POST', cookie, body: { name } })).status).toBe(400)
    }
    expect(normalizePasskeyName('iPhone')).toBe('iPhone')
  })

  it('最後の 1 つは外から取り消せない。この端末からなら取り消せ、そのパスキーで入ったセッションも終わる', async () => {
    const ctx = setup()
    const enrolled = await ticketLoginFromOutside(ctx)
    const { authenticator } = await registerPasskey(ctx, enrolled)
    const owner = await ticketLoginLocal(ctx)
    const id = ctx.core.repos.webauthn.listActive()[0]!.id
    const { session } = await passkeyLogin(ctx, authenticator)

    const refused = await ctx.external(`/api/auth/passkeys/${id}/revoke`, { method: 'POST', cookie: session! })
    expect(refused.status).toBe(403)
    expect(((await refused.json()) as ApiErrorResponse).error.message).toContain('最後のパスキー')
    expect(ctx.core.repos.webauthn.countActive()).toBe(1)

    expect((await ctx.local(`/api/auth/passkeys/${id}/revoke`, { method: 'POST', cookie: owner })).status).toBe(204)
    expect(ctx.core.repos.webauthn.countActive()).toBe(0)
    // 行は残る（論理削除）
    expect(ctx.core.repos.webauthn.findById(id)!.status).toBe('revoked')
    // そのパスキーで入ったセッションは終わり、取り消したパスキーではもう入れない
    expect((await ctx.local('/api/auth/me', { cookie: session! })).status).toBe(401)
    // 登録で full に上がったセッションも、そのパスキーに結びついているので終わる
    expect((await ctx.local('/api/auth/me', { cookie: enrolled })).status).toBe(401)
    expect((await ctx.local('/api/auth/me', { cookie: owner })).status).toBe(200)
    expect((await ctx.local(`/api/auth/passkeys/${id}/revoke`, { method: 'POST', cookie: owner })).status).toBe(404)
  })

  it('2 つあれば外からでも 1 つ取り消せる', async () => {
    const ctx = setup()
    const owner = await ticketLoginFromOutside(ctx)
    await registerPasskey(ctx, owner, new SoftAuthenticator(), 'A')
    const { authenticator } = await registerPasskey(ctx, owner, new SoftAuthenticator(), 'B')
    const { session } = await passkeyLogin(ctx, authenticator)
    const a = ctx.core.repos.webauthn.listActive().find((p) => p.name === 'A')!
    expect((await ctx.external(`/api/auth/passkeys/${a.id}/revoke`, { method: 'POST', cookie: session! })).status).toBe(204)
    const b = ctx.core.repos.webauthn.listActive()[0]!
    expect((await ctx.external(`/api/auth/passkeys/${b.id}/revoke`, { method: 'POST', cookie: session! })).status).toBe(403)
  })
})

// --- 外に出す範囲（SYNAPSTOR_EXPOSE × パスキーの有無 × 外か内か） ------------------------------

describe('外に出す範囲の関所', () => {
  function seed(core: SynapstorCore) {
    core.repos.webauthn.insert({
      id: '01JBQ7Z8Y6X5W4V3T2S1R0QPK1',
      actor: 'human:synaps',
      credential_id: 'seed',
      public_key: 'AA',
      counter: 0,
      transports: [],
      user_handle: 'AA',
      name: 'seed',
      backed_up: false,
      status: 'active',
      created_at: core.clock.now().toISOString(),
      last_used_at: null,
      revoked_at: null,
    })
  }

  const cases: Array<{ expose: ExposeMode; passkey: boolean; where: 'local' | 'external'; open: boolean }> = []
  for (const expose of ['all', 'connector'] as const)
    for (const passkey of [false, true])
      for (const where of ['local', 'external'] as const) cases.push({ expose, passkey, where, open: where === 'local' || (expose === 'all' && passkey) })

  it.each(cases)('EXPOSE=$expose・パスキー $passkey・$where → Web と /api が開くのは $open', async ({ expose, passkey, where, open }) => {
    const ctx = setup({ expose, web: true })
    if (passkey) seed(ctx.core)
    const agent = issueApiToken(ctx.core, { actor: 'agent:gemini-cli' }).token
    const send = where === 'local' ? ctx.local : ctx.external

    const page = await send('/', { headers: { accept: 'text/html' } })
    const api = await send('/api/nodes', { headers: { authorization: `Bearer ${agent}` } })
    const login = await send('/login')
    if (open) {
      expect(page.status).toBe(200)
      expect(api.status).toBe(200)
      expect(login.status).toBe(302)
    } else {
      expect(page.status).toBe(403)
      const html = await page.text()
      expect(html).toContain(expose === 'connector' ? 'SYNAPSTOR_EXPOSE=connector' : 'docker compose exec synapstor synapstor login-url')
      expect(api.status).toBe(403)
      expect(((await api.json()) as ApiErrorResponse).error.code).toBe('FORBIDDEN')
      expect(login.status).toBe(403)
    }

    // どの組み合わせでも、コネクタ・OAuth・死活確認・パスキーのログインは通る
    expect((await send('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status).toBe(401)
    expect((await send('/healthz')).status).toBe(200)
    expect((await send('/.well-known/oauth-authorization-server')).status).toBe(200)
    expect((await send('/oauth/passkey-login.js')).status).toBe(200)
    expect((await send('/api/auth/passkeys/login/options', { method: 'POST' })).status).toBe(passkey ? 200 : 403)
  })

  it('プロキシ越し（X-Forwarded-For）はループバックからでも外とみなす', async () => {
    const ctx = setup({ web: true })
    const res = await ctx.local('/', { headers: { accept: 'text/html', 'x-forwarded-for': '203.0.113.9' } })
    expect(res.status).toBe(403)
  })

  it('外からのチケットのログインは閉じていても使え、登録の画面までしか開かない（EXPOSE=connector でも）', async () => {
    for (const expose of ['all', 'connector'] as const) {
      const ctx = setup({ expose, web: true })
      const cookie = await ticketLoginFromOutside(ctx)
      // 画面の殻（SPA）と登録の API は開く
      expect((await ctx.external('/', { cookie, headers: { accept: 'text/html' } })).status).toBe(200)
      expect((await ctx.external('/api/auth/me', { cookie })).status).toBe(200)
      // ほかは閉じたまま
      expect((await ctx.external('/api/nodes', { cookie })).status).toBe(403)
      expect((await ctx.external('/api/auth/events', { cookie })).status).toBe(403)
      // 登録すると full に上がる。外に Web を見せるかは EXPOSE しだい
      const { res } = await registerPasskey(ctx, cookie)
      expect(res.status).toBe(201)
      const registered = (await res.json()) as PasskeyRegisteredResponse
      // connector では登録できても Web は外に出していない
      expect(registered.web_available).toBe(expose === 'all')
      expect((await ctx.external('/api/nodes', { cookie })).status).toBe(expose === 'all' ? 200 : 403)
    }
  })

  it('publicUrl が無いとき（外に出す設定をしていない）は関所を置かない', async () => {
    const ctx = setup({ publicUrl: null, web: true })
    const res = await ctx.synapstor.app.request('http://100.64.0.5:7777/', { headers: { accept: 'text/html' } })
    // 許可ホストに無いので Host の検査で落ちる。関所の 403 ページではない
    expect(await res.text()).not.toContain('login-url')
  })
})

// --- 同意画面とパスキー -------------------------------------------------------------------

describe('同意画面のログイン', () => {
  async function consentRequest(ctx: Ctx) {
    const reg = await ctx.external('/oauth/register', {
      method: 'POST',
      headers: { origin: 'https://claude.ai' },
      body: { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none' },
    })
    const client = (await reg.json()) as { client_id: string }
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      state: 's',
      code_challenge: createHash('sha256').update('v'.repeat(43)).digest('base64url'),
      code_challenge_method: 'S256',
      resource: `${PUBLIC}/mcp`,
      scope: 'synapstor:read synapstor:write',
    })
    const html = await (await ctx.external(`/oauth/authorize?${params}`)).text()
    return /request=([^"&]+)/.exec(html)![1]!
  }

  it('パスキーが無ければ、そう明示して初期設定の手順を出す', async () => {
    const ctx = setup()
    const id = await consentRequest(ctx)
    const res = await ctx.external(`/oauth/consent?request=${id}`)
    expect(res.status).toBe(401)
    const html = await res.text()
    expect(html).toContain('パスキーが登録されていません')
    expect(html).toContain('login-url')
    expect(html).not.toContain('passkey-login.js')
  })

  it('外からチケットで入っただけ（enroll）のセッションでは同意できない', async () => {
    const ctx = setup()
    const cookie = await ticketLoginFromOutside(ctx)
    const id = await consentRequest(ctx)
    const res = await ctx.external(`/oauth/consent?request=${id}`, { cookie })
    expect(res.status).toBe(401)
  })

  it('パスキーがあれば「パスキーでログイン」を出し、ログインすると同意画面が開く（EXPOSE=connector でも）', async () => {
    const ctx = setup({ expose: 'connector' })
    const enroll = await ticketLoginFromOutside(ctx)
    const { authenticator } = await registerPasskey(ctx, enroll)
    const id = await consentRequest(ctx)
    const page = await ctx.external(`/oauth/consent?request=${id}`)
    expect(page.status).toBe(401)
    const html = await page.text()
    expect(html).toContain('パスキーでログイン')
    expect(html).toContain('<script src="/oauth/passkey-login.js" defer></script>')
    const script = await ctx.external('/oauth/passkey-login.js')
    expect(script.headers.get('content-type')).toContain('text/javascript')
    expect(script.headers.get('content-security-policy')).toContain("script-src 'self'")

    const { session } = await passkeyLogin(ctx, authenticator)
    const consent = await ctx.external(`/oauth/consent?request=${id}`, { cookie: session! })
    expect(consent.status).toBe(200)
    expect(await consent.text()).toContain('アプリの接続を許可しますか')
  })
})

// --- 部品 -----------------------------------------------------------------------

describe('部品', () => {
  it('ChallengeStore: 1 回限り・期限・用途ごと・取り直すと前のものは消える', () => {
    let now = 0
    const store = new ChallengeStore(() => now, 1000)
    store.put('login', 'b', { challenge: 'c1' })
    expect(store.take('register', 'b')).toBeNull()
    expect(store.take('login', 'b')?.challenge).toBe('c1')
    expect(store.take('login', 'b')).toBeNull()
    store.put('login', 'b', { challenge: 'c2' })
    store.put('login', 'b', { challenge: 'c3' })
    expect(store.take('login', 'b')?.challenge).toBe('c3')
    store.put('login', 'b', { challenge: 'c4' })
    now = 1000
    expect(store.take('login', 'b')).toBeNull()
  })

  it('RP ID と origin は publicUrl だけから決める（無ければ localhost）', () => {
    const rp = relyingPartyFor('https://kb.example.com')
    expect(rp.id).toBe('kb.example.com')
    expect(rp.origins('https://evil.example')).toEqual(['https://kb.example.com'])
    const dev = relyingPartyFor(undefined)
    expect(dev.id).toBe('localhost')
    expect(dev.origins('http://localhost:5173')).toEqual(['http://localhost:5173'])
    expect(dev.origins('http://127.0.0.1:7777')).toEqual(['http://localhost'])
  })
})

// --- 閉じたネットワーク（http の publicUrl） --------------------------------------------

describe('http の publicUrl（閉じたネットワーク、SYNAPSTOR_ALLOW_INSECURE_HTTP）', () => {
  const LAN = 'http://192.168.1.10:7777'

  it('LAN の端末からチケットで入るとふつうのセッションになり、関所は掛からない（パスキーは http では使えないため）', async () => {
    const ctx = setup({ publicUrl: LAN, allowInsecureHttp: true })
    expect(ctx.core.repos.webauthn.countActive()).toBe(0)
    const { url } = ctx.synapstor.issueLoginUrl(LOCAL)
    expect(url.startsWith(`${LAN}/login?ticket=`)).toBe(true)
    const res = await ctx.external(new URL(url).pathname + new URL(url).search)
    expect(res.status).toBe(302)
    // http なので __Host- も Secure も付かない（付けるとブラウザが Cookie を捨てる）
    expect(cookieFrom(res, COOKIE)).toBeNull()
    const cookie = cookieFrom(res, 'synapstor_session')!
    expect(cookie).toBeTruthy()
    expect(res.headers.getSetCookie().join('\n')).not.toMatch(/Secure/)
    expect(((await json(ctx.external('/api/auth/me', { cookie }))) as AuthMeResponse).scope).toBe('full')
    expect((await ctx.external('/api/nodes', { cookie })).status).toBe(200)
  })

  it('「スマホでログイン」の URL も出せるが、パスキーは約束しない（handoff: login）', async () => {
    const ctx = setup({ publicUrl: LAN, allowInsecureHttp: true })
    const { url } = ctx.synapstor.issueLoginUrl(LOCAL)
    const cookie = cookieFrom(await ctx.external(new URL(url).pathname + new URL(url).search), 'synapstor_session')!
    expect(((await json(ctx.external('/api/auth/passkeys', { cookie }))) as ListPasskeysResponse).handoff).toBe('login')
    const res = await ctx.external('/api/auth/tickets', { method: 'POST', cookie })
    expect(res.status).toBe(201)
    const issued = (await res.json()) as LoginTicketResponse
    expect(issued.login_url.startsWith(`${LAN}/login?ticket=`)).toBe(true)
    expect(issued.handoff).toBe('login')
    // スマホ（LAN）で開くとふつうのセッション
    const phone = await ctx.external(new URL(issued.login_url).pathname + new URL(issued.login_url).search)
    expect(phone.status).toBe(302)
    expect(((await json(ctx.external('/api/auth/me', { cookie: cookieFrom(phone, 'synapstor_session')! }))) as AuthMeResponse).scope).toBe('full')
  })

  it('OAuth は有効にならない（MCP の認可も claude.ai も https が要る）', async () => {
    const ctx = setup({ publicUrl: LAN, allowInsecureHttp: true })
    expect(ctx.synapstor.oauth).toBeNull()
    expect((await ctx.external('/.well-known/oauth-authorization-server')).status).toBe(404)
  })
})

describe('マルチユーザーのパスキー判定（ユーザー単位、decisions §30）', () => {
  it('オーナーがパスキーを登録済みでも、2 人目のメンバーは招待 URL から enroll して自分のパスキーを登録できる', async () => {
    const ctx = setup()
    // 1. オーナー（synaps）がパスキーを登録
    const ownerSession = await ticketLoginFromOutside(ctx)
    const { authenticator: ownerAuth } = await registerPasskey(ctx, ownerSession)
    expect(ctx.core.repos.webauthn.countActiveByActor('human:synaps')).toBe(1)

    // 2. オーナーが 2 人目のメンバー（alice）を登録して招待 URL を発行
    const created = await ctx.external('/api/users', {
      method: 'POST',
      cookie: ownerSession,
      body: { actor: 'alice', display_name: 'Alice' },
    })
    expect(created.status).toBe(201)
    const invite = (await created.json()) as { user: { actor: string }; login_url: string }
    expect(invite.user.actor).toBe('human:alice')

    // 3. alice が外から招待 URL を開くと（synaps のパスキーが存在しても）enroll セッションに入れる
    const aliceLogin = await ctx.external(new URL(invite.login_url).pathname + new URL(invite.login_url).search)
    expect(aliceLogin.status).toBe(302)
    const aliceCookie = cookieFrom(aliceLogin, COOKIE)!
    const me = (await json(ctx.external('/api/auth/me', { cookie: aliceCookie }))) as AuthMeResponse
    expect(me).toMatchObject({ actor: 'human:alice', scope: 'enroll', handoff_available: true, is_owner: false, user_role: 'member' })

    // 4. alice の enroll からスマホへ渡す handoff チケットは human:alice 宛てで発行される
    const handoffRes = await ctx.external('/api/auth/tickets', { method: 'POST', cookie: aliceCookie })
    expect(handoffRes.status).toBe(201)
    const handoff = (await handoffRes.json()) as LoginTicketResponse
    const phoneCookie = cookieFrom(await ctx.external(new URL(handoff.login_url).pathname + new URL(handoff.login_url).search), COOKIE)!
    expect(((await json(ctx.external('/api/auth/me', { cookie: phoneCookie }))) as AuthMeResponse).actor).toBe('human:alice')

    // 5. alice が自分のパスキーを登録すると full に昇格
    const { res: alicePasskeyRes, authenticator: aliceAuth } = await registerPasskey(ctx, aliceCookie, undefined, 'Alice Phone')
    expect(alicePasskeyRes.status).toBe(201)
    const alicePasskeyId = ((await alicePasskeyRes.json()) as PasskeyRegisteredResponse).passkey.id
    expect(((await json(ctx.external('/api/auth/me', { cookie: aliceCookie }))) as AuthMeResponse).scope).toBe('full')
    expect(ctx.core.repos.webauthn.countActiveByActor('human:alice')).toBe(1)

    // 6. 既にパスキーを持つ alice に対して通常の招待（recover=false）を外から開くと拒否される
    const nonRecover = await ctx.external('/api/auth/tickets', { method: 'POST', cookie: ownerSession, body: { actor: 'human:alice' } })
    expect(nonRecover.status).toBe(201)
    const nonRecoverUrl = ((await nonRecover.json()) as LoginTicketResponse).login_url
    expect((await ctx.external(new URL(nonRecoverUrl).pathname + new URL(nonRecoverUrl).search)).status).toBe(403)

    // 7. alice の最後の 1 つのパスキーは（synaps のパスキーが別に存在しても）外から取り消せない
    expect((await ctx.external(`/api/auth/passkeys/${alicePasskeyId}/revoke`, { method: 'POST', cookie: aliceCookie })).status).toBe(403)

    // 8. それぞれのパスキーで正しい本人としてログインできる
    const aliceRelogin = await passkeyLogin(ctx, aliceAuth)
    expect(((await json(ctx.external('/api/auth/me', { cookie: aliceRelogin.session! }))) as AuthMeResponse).actor).toBe('human:alice')
    const ownerRelogin = await passkeyLogin(ctx, ownerAuth)
    expect(((await json(ctx.external('/api/auth/me', { cookie: ownerRelogin.session! }))) as AuthMeResponse).actor).toBe('human:synaps')
  })
})
