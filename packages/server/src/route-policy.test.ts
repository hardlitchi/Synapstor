// 経路ごとの認可の分類表（ROUTE_POLICY）と、実際に登録された経路（app.routes）を突き合わせる。
// app.ts を分割・並べ替えたときに、未認証の入口が増えたり「人の Cookie だけ」が外れたりしたら必ず落ちるようにする。
// 表に無い経路を足したら失敗するのが狙い: 新しい経路を足す人に、どの分類かを決めさせる。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import type { ApiErrorResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, HOOK_SCRIPT_PATH } from './app.js'
import { issueApiToken } from './auth.js'
import { resolveExposure } from './config.js'

/**
 * - public:       資格情報なしで開く（ログイン・パスキーのログイン・OAuth の公開の入口・ダウンロード・死活確認）
 * - consent:      OAuth の同意画面。人の Web セッション（Cookie、enroll を除く）だけ。/api の認証の外で自前に確かめる
 * - auth:         /api の認証（エージェントの Bearer・人の Bearer〈この端末から〉・人の Cookie のどれでも）
 * - human:        auth に加えて人だけ（requireHuman）。人の Bearer も通る
 * - human-cookie: 人の Cookie だけ（requireHumanCookie と、それと同じ直書きの検査）。人の Bearer でも 403
 * - mcp:          /mcp。Bearer だけ（Cookie は受けない）
 * - fallback:     どれにも当たらなかった要求の 404（/api/* は認証の後ろなので、資格情報なしは 401）
 */
type Policy = 'public' | 'consent' | 'auth' | 'human' | 'human-cookie' | 'mcp' | 'fallback'

