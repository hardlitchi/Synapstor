// チームメンバー管理（decisions §30）と、端末をつなぐコードの発行（/api/connect-codes）。
// /api の認証の後に載せる。どれも人だけ（人の Bearer も通る。オーナーかどうかは core が見る）。
import {
  CreateConnectCodeRequest,
  normalizeHostName,
  SynapstorError,
  type ConnectCodeResponse,
  type CreateUserResponse,
  type SuspendUserResponse,
} from '@synapstor/shared'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { invalidRequest, issuesOf } from '../errors.js'
import { isLoopbackUrl, readJson, requireHuman } from './common.js'
import { HOOK_SCRIPT_PATH, hookScript } from './connect.js'

export function mountUsers(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, publicUrl, connectCodes, tickets, recordAudit, issueLoginUrl, handoffKindFor } = ctx
  app.get('/api/users', (c) => {
    const auth = c.get('auth')
    requireHuman(auth)
    return c.json(core.listUsers(auth.principal))
  })

  app.post('/api/users', async (c) => {
    const auth = c.get('auth')
    requireHuman(auth)
    const user = core.registerUser(auth.principal, (await readJson(c)) as never)
    const origin = new URL(c.req.url).origin
    const { url, expiresAt } = issueLoginUrl(origin, { actor: user.actor, recover: false }, c)
    return c.json<CreateUserResponse>({ user, login_url: url, expires_at: expiresAt.toISOString(), handoff: handoffKindFor(origin) }, 201)
  })

  app.post('/api/users/:actor/suspend', async (c) => {
    const auth = c.get('auth')
    requireHuman(auth)
    const target = decodeURIComponent(c.req.param('actor'))
    const body = (await readJson(c, true)) as { reason?: unknown }
    const reason = typeof body?.reason === 'string' ? body.reason : undefined
    const result = core.suspendUser(auth.principal, target, reason)
    tickets.revokeActor(result.user.actor)
    connectCodes.revokeActor(result.user.actor)
    return c.json<SuspendUserResponse>(result)
  })

  app.post('/api/users/:actor/activate', (c) => {
    const auth = c.get('auth')
    requireHuman(auth)
    const target = decodeURIComponent(c.req.param('actor'))
    return c.json(core.activateUser(auth.principal, target))
  })

  /** 端末をつなぐコード（人だけ）。端末で `synapstor connect` に渡し、/oauth/connect でトークンに換える。 */
  app.post('/api/connect-codes', async (c) => {
    const auth = c.get('auth')
    requireHuman(auth)
    const parsed = CreateConnectCodeRequest.safeParse(await readJson(c, true))
    if (!parsed.success) throw invalidRequest('本文が不正です', issuesOf(parsed.error))
    const host = parsed.data.host === undefined || parsed.data.host.trim() === '' ? null : normalizeHostName(parsed.data.host)
    if (parsed.data.host?.trim() && !host) {
      throw invalidRequest('端末名に使える文字がありません', [{ path: 'host', message: 'lowercase letters, digits, - and _' }])
    }
    const issued = connectCodes.issue(auth.principal.actor, host)
    if (!issued) {
      recordAudit(c, { kind: 'ratelimit', outcome: 'warn', actor: auth.principal.actor, detail: 'connect codes pending' })
      throw new SynapstorError('RATE_LIMITED', 'つなぐためのコードを出しすぎています', 'Use one of the codes you already issued, or wait 10 minutes.', { retry_after_s: 600 })
    }
    recordAudit(c, { kind: 'connect.code', outcome: 'ok', actor: auth.principal.actor, detail: host ?? '(host from device)' })
    const base = publicUrl ?? new URL(c.req.url).origin
    // http の LAN の URL（閉じたネットワーク）では、CLI が平文でトークンを受け取ることを明示的に許す必要がある
    const insecure = base.startsWith('http:') && !isLoopbackUrl(base) ? ' --insecure-http' : ''
    return c.json<ConnectCodeResponse>(
      {
        code: issued.code,
        expires_at: issued.expiresAt.toISOString(),
        command: `synapstor connect ${base}${insecure} --code ${issued.code}`,
        // 落としてから実行する（curl | sh にしない。中身を見てから動かせるように、また途中で切れた半端なスクリプトを動かさないため）
        script_command: `curl -fsSLo synapstor-hook.sh ${base}${HOOK_SCRIPT_PATH} && sh synapstor-hook.sh connect ${base}${insecure} --code ${issued.code}`,
        script_sha256: hookScript.sha256,
        host,
      },
      201,
    )
  })
}
