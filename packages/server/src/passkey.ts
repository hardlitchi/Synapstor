import { randomBytes } from 'node:crypto'
import { createUlidGenerator, type SynapstorCore, type WebAuthnCredentialRecord } from '@synapstor/core'
import type { Actor, PasskeySummary } from '@synapstor/shared'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'

/**
 * =============================================================================
 * パスキー（WebAuthn）
 * =============================================================================
 * 外から Web に入る人のログインはパスキーだけにする（decisions §14）。パスワードと TOTP を持たないのは、
 * 総当たりとフィッシングの的を増やさないため。パスキーは origin に縛られるので、偽のサイトに入力させても使えない。
 *
 * 守っていること:
 *   - RP ID と origin は publicUrl だけから決める（リクエストの Host や X-Forwarded-Host からは作らない）。
 *     publicUrl が無い手元の開発では localhost（ポートは問わない）
 *   - チャレンジはサーバーのメモリにだけ置き、1 回限り・5 分。登録はログイン中のセッションに、ログインは
 *     ログイン前の Cookie に縛る（別のブラウザで取ったチャレンジを流用させない）
 *   - ユーザー検証（生体認証・PIN）を必須にする。端末に触れるだけでは通さない
 *   - 署名カウンタが進まない応答は、複製された認証器を疑って受けない（core の recordUse が 1 文で比べて更新する）
 *   - 発見可能な資格情報（resident key）を求め、ログインでは allowCredentials を空にする。
 *     未ログインの相手に「どのパスキーがあるか」（資格情報の ID）を見せないため
 */

/** チャレンジの寿命。端末の生体認証を待つ間に切れない長さで、取り置きを長く残さない程度。 */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000
/** 覚えておくチャレンジの上限。ログイン前の入口は誰でも叩けるので、メモリを際限なく使わせない。 */
const CHALLENGE_MAX = 10_000
export const PASSKEY_NAME_MAX = 64
const RP_NAME = 'Synapstor'

type Purpose = 'register' | 'login'

interface ChallengeEntry {
  challenge: string
  expiresAt: number
  /** 登録のとき、options で渡した user.id（verify の結果には含まれないので覚えておく）。 */
  userHandle?: string
  actor?: Actor
}

/**
 * 1 回限りのチャレンジ。キーは「用途 + 縛り先のハッシュ」（セッション ID か、ログイン前の Cookie の SHA-256）。
 * 同じ縛り先で取り直したら前のものは捨てる（画面でボタンを 2 回押したときに古い方を残さない）。
 * DB に置かないのは、5 分の値を永続化する理由が無く、再起動で確実に消えてほしいため（ログインチケットと同じ）。
 */
export class ChallengeStore {
  private readonly entries = new Map<string, ChallengeEntry>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = CHALLENGE_TTL_MS,
  ) {}

  put(purpose: Purpose, binding: string, entry: Omit<ChallengeEntry, 'expiresAt'>): void {
    this.sweep()
    if (this.entries.size >= CHALLENGE_MAX) {
      // 一番古いものから捨てる（Map は入れた順）。正規の利用者は取り直せば済む
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    const key = `${purpose}:${binding}`
    this.entries.delete(key)
    this.entries.set(key, { ...entry, expiresAt: this.now() + this.ttlMs })
  }

  /** 取り出したらその場で消す（検証に失敗しても使い回させない）。期限切れなら null。 */
  take(purpose: Purpose, binding: string): ChallengeEntry | null {
    const key = `${purpose}:${binding}`
    const entry = this.entries.get(key)
    if (!entry) return null
    this.entries.delete(key)
    return entry.expiresAt > this.now() ? entry : null
  }

  get size(): number {
    return this.entries.size
  }

  private sweep(): void {
    const now = this.now()
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key)
  }
}

/** 検証に失敗した理由。画面には細かく出さず、auth_events に残す。 */
export class PasskeyError extends Error {
  constructor(
    readonly reason: 'no_challenge' | 'unknown_credential' | 'revoked' | 'invalid' | 'counter' | 'actor_mismatch',
    message: string,
  ) {
    super(message)
  }
}