const ROUTE_POLICY: Record<string, Policy> = {
  'GET /healthz': 'public',
  'GET /login': 'public',
  'POST /api/auth/login': 'public',
  'POST /api/auth/passkeys/login/options': 'public',
  'POST /api/auth/passkeys/login/verify': 'public',
  'POST /api/auth/logout': 'public',
  [`GET ${HOOK_SCRIPT_PATH}`]: 'public',
  'POST /oauth/connect': 'public',
  // /api の認証の外。attach_file が出した 1 回限りの札（Bearer syu_…）だけを受ける（upload-tickets.test.ts）
  'PUT /oauth/upload': 'public',
  'GET /download': 'public',
  'POST /api/download-source': 'public',

  'GET /api/oauth/grants': 'human-cookie',
  'POST /api/oauth/grants/:id/revoke': 'human-cookie',
  'GET /api/auth/events': 'human-cookie',
  'GET /api/auth/me': 'auth',
  'POST /api/auth/passkeys/register/options': 'human-cookie',
  'POST /api/auth/passkeys/register/verify': 'human-cookie',
  'GET /api/auth/passkeys': 'human-cookie',
  'POST /api/auth/passkeys/:id/rename': 'human-cookie',
  'POST /api/auth/passkeys/:id/revoke': 'human-cookie',
  'POST /api/auth/sessions/revoke-others': 'human-cookie',
  'POST /api/auth/tickets': 'human',
  // /api/users は人の Bearer も通す（オーナーかどうかは core が見る）
  'GET /api/users': 'human',
  'POST /api/users': 'human',
  'POST /api/users/:actor/suspend': 'human',
  'POST /api/users/:actor/activate': 'human',
  'POST /api/connect-codes': 'human',
  // 接続トークンの一覧・所有者の設定と変更は Web の Cookie だけ（オーナーかどうかは core が見る）
  'GET /api/tokens': 'human-cookie',
  'POST /api/tokens/:id/owner': 'human-cookie',

  'GET /api/nodes': 'auth',
  'GET /api/nodes/lookup': 'auth',
  'GET /api/nodes/resolve': 'auth',
  'GET /api/tree': 'auth',
  'POST /api/nodes': 'auth',
  'POST /api/todos/quick': 'auth',
  'GET /api/nodes/:id': 'auth',
  'POST /api/nodes/:id/mutations': 'auth',
  'POST /api/nodes/:id/archive': 'auth',
  'POST /api/nodes/:id/move': 'human-cookie',
  'POST /api/nodes/:id/restore': 'human-cookie',
  'POST /api/nodes/:id/protect': 'human-cookie',
  // オーナーだけかどうかは core が見る（ここでは経路の関所だけ）
  'POST /api/nodes/:id/purge': 'human-cookie',
  'GET /api/purge-log': 'auth',
  'GET /api/archive-log': 'auth',
  'GET /api/activity': 'auth',
  'POST /api/nodes/:id/release': 'auth',
  'GET /api/nodes/:id/revisions': 'auth',
  'GET /api/revisions/:id': 'auth',
  'GET /api/nodes/:id/diff': 'auth',
  'GET /api/proposals': 'auth',
  'GET /api/proposals/:revisionId/merge-preview': 'auth',
  'POST /api/proposals/:revisionId/approve': 'human-cookie',
  'POST /api/proposals/:revisionId/reject': 'human-cookie',
  'GET /api/sessions': 'auth',
  'GET /api/dashboard': 'auth',
  'GET /api/pins': 'auth',
  'POST /api/pins/:id': 'human-cookie',
  'POST /api/pins/:id/unpin': 'human-cookie',
  'GET /api/usage': 'human',
  'GET /api/nodes/:id/usage': 'human',
  'POST /api/nodes/:id/read': 'human-cookie',
  'GET /api/link-cards': 'human',
  'GET /api/link-cards/images/:sha': 'auth',
  'GET /api/link-cards/videos/:sha': 'auth',
  'HEAD /api/link-cards/videos/:sha': 'auth',
  'POST /api/link-cards/refresh': 'human-cookie',
  'GET /api/worktrees': 'auth',
  'POST /api/worktrees/:id/gone': 'human-cookie',
  'POST /api/forge/refresh': 'human-cookie',
  'GET /api/graph': 'auth',
  'GET /api/similar/status': 'auth',
  'GET /api/similar/pairs': 'auth',
  'GET /api/similar/map': 'auth',
  'GET /api/similar': 'auth',
  'POST /api/similar/dismiss': 'human-cookie',
  'POST /api/similar/merge': 'human-cookie',
  'GET /api/designs': 'auth',
  // 整理の点検（読むだけ。CLI の synapstor health がトークンで読む）
  'GET /api/health': 'auth',
  'GET /api/brief': 'auth',
  'GET /api/schema': 'auth',
  'GET /api/events': 'auth',
  'POST /api/files': 'auth',
  'GET /api/files': 'auth',
  'GET /api/files/:id': 'auth',
  'POST /api/files/:id/archive': 'auth',
  'GET /api/files/unused': 'auth',
  'POST /api/files/:id/purge': 'human-cookie',
  'GET /api/nodes/:id/files': 'auth',
  // オーナーだけかどうかは core が見る
  'GET /api/settings/uploads': 'human-cookie',
  'POST /api/settings/uploads': 'human-cookie',
  'POST /api/export': 'human-cookie',
  'POST /api/import': 'human-cookie',
  'ALL /api/*': 'fallback',
  'GET /files/:id': 'auth',
  'HEAD /files/:id': 'auth',
  'GET /files/:id/:name': 'auth',
  'HEAD /files/:id/:name': 'auth',

  'GET /.well-known/oauth-protected-resource': 'public',
  'GET /.well-known/oauth-protected-resource/mcp': 'public',
  'GET /.well-known/oauth-authorization-server': 'public',
  'POST /oauth/register': 'public',
  'GET /oauth/authorize': 'public',
  'GET /oauth/consent': 'consent',
  'POST /oauth/consent': 'consent',
  'GET /oauth/passkey-login.js': 'public',
  'POST /oauth/token': 'public',
  'POST /oauth/revoke': 'public',
  'ALL /mcp': 'mcp',
  'GET /*': 'fallback',
  'ALL /*': 'fallback',
}

/**
 * ミドルウェア（(c, next) を取るもの）の並び。順序がセキュリティ上の意味を持つ（Host/Origin の検査 → 外への関所 →
 * 本文の上限 → /api の認証）ので、並びごと固定する。変えたら、公開の入口が認証の前後どちらに来るかを確かめてから直す。
 */
