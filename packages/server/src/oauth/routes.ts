import type { Principal } from '@synapstor/shared'
import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { PeerInfo } from '../net.js'
import { IpRateLimiter } from '../rate-limit.js'
import { consentPage, errorPage, interstitialPage, loginRequiredPage, PASSKEY_LOGIN_SCRIPT, relativeAgo } from './pages.js'
import { defaultAgentName, OAuthError, type AuditFn, type OAuthService } from './service.js'

/**
 * =============================================================================
 * OAuth の HTTP の入口
 * =============================================================================
 *   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
 *   GET  /.well-known/oauth-authorization-server        RFC 8414
 *   POST /oauth/register                                RFC 7591（公開クライアントだけ）
 *   GET  /oauth/authorize                               検証して中継ページ → /oauth/consent
 *   GET  /oauth/consent?request=<id>                    同意画面（人の Cookie が要る）
 *   POST /oauth/consent                                 許可・拒否（Cookie + CSRF + Origin）
 *   POST /oauth/token                                   authorization_code / refresh_token
 *   POST /oauth/revoke                                  RFC 7009
 *   GET  /oauth/passkey-login.js                        同意画面のログイン（パスキー）で使うスクリプト
 */

export interface OAuthRouteDeps {
  service: OAuthService
  /** 人の Web セッション（Cookie）。ログインの方法が変わっても、ここ 1 か所を差し替えれば済むように関数で受ける。 */
  requireHumanSession(c: Context): Principal | null
  /** 生きているパスキーの数。0 なら同意画面のログインで「まだ登録されていない」と明示する。 */
  passkeyCount(): number
  peer(c: Context): PeerInfo
  audit(c: Context): AuditFn
  now(): Date
}

const FORM_MAX_BYTES = 64 * 1024