export interface RelyingParty {
  id: string
  /** 応答の origin として受け付けるもの。publicUrl が無いときは localhost の任意のポート。 */
  origins(requestOrigin: string | undefined): string[]
}

/** RP ID と origin を publicUrl だけから決める。 */
export function relyingPartyFor(publicUrl: string | undefined): RelyingParty {
  if (publicUrl) {
    const url = new URL(publicUrl)
    return { id: url.hostname, origins: () => [url.origin] }
  }
  return {
    id: 'localhost',
    // ポートは開発のたびに変わるので、localhost である限りは要求の Origin をそのまま期待値にする。
    // それ以外のホスト名は RP ID（localhost）と合わないので、ブラウザがそもそも署名しない
    origins: (requestOrigin) => (requestOrigin && /^https?:\/\/localhost(:\d{1,5})?$/.test(requestOrigin) ? [requestOrigin] : ['http://localhost']),
  }
}

export class PasskeyService {
  readonly challenges: ChallengeStore
  private readonly ulid: () => string

  constructor(
    private readonly core: SynapstorCore,
    readonly rp: RelyingParty,
  ) {
    this.challenges = new ChallengeStore(() => core.clock.now().getTime())
    this.ulid = createUlidGenerator(core.clock)
  }

  activeCount(): number {
    return this.core.repos.webauthn.countActive()
  }

  list(actor?: Actor): PasskeySummary[] {
    return this.core.repos.webauthn.listActive(actor).map(summaryOf)
  }