const EXPECTED_MIDDLEWARE = [
  'ALL /*', // Host / Origin の検査と、応答の共通ヘッダ（CSP・nosniff・no-store）。routes/host-origin.ts（app.ts で最初に載せる）
  'ALL /*', // 外への関所（SYNAPSTOR_EXPOSE・パスキー 0 件・enroll）。exposureDenied
  'ALL /api/*', // 本文の上限（4MB。/api/files と /api/import は外す）。apiBodyLimit
  'ALL /oauth/connect', // 接続コードの交換の本文の上限（4KB）
  'ALL /api/*', // /api の認証（authenticateRequest）と、Cookie の書き込みに Origin を求める検査。これより前の /api は未認証で開く
  'ALL /oauth/*', // OAuth のフォームの本文の上限（64KB、oauth/routes.ts）
  'ALL /mcp', // /mcp の本文の上限（4MB）
]

const BASE = 'http://127.0.0.1:7777'
const ULID = '01JBQ7Z8Y6X5W4V3T2S1R0QPN0'
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

/** OAuth・添付・ダウンロードを全部有効にして、登録されうる経路をすべて出す。 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-route-policy-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  // ループバックの publicUrl なら OAuth が有効になり、app.request()（ソケットなし）はこの端末からの要求として扱われる
  const exposure = resolveExposure({ publicUrl: BASE })
  const synapstor = createApp({
    core,
    config: {
      humanName: 'synaps',
      webDistDir: null,
      eventsPollMs: 20,
      publicUrl: exposure.publicUrl,
      oauth: exposure.oauth,
      // gitDir は git でなくてよい（/download の認可の前段だけを見る。起動時の警告は出る）
      download: { password: 'route-policy-password-0123', gitDir: dir, ref: 'main' },
      files: { dir, maxBytes: 1024 * 1024, quotaBytes: 10 * 1024 * 1024, minFreeBytes: 1, allowDownloads: true },
    },
  })
  cleanups.push(() => synapstor.close())
  expect(synapstor.oauth, 'OAuth が有効にならないと /oauth の経路が出ない').not.toBeNull()
  const agentToken = issueApiToken(core, { actor: 'agent:gemini-cli', label: 'gemini' }).token
  const humanToken = issueApiToken(core, { actor: 'human:synaps' }).token
  return { core, synapstor, agentToken, humanToken }
}

type Ctx = ReturnType<typeof setup>

/**
 * ミドルウェアか経路の処理かは、関数の引数の数（(c, next) なら 2）で分ける。Hono の routes は両者を同じ形で持つため。
 * 限界: `(c, ...rest)` や既定値つきの引数で書いたミドルウェアは length が 1 以下になり、経路として「表に無い」と落ちる。
 * そのときは (c, next) の形で書くか、ここの判定を直す。
 */
function listRoutes(ctx: Ctx) {
  const all = ctx.synapstor.app.routes.map((r) => ({ key: `${r.method} ${r.path}`, middleware: r.handler.length >= 2 }))
  return { handlers: all.filter((r) => !r.middleware).map((r) => r.key), middleware: all.filter((r) => r.middleware).map((r) => r.key), all }
}

async function login(ctx: Ctx): Promise<string> {
  const { url } = ctx.synapstor.issueLoginUrl(BASE)
  const res = await ctx.synapstor.app.request(url)
  expect(res.status).toBe(302)
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!
}

/** パラメタ付きのパスをダミーの値で埋める。存在しない id でよい（関所が先に効くかだけを見る）。 */
function concrete(path: string): string {
  return path
    .replace(':actor', 'human:nobody')
    .replace(':revisionId', ULID)
    .replace(':id', ULID)
    .replace(':name', 'a.png')
    .replace('/*', '/route-policy-unknown')
}

type Cred = { token?: string; cookie?: string; origin?: boolean }

