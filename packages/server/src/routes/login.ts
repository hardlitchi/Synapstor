// ログイン（1 回限りのチケット → Cookie）: GET /login（画面から開く URL）と POST /api/auth/login（画面の JS から送る）。
// どちらも /api の認証より前に載せる。間に /api/* の本文の上限が入る（createApp）ので、mount を 2 つに分けている。
import { SynapstorError, type Actor } from '@synapstor/shared'
import type { Context, Hono } from 'hono'

import { isSuspended, type WebSessionOptions } from '../auth.js'
import type { AppContext, AppEnv } from '../context.js'
import { unauthenticated } from '../errors.js'
import { readJson } from './common.js'

const ENROLL_REFUSED_MESSAGE =
  'パスキーがすでに登録されているため、このログイン URL では外からパスキーを追加できません。' +
  'ログイン済みの端末の「設定」から URL を出すか、ホストで <code>docker compose exec synapstor synapstor login-url --recover</code> を実行してください。'

/** GET /login と POST /api/auth/login が共に使う検査。 */
function loginChecks(ctx: AppContext) {
  const { core, internetFacing, peer, loginLimiter, recordAudit } = ctx
  /** ログインの入口の総当たり対策。止めたら true。 */
  const loginBlocked = (c: Context<AppEnv>) => {
    const result = loginLimiter.take(peer(c).clientIp)
    if (result.ok) return false
    c.header('retry-after', String(result.retryAfterS))
    recordAudit(c, { kind: 'ratelimit', outcome: 'warn', detail: new URL(c.req.url).pathname })
    return true
  }

  /**
   * チケットでのログイン。外から（プロキシ越し）なら enroll のセッションにする: パスキーの登録しかできず、
   * 登録し終えたら full に上がる。チケットは初期設定と復旧のためのもので、URL が経路や履歴に残っても
   * それだけでナレッジや承認に届かないようにするため。この端末から直接なら従来どおり full。
   */
  const ticketSessionScope = (c: Context): WebSessionOptions['scope'] => (!internetFacing || peer(c).local ? 'full' : 'enroll')

  /**
   * パスキーがすでにあるのに、ふつうのチケットで外から enroll に入ろうとしたら断る。
   * enroll はパスキーを 1 つ登録すれば full に上がるので、起動ログや履歴から漏れたチケットが
   * そのまま乗っ取りの入口にならないよう、2 つ目以降は明示の --recover か、ログイン済みの人が
   * 画面から出したチケットに限る。判定はメンバー個人単位（decisions §30）。
   */
  const enrollRefused = (c: Context, scope: WebSessionOptions['scope'], recover: boolean, actor: Actor): boolean => {
    if (scope !== 'enroll' || recover || core.repos.webauthn.countActiveByActor(actor) === 0) return false
    recordAudit(c, { kind: 'login', outcome: 'fail', actor, detail: 'ticket from outside refused: passkeys exist and ticket is not --recover' })
    return true
  }
  return { loginBlocked, ticketSessionScope, enrollRefused }
}

export function mountLoginPage(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, tickets, recordAudit, startSession, countAuthFailure } = ctx
  const { loginBlocked, ticketSessionScope, enrollRefused } = loginChecks(ctx)
  app.get('/login', (c) => {
    // チケットの無い /login は画面のログイン（パスキー）へ。外に閉じているときは上の関所で 403 になる
    if (c.req.query('ticket') === undefined) return c.redirect('/', 302)
    if (loginBlocked(c)) {
      return c.html('<!doctype html><meta charset="utf-8"><title>Synapstor</title><p>短い時間にログインの試行が多すぎます。しばらく待ってからやり直してください。</p>', 429)
    }
    const entry = tickets.consumeTicket(c.req.query('ticket'))
    const actor = entry?.actor ?? null
    if (!entry || !actor) {
      countAuthFailure(c)
      recordAudit(c, { kind: 'login', outcome: 'fail', detail: 'invalid, expired or used ticket' })
      return c.html(
        '<!doctype html><meta charset="utf-8"><title>Synapstor</title>' +
          '<p>ログイン URL が無効か、期限切れか、使用済みです。<code>synapstor serve</code> の出力にある URL を開くか、' +
            '人のトークンで <code>synapstor login-url</code> を実行して新しい URL を出してください。</p>',
        401,
      )
    }
    if (isSuspended(core.repos.users.findByActor(actor))) {
      recordAudit(c, { kind: 'login', outcome: 'fail', actor, detail: 'user account is suspended' })
      return c.html('<!doctype html><meta charset="utf-8"><title>Synapstor</title><p>このアカウントは停止されています。チームのオーナーに確認してください。</p>', 403)
    }
    const scope = ticketSessionScope(c)
    if (enrollRefused(c, scope, entry.recover, actor)) {
      return c.html('<!doctype html><meta charset="utf-8"><title>Synapstor</title><p>' + ENROLL_REFUSED_MESSAGE + '</p>', 403)
    }
    startSession(c, actor, { scope })
    recordAudit(c, { kind: 'login', outcome: 'ok', actor, detail: scope === 'enroll' ? 'ticket from outside (passkey registration only)' : 'ticket' })
    // ticket を履歴に残さないよう、すぐ別の URL へ移す
    return c.redirect('/', 302)
  })
}

export function mountApiLogin(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, tickets, recordAudit, startSession, countAuthFailure } = ctx
  const { loginBlocked, ticketSessionScope, enrollRefused } = loginChecks(ctx)
  app.post('/api/auth/login', async (c) => {
    if (loginBlocked(c)) throw new SynapstorError('RATE_LIMITED', 'ログインの試行が多すぎます', 'Wait a minute and retry.', { retry_after_s: 60 })
    const body = (await readJson(c)) as { ticket?: unknown }
    const entry = tickets.consumeTicket(typeof body.ticket === 'string' ? body.ticket : undefined)
    if (!entry) {
      countAuthFailure(c)
      recordAudit(c, { kind: 'login', outcome: 'fail', detail: 'invalid, expired or used ticket' })
      throw unauthenticated()
    }
    const actor = entry.actor
    if (isSuspended(core.repos.users.findByActor(actor))) {
      recordAudit(c, { kind: 'login', outcome: 'fail', actor, detail: 'user account is suspended' })
      throw new SynapstorError('FORBIDDEN', 'このアカウントは停止されています', 'Ask a team owner to reactivate your account.')
    }
    const scope = ticketSessionScope(c)
    if (enrollRefused(c, scope, entry.recover, actor)) {
      throw new SynapstorError('FORBIDDEN', ENROLL_REFUSED_MESSAGE, 'Run `synapstor login-url --recover` on the host to add a passkey from outside.')
    }
    startSession(c, actor, { scope })
    recordAudit(c, { kind: 'login', outcome: 'ok', actor, detail: scope === 'enroll' ? 'ticket from outside (passkey registration only)' : 'ticket' })
    return c.body(null, 204)
  })
}