export function mountOAuth(app: Hono<any>, deps: OAuthRouteDeps): void {
  const { service } = deps
  const now = () => deps.now().getTime()
  const limits = {
    // 登録は誰でも呼べるので、IP あたり 1 時間に 10 回まで（未使用のものは 24 時間で消える）
    register: new IpRateLimiter(10, 60 * 60 * 1000, now),
    token: new IpRateLimiter(60, 60 * 1000, now),
    authorize: new IpRateLimiter(30, 60 * 1000, now),
  }
  const limited = (c: Context, limiter: IpRateLimiter, json: boolean) => {
    const result = limiter.take(deps.peer(c).clientIp)
    if (result.ok) return null
    c.header('retry-after', String(result.retryAfterS))
    deps.audit(c)({ kind: 'ratelimit', outcome: 'warn', detail: new URL(c.req.url).pathname })
    return json
      ? c.json({ error: 'slow_down', error_description: `Too many requests. Retry after ${result.retryAfterS}s.` }, 429)
      : c.html(errorPage('短い時間に要求が多すぎます。しばらく待ってからやり直してください。'), 429)
  }

  // 本文は小さいものだけ。Content-Length が無い・偽りでも、読みながら上限で打ち切る（hono の bodyLimit）
  app.use(
    '/oauth/*',
    bodyLimit({
      maxSize: FORM_MAX_BYTES,
      onError: (c) => c.json({ error: 'invalid_request', error_description: 'The request body is too large' }, 413),
    }),
  )

  // --- メタデータ ---------------------------------------------------------------
  const prm = (c: Context) => c.json(service.protectedResourceMetadata())
  app.get('/.well-known/oauth-protected-resource', prm)
  app.get('/.well-known/oauth-protected-resource/mcp', prm)
  app.get('/.well-known/oauth-authorization-server', (c) => c.json(service.authorizationServerMetadata()))

  // --- 動的登録 ---------------------------------------------------------------
  app.post('/oauth/register', async (c) => {
    const blocked = limited(c, limits.register, true)
    if (blocked) return blocked
    let body: unknown
    try {
      const text = await readLimited(c)
      body = JSON.parse(text)
    } catch {
      return c.json({ error: 'invalid_client_metadata', error_description: 'The request body must be JSON' }, 400)
    }
    try {
      return c.json(service.register(body, deps.peer(c).clientIp, deps.audit(c)), 201)
    } catch (error) {
      return oauthErrorResponse(c, error)
    }
  })

  // --- 認可 ---------------------------------------------------------------
  app.get('/oauth/authorize', (c) => {
    const blocked = limited(c, limits.authorize, false)
    if (blocked) return blocked
    const result = service.validateAuthorize(c.req.query())
    if (result.kind === 'page-error') return c.html(errorPage(result.message), 400)
    if (result.kind === 'redirect-error') return c.redirect(result.location, 302)
    const { id } = service.createPending(result.request)
    // ここでは Cookie を読まない。claude.ai からの遷移には SameSite=Strict の Cookie が付かないので、
    // 自分のページから同意画面へ移り直す（中継ページ）
    return c.html(interstitialPage(`/oauth/consent?request=${encodeURIComponent(id)}`))
  })

  app.get('/oauth/consent', (c) => {
    const blocked = limited(c, limits.authorize, false)
    if (blocked) return blocked
    const id = c.req.query('request')
    const request = service.peekPending(id)
    if (!request || !id) return c.html(errorPage('この確認画面は期限切れか、既に使われています。接続元のアプリから接続をやり直してください。'), 400)
    const human = deps.requireHumanSession(c)
    if (!human) return c.html(loginRequiredPage(`/oauth/consent?request=${encodeURIComponent(id)}`, { passkeys: deps.passkeyCount() }), 401)
    // 表示のたびに CSRF トークンを作り直す（前の画面のトークンは使えなくなる）
    const { csrf } = service.reissueCsrf(id)
    return c.html(
      consentPage({
        request,
        requestId: id,
        csrf,
        approver: human.actor,
        defaultAgentName: defaultAgentName(request.redirectUri),
        registeredAgo: relativeAgo(request.client.created_at, deps.now()),
      }),
    )
  })

  app.post('/oauth/consent', async (c) => {
    const blocked = limited(c, limits.authorize, false)
    if (blocked) return blocked
    // 別のサイトのフォームから押させない。SameSite=Strict の Cookie と CSRF トークンに加えて、
    // Origin が外向きの origin と完全に一致することを求める（Origin を付けないブラウザは無いので必須にする）
    const origin = c.req.header('origin')
    const fetchSite = c.req.header('sec-fetch-site')
    if (origin !== service.issuer || (fetchSite !== undefined && fetchSite !== 'same-origin')) {
      deps.audit(c)({ kind: 'oauth.consent', outcome: 'fail', detail: `bad origin ${origin ?? '(none)'}` })
      return c.html(errorPage('この画面以外から送られた要求なので受け付けませんでした。'), 403)
    }
    let form: URLSearchParams
    try {
      form = parseForm(await readLimited(c))
    } catch {
      return c.html(errorPage('送信の形が正しくありません。'), 400)
    }
    const id = form.get('request_id') ?? undefined
    const human = deps.requireHumanSession(c)
    if (!human) {
      // 要求は消さない。ログインしてから同じ画面で押し直せるように
      return c.html(loginRequiredPage(`/oauth/consent?request=${encodeURIComponent(id ?? '')}`, { passkeys: deps.passkeyCount() }), 401)
    }
    const request = service.takePending(id, form.get('csrf_token') ?? undefined)
    if (!request) {
      deps.audit(c)({ kind: 'oauth.consent', outcome: 'fail', actor: human.actor, detail: 'invalid or expired CSRF token' })
      return c.html(errorPage('確認画面の期限が切れたか、既に送信済みです。接続元のアプリから接続をやり直してください。'), 400)
    }
    const decision = form.get('decision')
    if (decision !== 'approve') return c.html(interstitialPage(service.deny(request, human, deps.audit(c)), 'アプリへ戻っています'))
    const agentName = (form.get('agent_name') ?? '').trim()
    try {
      const location = service.approve(request, human, { agentName, readOnly: form.get('read_only') === '1' }, deps.audit(c))
      // 302 にすると Chrome がリダイレクトチェーンの 2 ホップ目以降（例: Google の中継先 → gemini.google.com）も
      // 元のページの CSP form-action で検査して止める。200 の中継ページでフォーム送信を完結させてから戻す
      return c.html(interstitialPage(location, 'アプリへ戻っています'))
    } catch (error) {
      if (error instanceof OAuthError && error.error === 'invalid_request') {
        // 名前の打ち間違い。要求は取り出してしまったので、もう一度画面を出せるよう入れ直す
        const { id: retryId } = service.createPending(request)
        return c.html(
          errorPage(`名前「${agentName}」は使えません。小文字英数と . _ - で、先頭は英数字にしてください。`, `/oauth/consent?request=${encodeURIComponent(retryId)}`),
          400,
        )
      }
      throw error
    }
  })

  // 同意画面のログイン用。中身は固定の文字列なので、要求ごとに組み立てるものは無い
  app.get('/oauth/passkey-login.js', (c) => c.body(PASSKEY_LOGIN_SCRIPT, 200, { 'content-type': 'text/javascript; charset=utf-8' }))

  // --- トークン ---------------------------------------------------------------
  app.post('/oauth/token', async (c) => {
    c.header('cache-control', 'no-store')
    c.header('pragma', 'no-cache')
    const blocked = limited(c, limits.token, true)
    if (blocked) return blocked
    try {
      const form = await readForm(c)
      return c.json(service.token(Object.fromEntries(form), basicClientId(c), deps.audit(c)))
    } catch (error) {
      return oauthErrorResponse(c, error)
    }
  })

  app.post('/oauth/revoke', async (c) => {
    const blocked = limited(c, limits.token, true)
    if (blocked) return blocked
    try {
      const form = await readForm(c)
      service.revoke(Object.fromEntries(form), basicClientId(c), deps.audit(c))
      return c.body(null, 200)
    } catch (error) {
      return oauthErrorResponse(c, error)
    }
  })
}

