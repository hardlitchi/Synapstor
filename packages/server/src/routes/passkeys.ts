// パスキーの登録・一覧・名前・取り消し、ほかの端末のログインを終える、別の端末でログインする URL（/api/auth/tickets）。
// /api の認証の後に載せる。tickets 以外は人の Web（Cookie）だけ。
import type { RegistrationResponseJSON } from '@simplewebauthn/server'
import {
  ACTOR_PATTERN,
  IssueTicketRequest,
  SynapstorError,
  type Actor,
  type ListPasskeysResponse,
  type LoginTicketResponse,
  type PasskeyRegisteredResponse,
  type RevokeOtherSessionsResponse,
} from '@synapstor/shared'
import type { Context, Hono } from 'hono'

import { isSuspended, type AuthContext } from '../auth.js'
import type { AppContext, AppEnv } from '../context.js'
import { invalidRequest, issuesOf } from '../errors.js'
import { defaultPasskeyName, normalizePasskeyName, PasskeyError, summaryOf } from '../passkey.js'
import { isObject, readJson, requireHuman, requireHumanCookie, requireUlid } from './common.js'

const HANDOFF_REFUSED_MESSAGE =
  'パスキーがすでに登録されているため、この画面からはスマホ用の URL を出せません。' +
  'スマホで登録するには、ホストで docker compose exec synapstor synapstor login-url --recover をもう一度実行し、その URL をスマホで開いてください。'