  async registrationOptions(actor: Actor, binding: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = this.core.repos.webauthn.listActive(actor)
    // 同じ人の 2 本目以降も user.id を揃える。認証器の中で別のアカウントとして並ばないように
    const userHandle = existing[0]?.user_handle ?? randomBytes(32).toString('base64url')
    const name = actor.slice(actor.indexOf(':') + 1)
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: this.rp.id,
      userName: name,
      userDisplayName: name,
      userID: Buffer.from(userHandle, 'base64url'),
      attestationType: 'none',
      // 登録済みの認証器で同じものを 2 回登録させない
      excludeCredentials: existing.map((c) => ({ id: c.credential_id, transports: c.transports as AuthenticatorTransport[] })),
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      // ES256 と RS256（Windows Hello）。EdDSA は対応する認証器が少なく、検証の経路を増やすだけなので外す
      supportedAlgorithmIDs: [-7, -257],
      timeout: CHALLENGE_TTL_MS,
    })
    this.challenges.put('register', binding, { challenge: options.challenge, userHandle, actor })
    return options
  }

  async verifyRegistration(
    actor: Actor,
    binding: string,
    response: RegistrationResponseJSON,
    name: string,
    requestOrigin: string | undefined,
  ): Promise<WebAuthnCredentialRecord> {
    const entry = this.challenges.take('register', binding)
    if (!entry || !entry.userHandle) throw new PasskeyError('no_challenge', 'challenge is missing, used or expired')
    if (entry.actor !== actor) throw new PasskeyError('actor_mismatch', 'challenge was issued to another actor')
    let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>
    try {
      result = await verifyRegistrationResponse({
        response,
        expectedChallenge: entry.challenge,
        expectedOrigin: this.rp.origins(requestOrigin),
        expectedRPID: this.rp.id,
        requireUserVerification: true,
        supportedAlgorithmIDs: [-7, -257],
      })
    } catch (error) {
      throw new PasskeyError('invalid', (error as Error).message)
    }
    if (!result.verified) throw new PasskeyError('invalid', 'registration response was not verified')
    const info = result.registrationInfo
    if (this.core.repos.webauthn.findByCredentialId(info.credential.id)) {
      throw new PasskeyError('invalid', 'this credential is already registered')
    }
    const now = this.core.clock.now().toISOString()
    const record: WebAuthnCredentialRecord = {
      id: this.ulid(),
      actor,
      credential_id: info.credential.id,
      public_key: Buffer.from(info.credential.publicKey).toString('base64url'),
      counter: info.credential.counter,
      transports: (response.response.transports ?? []).filter((t) => typeof t === 'string').slice(0, 8),
      user_handle: entry.userHandle,
      name,
      backed_up: info.credentialBackedUp,
      status: 'active',
      created_at: now,
      last_used_at: null,
      revoked_at: null,
    }
    this.core.repos.webauthn.insert(record)
    return record
  }

  async authenticationOptions(binding: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const options = await generateAuthenticationOptions({
      rpID: this.rp.id,
      allowCredentials: [],
      userVerification: 'required',
      timeout: CHALLENGE_TTL_MS,
    })
    this.challenges.put('login', binding, { challenge: options.challenge })
    return options
  }

  /** 検証できたらそのパスキーを返す（カウンタと最後に使った日時は更新済み）。 */
  async verifyAuthentication(binding: string, response: AuthenticationResponseJSON, requestOrigin: string | undefined): Promise<WebAuthnCredentialRecord> {
    const entry = this.challenges.take('login', binding)
    if (!entry) throw new PasskeyError('no_challenge', 'challenge is missing, used or expired')
    const credential = typeof response?.id === 'string' ? this.core.repos.webauthn.findByCredentialId(response.id) : null
    if (!credential) throw new PasskeyError('unknown_credential', 'unknown credential')
    if (credential.status !== 'active') throw new PasskeyError('revoked', `credential ${credential.id} is revoked`)
    let result: Awaited<ReturnType<typeof verifyAuthenticationResponse>>
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: entry.challenge,
        expectedOrigin: this.rp.origins(requestOrigin),
        expectedRPID: this.rp.id,
        requireUserVerification: true,
        credential: {
          id: credential.credential_id,
          publicKey: Buffer.from(credential.public_key, 'base64url'),
          // ライブラリのカウンタ判定は使わず、署名を確かめた後で core の recordUse が比べて書く。
          // 比べてから書くまでの間に同じ応答をもう 1 つ通さないため（判定と更新を 1 文にする）
          counter: 0,
          transports: credential.transports as AuthenticatorTransport[],
        },
      })
    } catch (error) {
      throw new PasskeyError('invalid', (error as Error).message)
    }
    if (!result.verified) throw new PasskeyError('invalid', 'authentication response was not verified')
    const now = this.core.clock.now().toISOString()
    if (!this.core.repos.webauthn.recordUse(credential.id, result.authenticationInfo.newCounter, now)) {
      throw new PasskeyError('counter', `counter ${result.authenticationInfo.newCounter} did not increase (stored ${credential.counter}); the authenticator may be cloned`)
    }
    return { ...credential, counter: result.authenticationInfo.newCounter, last_used_at: now }
  }
}

export function summaryOf(record: WebAuthnCredentialRecord): PasskeySummary {
  return {
    id: record.id,
    name: record.name,
    created_at: record.created_at,
    last_used_at: record.last_used_at,
    backed_up: record.backed_up,
    transports: record.transports,
  }
}

/** 人が付ける名前。前後の空白を落とし、制御文字を拒む。使えなければ null。 */
export function normalizePasskeyName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  if (name.length === 0 || name.length > PASSKEY_NAME_MAX) return null
  // 制御文字は一覧の表示を崩すので受けない
  if (/[\u0000-\u001f\u007f]/.test(name)) return null
  return name
}

/** User-Agent から既定の名前を作る（「iPhone」「Mac」など）。人が後で変えられるので大まかでよい。 */
export function defaultPasskeyName(userAgent: string | undefined): string {
  const ua = userAgent ?? ''
  if (/iPhone/.test(ua)) return 'iPhone'
  if (/iPad/.test(ua)) return 'iPad'
  if (/Android/.test(ua)) return 'Android'
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac'
  if (/Windows/.test(ua)) return 'Windows'
  if (/Linux/.test(ua)) return 'Linux'
  return 'パスキー'
}
