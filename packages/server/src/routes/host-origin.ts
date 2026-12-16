// 全体の入口: Host / Origin の検査と、応答の共通ヘッダ（CSP・nosniff・no-store・HSTS）。死活確認（/healthz）も同じ区切り。
// どちらも認証の前、createApp の最初に載せる（Host の検査より前に何も置かない）。
import { pingDatabase, type SqliteRepositories } from '@synapstor/core'
import { SynapstorError } from '@synapstor/shared'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { errorBody } from '../errors.js'
import { checkHostAndOrigin } from '../guard.js'

/** claude.ai 等から別 origin で呼ばれる、Cookie を受けない入口。Origin を見ず、CORS を開ける。 */
const CROSS_ORIGIN_PATHS = ['/oauth/token', '/oauth/register', '/oauth/revoke']
const isCrossOriginPath = (path: string) => path.startsWith('/.well-known/') || CROSS_ORIGIN_PATHS.includes(path)

export function mountHostOrigin(app: Hono<AppEnv>, ctx: AppContext): void {
  const { publicUrl, allowlist, secureCookies } = ctx
  const contentSecurityPolicy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    // YouTube の埋め込みプレーヤー（リンクカード、decisions §48 の 2026-12-08 の追記。利用者の選択「動画もその場で再生」）。
    // 画面は ▶ が押されてから iframe を組む。Cookie を置かない youtube-nocookie.com だけを許し、取得を止めていれば開けない
    `frame-src ${ctx.core.linkCards.enabled ? "'self' https://www.youtube-nocookie.com" : "'self'"}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    // 同意画面の POST は 200 の中継ページで完結させてからクライアントへ戻すため、form-action は 'self' だけに閉じられる
    "form-action 'self'",
  ].join('; ')

  app.use('*', async (c, next) => {
    const path = new URL(c.req.url).pathname
    const result = checkHostAndOrigin(allowlist, c.req.header('host') ?? new URL(c.req.url).host, c.req.header('origin'), {
      publicOrigin: publicUrl,
      skipOrigin: path === '/mcp' || isCrossOriginPath(path),
    })
    if (!result.ok) {
      const error = new SynapstorError(
        'FORBIDDEN',
        `このホスト名からの接続は許可されていません（${result.reason}）`,
        'Add the host name to server.allowedHosts in synapstor.config.json (or pass --allow-host to `synapstor serve`).',
      )
      return c.json(errorBody(error), 403)
    }
    // 別 origin のクライアント（ブラウザ版の MCP Inspector など）がメタデータとトークンの入口を呼べるように。
    // どれも Cookie を見ないので、* にしても他人の権限で呼ばれることはない
    if (isCrossOriginPath(path) && c.req.method === 'OPTIONS') {
      return c.body(null, 204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
        'access-control-max-age': '600',
      })
    }
    await next()
    if (isCrossOriginPath(path)) c.header('access-control-allow-origin', '*')
    c.header('x-content-type-options', 'nosniff')
    // 添付の中身（/files、files.ts）は自分で CSP・x-frame-options・referrer-policy を決める（sandbox、PDF の
    // frame-ancestors 'self'）。ここで上書きすると、画面向けの CSP で返り、sandbox も PDF の全画面表示も効かなくなる
    const setDefault = (name: string, value: string) => {
      if (!c.res.headers.has(name)) c.header(name, value)
    }
    // 同意画面だけは same-origin。no-referrer だとフォームの POST の Origin が "null" になり、Origin の照合で弾いてしまう。
    // same-origin なら戻り先（claude.ai）へは Referer を送らないので、URL の中身は漏れない
    setDefault('referrer-policy', path.startsWith('/oauth/') ? 'same-origin' : 'no-referrer')
    setDefault('x-frame-options', 'DENY')
    // OAuth の画面（/oauth/*）は外部アプリ（Gemini・claude.ai 等）からポップアップで開かれ、戻ったあとに
    // window.opener で親ウィンドウへ完了を伝えることがある。COOP: same-origin は opener を切るため /oauth/* だけは付けない
    if (!path.startsWith('/oauth/')) c.header('cross-origin-opener-policy', 'same-origin')
    setDefault('content-security-policy', contentSecurityPolicy)
    if (secureCookies) c.header('strict-transport-security', 'max-age=31536000')
    // 認可・API の応答はキャッシュさせない。SSE（/api/events）のように自分で決めているものはそのまま
    if (path.startsWith('/oauth/') || (path.startsWith('/api/') && !c.res.headers.has('cache-control'))) c.header('cache-control', 'no-store')
  })
}

// 死活確認（compose の healthcheck、リバースプロキシの監視）。認証の前に置き、
// 中身は返さない。版や DB の状態を出すと、未認証の相手に手がかりを与えるため。
// SELECT 1 まで流すのは、HTTP だけ生きていて DB が開けない（ボリュームが外れた等）状態を
// 「不健康」として拾うため。repository を差し替えたテストでは db が無いので飛ばす
export function mountHealthz(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/healthz', (c) => {
    const db = (core.repos as Partial<SqliteRepositories>).db
    try {
      if (db) pingDatabase(db)
    } catch {
      return c.text('unhealthy', 503)
    }
    return c.text('ok')
  })
}