export function mountPasskeys(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, internetFacing, peer, expose, passkeys, handoffLimiter, recordAudit, issueLoginUrl, handoffKindFor, passkeyRateLimit } = ctx
  app.post('/api/auth/passkeys/register/options', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    passkeyRateLimit(c)
    // チャレンジはこのセッションに縛る（Cookie の ID のハッシュ）
    return c.json(await passkeys.registrationOptions(auth.principal.actor, auth.session!.idSha256))
  })

  app.post('/api/auth/passkeys/register/verify', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    passkeyRateLimit(c)
    const body = (await readJson(c)) as { response?: RegistrationResponseJSON; name?: unknown }
    const name = body.name === undefined || body.name === '' ? defaultPasskeyName(c.req.header('user-agent')) : normalizePasskeyName(body.name)
    if (name === null) throw invalidRequest('パスキーの名前は 1〜64 文字にしてください', [{ path: 'name', message: '1-64 characters, no control characters' }])
    if (!isObject(body.response)) throw invalidRequest('登録の応答がありません', [{ path: 'response', message: 'RegistrationResponseJSON required' }])
    const session = auth.session!
    let record
    try {
      record = await passkeys.verifyRegistration(auth.principal.actor, session.idSha256, body.response, name, c.req.header('origin'))
    } catch (error) {
      if (!(error instanceof PasskeyError)) throw error
      recordAudit(c, { kind: 'passkey.register', outcome: 'fail', actor: auth.principal.actor, detail: `${error.reason}: ${error.message}` })
      throw new SynapstorError('FORBIDDEN', 'パスキーを登録できませんでした', 'Start the registration again from the button. The challenge is valid for 5 minutes and only once.')
    }
    // 外からチケットで入っただけのセッションは、登録し終えたらふつうのセッションに上げる（そのパスキーに結びつける）
    if (session.scope === 'enroll') core.repos.tokens.upgradeWebSession(session.idSha256, record.id)
    recordAudit(c, { kind: 'passkey.register', outcome: 'ok', actor: auth.principal.actor, detail: record.name })
    return c.json<PasskeyRegisteredResponse>({ passkey: summaryOf(record), web_available: peer(c).local || !internetFacing || expose === 'all' }, 201)
  })

  app.get('/api/auth/passkeys', (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    return c.json<ListPasskeysResponse>({
      items: passkeys.list(auth.principal.actor),
      rp_id: passkeys.rp.id,
      local: peer(c).local,
      handoff: handoffKindFor(new URL(c.req.url).origin),
    })
  })

  const findOwnPasskey = (auth: AuthContext, id: string) => {
    const record = core.repos.webauthn.findById(requireUlid(id, 'パスキー'))
    if (!record || record.status !== 'active' || record.actor !== auth.principal.actor) {
      throw new SynapstorError('NOT_FOUND', `パスキー「${id}」が見つかりません`, 'Reload the list of passkeys.', { did_you_mean: [] })
    }
    return record
  }

  app.post('/api/auth/passkeys/:id/rename', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const record = findOwnPasskey(auth, c.req.param('id'))
    const body = (await readJson(c)) as { name?: unknown }
    const name = normalizePasskeyName(isObject(body) ? body.name : undefined)
    if (name === null) throw invalidRequest('パスキーの名前は 1〜64 文字にしてください', [{ path: 'name', message: '1-64 characters, no control characters' }])
    core.repos.webauthn.rename(record.id, name)
    recordAudit(c, { kind: 'passkey.rename', outcome: 'ok', actor: auth.principal.actor, detail: `${record.name} → ${name}` })
    return c.json(summaryOf({ ...record, name }))
  })

  app.post('/api/auth/passkeys/:id/revoke', (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const record = findOwnPasskey(auth, c.req.param('id'))
    // 外からその本人の最後の 1 つを消すと、そのメンバーは外からは二度と入れなくなる。消すならホストで行う
    if (!peer(c).local && core.repos.webauthn.countActiveByActor(auth.principal.actor) <= 1) {
      throw new SynapstorError(
        'FORBIDDEN',
        'これが最後のパスキーなので、外からは取り消せません',
        'Register another passkey first, or revoke it from the host (http://127.0.0.1 on the machine running synapstor serve).',
      )
    }
    const ended = core.repos.transaction((repos) => {
      repos.webauthn.revoke(record.id, core.clock.now().toISOString())
      // 無くした端末のパスキーで入ったセッションも、取り消しと同時に終わらせる
      return repos.tokens.deleteWebSessionsByCredential(record.id)
    })
    recordAudit(c, { kind: 'passkey.revoke', outcome: 'ok', actor: auth.principal.actor, detail: `${record.name} (sessions ended: ${ended})` })
    return c.body(null, 204)
  })

  /**
   * ほかの端末の Web のログインをすべて終える（今の端末は残す）。Cookie が盗まれたかもしれないとき、
   * 最長の寿命（SYNAPSTOR_SESSION_MAX_AGE_DAYS）を待たずに終わらせるため。Cookie で入った人だけ:
   * 「今の端末」は Cookie のセッションでしか決まらないのと、人のトークンで呼べると、漏れたトークンで
   * 持ち主の画面を締め出せてしまうため。接続トークン・OAuth の許可は消さない（それぞれの画面で取り消す）。
   */
  app.post('/api/auth/sessions/revoke-others', (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const ended = core.repos.tokens.deleteOtherWebSessions(auth.principal.actor, auth.session!.idSha256)
    recordAudit(c, { kind: 'session.revoke_others', outcome: 'ok', actor: auth.principal.actor, detail: `sessions ended: ${ended}` })
    return c.json<RevokeOtherSessionsResponse>({ ended })
  })

  /** スマホなど別の端末でログインするための新しい URL（人だけ）。他メンバー宛ての招待・復旧はオーナーのみ。 */
  app.post('/api/auth/tickets', async (c) => {
    const auth = c.get('auth')
    requireHuman(auth)
    const parsed = IssueTicketRequest.safeParse(await readJson(c, true))
    if (!parsed.success) throw invalidRequest('本文が不正です', issuesOf(parsed.error))
    const origin = new URL(c.req.url).origin
    if (auth.session?.scope === 'enroll') {
      if (parsed.data.actor !== undefined && parsed.data.actor !== auth.principal.actor) {
        throw new SynapstorError('FORBIDDEN', 'パスキーを登録するまで他メンバーの招待 URL は出せません', 'Register your passkey first.')
      }
      const { url, expiresAt } = issueHandoffFromEnroll(c, auth.session.idSha256, origin, auth.principal.actor)
      return c.json<LoginTicketResponse>({ login_url: url, expires_at: expiresAt.toISOString(), handoff: handoffKindFor(origin) }, 201)
    }
    let targetActor = auth.principal.actor
    if (parsed.data.actor !== undefined) {
      const raw = parsed.data.actor.trim()
      const candidate = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
      if (!ACTOR_PATTERN.test(candidate) || !candidate.startsWith('human:')) {
        throw invalidRequest('メンバーの名前が規則に合いません', [{ path: 'actor', message: 'must match human:<name>' }])
      }
      targetActor = candidate
    }
    if (targetActor !== auth.principal.actor) {
      if (!core.isOwner(auth.principal)) {
        throw new SynapstorError('FORBIDDEN', '他メンバーのログイン URL はオーナーだけが出せます', 'Ask a team owner to issue an invite or recovery URL.')
      }
      const targetUser = core.repos.users.findByActor(targetActor)
      if (!targetUser) {
        throw new SynapstorError('NOT_FOUND', `メンバー「${targetActor}」が見つかりません`, 'Register the member first.', { did_you_mean: [] })
      }
      if (isSuspended(targetUser)) {
        throw new SynapstorError('FORBIDDEN', '停止中のメンバーにはログイン URL を出せません', 'Activate the member before issuing a login URL.')
      }
    }
    // 画面（パスキーでログイン済みの Cookie）から自分用に出すチケットは、別の端末を足すためのものなので recover。
    // 他メンバー宛ては明示的に recover: true のときだけ復旧用（省略時は初回招待用）。
    const recover = parsed.data.recover === true || (targetActor === auth.principal.actor && auth.session?.scope === 'full')
    const { url, expiresAt } = issueLoginUrl(origin, { actor: targetActor, recover }, c)
    return c.json<LoginTicketResponse>({ login_url: url, expires_at: expiresAt.toISOString(), handoff: handoffKindFor(origin) }, 201)
  })

  /**
   * 初期設定の画面（enroll）から、自分のスマホへ渡す URL を出す。PC で開いたが PC に認証器が無い、という人のため。
   *
   * 出すのはパスキーが 0 件のときだけで、ふつうのチケット（recover なし）。0 件なら外からのふつうのチケットは
   * enroll になるので、この enroll が持つ力（パスキーを 1 つ登録できる）を超えるものは渡さない。
   * パスキーが 1 つでもある（--recover で入った復旧の enroll）ときは断る: recover のチケットを enroll から
   * 出せると、漏れた復旧 URL 1 つで登録の入口を増やせてしまうため。スマホにはホストで --recover を出し直してもらう。
   */
  const issueHandoffFromEnroll = (c: Context, sessionHash: string, origin: string, actor: Actor) => {
    if (core.repos.webauthn.countActiveByActor(actor) > 0) {
      recordAudit(c, { kind: 'login.ticket', outcome: 'fail', actor, detail: 'handoff refused: passkeys exist (recovery enroll)' })
      throw new SynapstorError('FORBIDDEN', HANDOFF_REFUSED_MESSAGE, 'Run `synapstor login-url --recover` on the host again and open that URL on the phone.')
    }
    const limit = handoffLimiter.take(sessionHash)
    if (!limit.ok) {
      recordAudit(c, { kind: 'ratelimit', outcome: 'warn', actor, detail: 'login.ticket handoff' })
      throw new SynapstorError('RATE_LIMITED', 'スマホ用の URL を短い時間に出しすぎました', 'Wait a few minutes and retry.', { retry_after_s: limit.retryAfterS })
    }
    return issueLoginUrl(origin, { actor, handoff: true }, c)
  }
}