function hit(ctx: Ctx, method: string, path: string, cred: Cred = {}) {
  const headers: Record<string, string> = {}
  if (cred.token) headers.authorization = `Bearer ${cred.token}`
  if (cred.cookie) headers.cookie = cred.cookie
  if (cred.origin) headers.origin = BASE
  const m = method === 'ALL' ? 'POST' : method
  const hasBody = m !== 'GET' && m !== 'HEAD'
  if (hasBody) headers['content-type'] = 'application/json'
  return ctx.synapstor.app.request(`${BASE}${concrete(path)}`, { method: m, headers, body: hasBody ? '{}' : undefined })
}

const byPolicy = (policy: Policy) => Object.entries(ROUTE_POLICY).filter(([, p]) => p === policy).map(([key]) => key.split(' ') as [string, string])

async function errorCode(res: Response): Promise<string | undefined> {
  try {
    return ((await res.clone().json()) as ApiErrorResponse).error?.code
  } catch {
    return undefined
  }
}

describe('経路の分類表', () => {
  it('登録された経路と ROUTE_POLICY の表が過不足なく一致する', () => {
    const ctx = setup()
    const { handlers } = listRoutes(ctx)
    const unknown = handlers.filter((key) => !(key in ROUTE_POLICY))
    const stale = Object.keys(ROUTE_POLICY).filter((key) => !handlers.includes(key))
    expect(unknown, `表に無い経路があります: ${unknown.join(', ')}。route-policy.test.ts の ROUTE_POLICY に追加して分類してください`).toEqual([])
    expect(stale, `表にあるが登録されていない経路があります: ${stale.join(', ')}。消した・改名したなら route-policy.test.ts の ROUTE_POLICY も直してください`).toEqual([])
  })

  it('ミドルウェアの並びが変わっていない', () => {
    const { middleware } = listRoutes(setup())
    expect(middleware, 'ミドルウェアの並びが変わりました。順序が認可に効くので、route-policy.test.ts の EXPECTED_MIDDLEWARE と照らして確かめてください').toEqual(EXPECTED_MIDDLEWARE)
  })

  it('公開の /api の経路は /api の認証（2 つ目の ALL /api/*）より前に登録されている', () => {
    const { all } = listRoutes(setup())
    const authIndex = all.findIndex((r, i) => r.middleware && r.key === 'ALL /api/*' && all.slice(0, i).some((p) => p.middleware && p.key === 'ALL /api/*'))
    expect(authIndex).toBeGreaterThan(0)
    for (const [method, path] of byPolicy('public').filter(([, p]) => p.startsWith('/api/'))) {
      const index = all.findIndex((r) => !r.middleware && r.key === `${method} ${path}`)
      expect(index, `${method} ${path} が /api の認証の後ろにあります（未ログインで呼べなくなる、または呼べる範囲が変わる）`).toBeLessThan(authIndex)
    }
    // 逆に、認証が要る /api の経路は全部その後ろ
    for (const [key, policy] of Object.entries(ROUTE_POLICY)) {
      if (!['auth', 'human', 'human-cookie'].includes(policy) || !key.includes(' /api/')) continue
      expect(all.findIndex((r) => !r.middleware && r.key === key), `${key} が /api の認証より前にあります`).toBeGreaterThan(authIndex)
    }
  })
})