/** 上限は /oauth/* の bodyLimit が読みながら確かめる。ここに来た本文は上限以下。 */
async function readLimited(c: Context): Promise<string> {
  return await c.req.text()
}

/** RFC 6749 §3.2: トークンの入口は application/x-www-form-urlencoded。同じ名前が 2 回来たら拒む。 */
async function readForm(c: Context): Promise<URLSearchParams> {
  const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  if (type !== 'application/x-www-form-urlencoded') throw new OAuthError('invalid_request', 'Content-Type must be application/x-www-form-urlencoded')
  return parseForm(await readLimited(c))
}

function parseForm(text: string): URLSearchParams {
  const form = new URLSearchParams(text)
  const seen = new Set<string>()
  for (const key of form.keys()) {
    if (seen.has(key)) throw new OAuthError('invalid_request', `Parameter ${key} is repeated`)
    seen.add(key)
  }
  return form
}

/** client_secret_basic で来たときの client_id。公開クライアントなのでシークレットは見ない。 */
function basicClientId(c: Context): string | null {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(c.req.header('authorization') ?? '')
  if (!match) return null
  try {
    const decoded = Buffer.from(match[1]!, 'base64').toString('utf8')
    const id = decoded.split(':')[0]
    return id ? decodeURIComponent(id) : null
  } catch {
    return null
  }
}

function oauthErrorResponse(c: Context, error: unknown) {
  if (error instanceof OAuthError) {
    if (error.status === 401) c.header('www-authenticate', 'Basic realm="synapstor"')
    return c.json(error.toJSON(), error.status as 400)
  }
  throw error
}
