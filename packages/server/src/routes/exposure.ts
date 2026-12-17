// 外に出す範囲（decisions §14）の関所。外から Web・/api・ログインを開けるかを、SYNAPSTOR_EXPOSE・パスキーの有無・
// enroll のセッションで決める。Host / Origin の検査のすぐ後、ほかのどの経路よりも前に載せる。
import { SynapstorError } from '@synapstor/shared'
import type { Context, Hono } from 'hono'
import { getCookie } from 'hono/cookie'

import { authenticateCookie } from '../auth.js'
import { ENROLL_API_PATHS, type AppContext, type AppEnv } from '../context.js'
import { errorBody } from '../errors.js'
import { exposureDeniedPage } from '../oauth/pages.js'

/** パスキーでログインする入口。未ログインで呼ぶので、外に何を出すかに関わらず常に開けておく。 */
const PASSKEY_LOGIN_PATHS = new Set(['/api/auth/passkeys/login/options', '/api/auth/passkeys/login/verify'])

/**
 * 外に出す範囲（SYNAPSTOR_EXPOSE）やパスキーの有無に関わらず、外から常に受ける入口。
 * /mcp と OAuth はコネクタそのもの、/healthz はプロキシの監視、ログアウトは自分の Cookie を消すだけ。
 * 同意画面のログイン（/oauth/passkey-login.js とパスキーのログイン）も、Web を閉じていても同意できるようにここに入れる。
 */
function isAlwaysExposed(path: string): boolean {
  return (
    path === '/mcp' ||
    path === '/healthz' ||
    path === '/api/auth/logout' ||
    path.startsWith('/oauth/') ||
    path.startsWith('/.well-known/') ||
    PASSKEY_LOGIN_PATHS.has(path)
  )
}

/** enroll のセッションに見せてよいもの: 画面の静的ファイル（SPA の殻）と、パスキーの登録に要る /api だけ。 */
function isEnrollPath(method: string, path: string): boolean {
  if (ENROLL_API_PATHS.has(path)) return true
  return (method === 'GET' || method === 'HEAD') && !path.startsWith('/api/') && path !== '/login'
}

export function mountExposure(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, internetFacing, sessionCookie, peer, expose, passkeys, sessionLifetime } = ctx
  /**
   * 外（ループバック以外。リバースプロキシ越しを含む）から Web・/api・ログインを開けるのは、
   * SYNAPSTOR_EXPOSE=all で、パスキーが 1 つ以上あるときだけ。パスキーが無いうちに開けておくと、
   * ログイン URL が漏れただけで外から入られてしまうため。閉じていても /mcp・OAuth・パスキーのログインは通す。
   * https の publicUrl が無いときは外に出していない（ループバック・VPN・閉じたネットワーク）ので、ここでは何もしない。
   */
  const exposureDenied = (c: Context): 'no-passkey' | 'connector-only' | null => {
    if (!internetFacing) return null
    const path = new URL(c.req.url).pathname
    if (isAlwaysExposed(path) || peer(c).local) return null
    // チケットのログインは、外からなら enroll（パスキーの登録しかできない）のセッションにしかならない（下の /login）
    if (path === '/login' && c.req.query('ticket') !== undefined) return null
    if (expose === 'all' && passkeys.activeCount() > 0) return null
    if (isEnrollPath(c.req.method, path) && authenticateCookie(core, getCookie(c, sessionCookie), sessionLifetime)?.session?.scope === 'enroll') return null
    return expose === 'connector' ? 'connector-only' : 'no-passkey'
  }

  app.use('*', async (c, next) => {
    const denied = exposureDenied(c)
    if (!denied) return await next()
    if (new URL(c.req.url).pathname.startsWith('/api/')) {
      const error = new SynapstorError(
        'FORBIDDEN',
        denied === 'connector-only' ? 'この Synapstor は外から Web と /api を受け付けていません（SYNAPSTOR_EXPOSE=connector）' : 'パスキーがまだ登録されていないため、外からは使えません',
        denied === 'connector-only'
          ? 'Use /mcp from agents, or use the web UI on the host.'
          : 'On the host, run `docker compose exec synapstor synapstor login-url`, open the URL and register the first passkey.',
      )
      return c.json(errorBody(error), 403)
    }
    return c.html(exposureDeniedPage(denied), 403)
  })
}