describe('分類ごとの資格情報', () => {
  it('auth / human / human-cookie: 資格情報なしは 401', async () => {
    const ctx = setup()
    for (const policy of ['auth', 'human', 'human-cookie'] as const) {
      for (const [method, path] of byPolicy(policy)) {
        const res = await hit(ctx, method, path)
        expect(res.status, `${method} ${path}（${policy}）を資格情報なしで呼べてしまう`).toBe(401)
      }
    }
  })

  it('auth: エージェントの Bearer で関所を通る（401 / 403 にならない）', async () => {
    const ctx = setup()
    for (const [method, path] of byPolicy('auth')) {
      // SSE は開きっぱなしになるので、本文を読まずに閉じる
      const res = await hit(ctx, method, path, { token: ctx.agentToken })
      expect([401, 403], `${method} ${path} がエージェントのトークンで ${res.status}`).not.toContain(res.status)
      await res.body?.cancel()
    }
  })

  it('human: エージェントの Bearer は 403、人の Bearer は関所を通る', async () => {
    const ctx = setup()
    for (const [method, path] of byPolicy('human')) {
      const agent = await hit(ctx, method, path, { token: ctx.agentToken })
      expect(agent.status, `${method} ${path} をエージェントが呼べてしまう`).toBe(403)
      const human = await hit(ctx, method, path, { token: ctx.humanToken })
      expect([401, 403], `${method} ${path} が人のトークンで ${human.status}`).not.toContain(human.status)
    }
  })

  it('human-cookie: エージェントの Bearer も人の Bearer も 403、人の Cookie は関所を通る', async () => {
    const ctx = setup()
    const cookie = await login(ctx)
    for (const [method, path] of byPolicy('human-cookie')) {
      expect((await hit(ctx, method, path, { token: ctx.agentToken })).status, `${method} ${path} をエージェントが呼べてしまう`).toBe(403)
      const human = await hit(ctx, method, path, { token: ctx.humanToken })
      expect(human.status, `${method} ${path} を人のトークンで呼べてしまう（Cookie だけのはず）`).toBe(403)
      expect(await errorCode(human)).toBe('FORBIDDEN')
      const web = await hit(ctx, method, path, { cookie, origin: true })
      expect([401, 403], `${method} ${path} が人の Cookie で ${web.status}`).not.toContain(web.status)
    }
  })

  it('Cookie での書き込みは、どの /api の経路でも Origin が無ければ 403', async () => {
    const ctx = setup()
    const cookie = await login(ctx)
    for (const [key, policy] of Object.entries(ROUTE_POLICY)) {
      const [method, path] = key.split(' ') as [string, string]
      if (!['auth', 'human', 'human-cookie'].includes(policy) || method !== 'POST' || !path.startsWith('/api/')) continue
      const res = await hit(ctx, method, path, { cookie })
      expect(res.status, `${key} を Origin なしの Cookie で書けてしまう`).toBe(403)
    }
  })

  it('mcp: 資格情報なし・Cookie だけは 401（Cookie は受けない）', async () => {
    const ctx = setup()
    const cookie = await login(ctx)
    expect((await hit(ctx, 'POST', '/mcp')).status).toBe(401)
    expect((await hit(ctx, 'POST', '/mcp', { cookie, origin: true })).status).toBe(401)
  })

  it('consent: Cookie なしで同意を送っても戻り先へ進まない', async () => {
    const ctx = setup()
    const res = await ctx.synapstor.app.request(`${BASE}/oauth/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
      body: new URLSearchParams({ request_id: 'x', csrf_token: 'y', decision: 'approve' }).toString(),
    })
    expect(res.status).not.toBe(302)
    expect(res.status).toBeGreaterThanOrEqual(400)
  })

  it('fallback: /api の知らない経路は資格情報なしなら 401、あれば 404。それ以外は 404', async () => {
    const ctx = setup()
    expect((await hit(ctx, 'GET', '/api/route-policy-unknown')).status).toBe(401)
    expect((await hit(ctx, 'GET', '/api/route-policy-unknown', { token: ctx.agentToken })).status).toBe(404)
    expect((await hit(ctx, 'GET', '/route-policy-unknown')).status).toBe(404)
    expect((await hit(ctx, 'POST', '/route-policy-unknown')).status).toBe(404)
  })

  it('public: 資格情報なしでも /api の認証（401 UNAUTHENTICATED）に掛からない入口', async () => {
    const ctx = setup()
    // 中身の検査で 4xx になるのはよい。見たいのは「認証の後ろに回っていない」こと
    const expectations: Array<[string, string, number]> = [
      ['GET', '/healthz', 200],
      ['POST', '/api/auth/passkeys/login/options', 403], // パスキー 0 件
      ['POST', '/api/auth/logout', 204],
      ['POST', '/api/download-source', 403], // パスワード違い
      ['GET', '/download', 200],
      ['GET', HOOK_SCRIPT_PATH, 200],
      ['GET', '/.well-known/oauth-authorization-server', 200],
      ['GET', '/oauth/passkey-login.js', 200],
    ]
    for (const [method, path, status] of expectations) {
      expect((await hit(ctx, method, path)).status, `${method} ${path}`).toBe(status)
    }
  })
})
