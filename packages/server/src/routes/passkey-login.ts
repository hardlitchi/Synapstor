// パスキーでのログイン（未ログインで呼ぶ）とログアウト。チャレンジの発行・検証は PasskeyService、ここは Cookie と記録だけ。
// /api の認証より前に載せる（外に閉じていても、exposure.ts の isAlwaysExposed で外から届く）。
import type { AuthenticationResponseJSON } from '@simplewebauthn/server'
import { SynapstorError } from '@synapstor/shared'
import type { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'

import { endWebSession, isSuspended, randomSecret, sha256 } from '../auth.js'
import type { AppContext, AppEnv } from '../context.js'
import { PasskeyError } from '../passkey.js'
import { readJson } from './common.js'

export function mountPasskeyLogin(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, passkeys, preauthCookie, secureCookies, sessionCookie, recordAudit, startSession, passkeyRateLimit } = ctx
  app.post('/api/auth/passkeys/login/options', async (c) => {
    passkeyRateLimit(c)
    if (passkeys.activeCount() === 0) {
      throw new SynapstorError(
        'FORBIDDEN',
        'パスキーがまだ登録されていません',
        'On the host, run `synapstor login-url` (or `docker compose exec synapstor synapstor login-url`), open the URL and register a passkey.',
      )
    }
    // チャレンジをこのブラウザに縛る。別のブラウザで取ったチャレンジへの応答を、ここで使わせないため
    const binding = randomSecret(32)
    setCookie(c, preauthCookie, binding, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      secure: secureCookies || new URL(c.req.url).protocol === 'https:',
      maxAge: 5 * 60,
    })
    return c.json(await passkeys.authenticationOptions(sha256(binding)))
  })

  app.post('/api/auth/passkeys/login/verify', async (c) => {
    passkeyRateLimit(c)
    const binding = getCookie(c, preauthCookie)
    // チャレンジは 1 回限り。成否に関わらず Cookie も消す
    deleteCookie(c, preauthCookie, { path: '/', secure: secureCookies })
    const body = (await readJson(c)) as AuthenticationResponseJSON
    const fail = (outcome: 'fail' | 'warn', kind: string, detail: string) => {
      recordAudit(c, { kind, outcome, detail })
      return new SynapstorError(
        'UNAUTHENTICATED',
        'パスキーでログインできませんでした',
        'Try again with a registered passkey. If you lost it, issue a login URL on the host (`synapstor login-url`) and register a new one.',
      )
    }
    if (!binding || binding.length > 200) throw fail('fail', 'login.passkey', 'no pre-auth cookie (call login/options first)')
    let credential
    try {
      credential = await passkeys.verifyAuthentication(sha256(binding), body, c.req.header('origin'))
    } catch (error) {
      if (!(error instanceof PasskeyError)) throw error
      if (error.reason === 'counter') throw fail('warn', 'passkey.clone_suspected', error.message)
      throw fail(error.reason === 'revoked' ? 'warn' : 'fail', 'login.passkey', `${error.reason}: ${error.message}`)
    }
    if (isSuspended(core.repos.users.findByActor(credential.actor))) {
      throw fail('warn', 'login.passkey', 'user account is suspended')
    }
    startSession(c, credential.actor, { credentialId: credential.id })
    recordAudit(c, { kind: 'login.passkey', outcome: 'ok', actor: credential.actor, detail: credential.name })
    return c.json({ actor: credential.actor })
  })

  app.post('/api/auth/logout', (c) => {
    const sessionId = getCookie(c, sessionCookie)
    if (sessionId) endWebSession(core, sessionId)
    deleteCookie(c, sessionCookie, { path: '/', secure: secureCookies })
    return c.body(null, 204)
  })
}
