// createApp の中で作る状態（core・設定から決めた値・limiter・tickets・feed など）と、経路をまたいで使う認証の部品を
// AppContext に 1 つにまとめる。routes/*.ts の mountX(app, ctx) はここから受け取り、自分では状態を作らない。
// 状態はアプリ 1 つにつき 1 つ（limiter・失敗の記録を経路ごとに写すと、数えかたが分かれて総当たり対策が緩むため）。
import type { SynapstorCore } from '@synapstor/core'
import { SynapstorError, type Actor, type LoginHandoffKind, type Principal } from '@synapstor/shared'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'

import type { AppConfig, AppOptions, LoginUrlOptions } from './app.js'
import {
  authenticateBearer,
  authenticateCookie,
  ConnectCodeStore,
  createWebSession,
  presentsBearer,
  LOGIN_TICKET_TTL_MS,
  LoginTicketStore,
  SESSION_COOKIE,
  WEB_SESSION_MAX_AGE_MS,
  WEB_SESSION_TTL_MS,
  type AuthContext,
  type WebSessionLifetime,
  type WebSessionOptions,
} from './auth.js'
import { DEFAULT_HOST, type ExposeMode } from './config.js'
import { unauthenticated } from './errors.js'
import { ChangeFeed } from './events.js'
import { buildHostAllowlist } from './guard.js'
import { MirrorScheduler } from './mirror.js'
import { normalizeIp, peerInfo, type PeerInfo } from './net.js'
import { OAuthService, type AuditFn } from './oauth/service.js'
import { PasskeyService, relyingPartyFor } from './passkey.js'
import { IpRateLimiter } from './rate-limit.js'
import { isLoopbackUrl } from './routes/common.js'
import { SimilarityScheduler } from './similarity.js'
import { createStaticSite, defaultWebDistDir, type StaticSite } from './static.js'
import { UploadTicketStore } from './upload-tickets.js'

export type AppEnv = { Variables: { auth: AuthContext } }

/** 本文の上限。ノード本文の上限（LIMITS）より十分大きく、誤送信で巨大な JSON を読まない程度。 */
export const BODY_LIMIT_BYTES = 4 * 1024 * 1024

/** ログイン前の Cookie（パスキーのログインのチャレンジを、このブラウザに縛る）。寿命はチャレンジと同じ 5 分。 */
const PREAUTH_COOKIE = 'synapstor_webauthn'

/**
 * 外からチケットで入った直後（enroll のセッション）に使ってよい /api。これ以外は 403。
 * /api/auth/tickets は、パスキーが 0 件の初期設定で PC からスマホへ渡すため（中の判定で、それ以外は断る）。
 */
export const ENROLL_API_PATHS = new Set(['/api/auth/me', '/api/auth/passkeys/register/options', '/api/auth/passkeys/register/verify', '/api/auth/tickets'])
/** enroll のセッションがスマホへ渡す URL を出せる回数。セッションごとに 10 分で 5 回（下の handoffLimiter）。 */
const HANDOFF_LIMIT = 5
const HANDOFF_WINDOW_MS = 10 * 60 * 1000

/** 認証の失敗で止めたことを auth_events に残す間隔（IP ごと）。 */
const RATE_LIMIT_AUDIT_INTERVAL_MS = 60 * 1000

export function rateLimitedAuth(): SynapstorError {
  return new SynapstorError(
    'RATE_LIMITED',
    '認証の失敗が多すぎます',
    'Too many failed authentication attempts from this address. Wait a few minutes and retry with a valid token.',
    { retry_after_s: 600 },
  )
}

export interface AppContext {
  options: AppOptions
  core: SynapstorCore
  config: AppConfig
  humanActor: Actor
  publicUrl: string | undefined
  allowlist: Set<string>
  secureCookies: boolean
  internetFacing: boolean
  sessionCookie: string
  peer: (c: Context) => PeerInfo
  oauth: OAuthService | null
  expose: ExposeMode
  passkeys: PasskeyService
  preauthCookie: string
  clockNow: () => number
  loginLimiter: IpRateLimiter
  failureLimiter: IpRateLimiter
  rateLimitAudited: Map<string, number>
  connectCodes: ConnectCodeStore
  uploadTickets: UploadTicketStore
  passkeyLimiter: IpRateLimiter
  handoffLimiter: IpRateLimiter
  tickets: LoginTicketStore
  sessionLifetime: WebSessionLifetime
  feed: ChangeFeed
  similarity: SimilarityScheduler
  heartbeatMs: number
  mirror: MirrorScheduler | null
  site: StaticSite | null
  recordAudit: (c: Context | null, event: Parameters<AuditFn>[0]) => void
  audit: (c: Context) => AuditFn
  requireHumanSession: (c: Context) => Principal | null
  issueLoginUrl: (baseUrl: string, options?: LoginUrlOptions, c?: Context | null) => { url: string; expiresAt: Date }
  handoffKindFor: (baseUrl: string) => LoginHandoffKind
  startSession: (c: Context<AppEnv>, actor: Actor, options?: WebSessionOptions) => void
  passkeyRateLimit: (c: Context) => void
  authenticateRequest: (c: Context) => AuthContext
  tooManyFailures: (c: Context, info: PeerInfo) => boolean
  countAuthFailure: (c: Context) => void
  credentialRejected: (c: Context, info: PeerInfo) => SynapstorError
  rejectRemoteHumanToken: (c: Context, auth: AuthContext, info: PeerInfo) => void
  afterWrite: () => void
}

export function createAppContext(options: AppOptions): AppContext {
  const { core, config } = options
  const humanActor = `human:${config.humanName}` as Actor
  // 初期オーナーを users 台帳へ確実に登録する（既存環境・テストの後方互換）
  core.ensureOwner(config.humanName)
  const publicUrl = config.publicUrl
  const allowlist = buildHostAllowlist(config.host ?? DEFAULT_HOST, [...(config.allowedHosts ?? []), ...(publicUrl ? [new URL(publicUrl).host] : [])])
  // 外向きが https なら Cookie は Secure かつ __Host- 付き（別のサブドメインや http から上書きされない）。
  // プロキシの内側では要求の URL がいつも http なので、要求からではなく設定から決める
  const secureCookies = publicUrl?.startsWith('https:') ?? false
  /**
   * 関所を掛けるか。https の publicUrl と、手元で試すループバックの publicUrl（従来どおり）。http の LAN の publicUrl は閉じたネットワーク
   * （SYNAPSTOR_ALLOW_INSECURE_HTTP）用で、そこではパスキーが使えない（ブラウザが安全な文脈でしか WebAuthn を
   * 許さない）。関所と enroll を http でも効かせると、チケットで入っても何もできなくなるため、外に出すときだけにする。
   */
  const internetFacing = secureCookies || (publicUrl !== undefined && isLoopbackUrl(publicUrl))
  const sessionCookie = secureCookies ? `__Host-${SESSION_COOKIE}` : SESSION_COOKIE
  const trustProxy = new Set((config.trustProxy ?? []).map(normalizeIp))
  const peer = (c: Context): PeerInfo => peerInfo(c, { trustProxy, publicUrl })
  // OAuth は https（または手元で試すループバック）の publicUrl だけ。MCP の認可は平文の http を認めず、claude.ai も https 必須
  const oauthUsable = internetFacing && publicUrl !== undefined
  const oauth = config.oauth?.enabled && oauthUsable && publicUrl ? new OAuthService(core, publicUrl, config.oauth) : null
  const expose: ExposeMode = config.expose ?? 'all'
  // RP ID と origin は publicUrl だけから決める（Host や X-Forwarded-Host からは作らない）
  // http の publicUrl（閉じたネットワーク）ではブラウザがパスキーを使わせないので、localhost だけで使える既定にする
  const passkeys = new PasskeyService(core, relyingPartyFor(internetFacing ? publicUrl : undefined))
  const preauthCookie = secureCookies ? `__Host-${PREAUTH_COOKIE}` : PREAUTH_COOKIE
  const clockNow = () => core.clock.now().getTime()
  /** ログインの総当たり。IP あたり 1 分に 10 回。 */
  const loginLimiter = new IpRateLimiter(10, 60 * 1000, clockNow)
  /**
   * 認証の失敗の繰り返し（トークン・Cookie・コード・チケットの総当たり）。IP あたり 10 分に 30 回まで、
   * それを超えたら、また無効な資格情報を見せてきた要求だけを 429 にする。アカウントは締め出さない。
   * 正しい資格情報を持つ要求はこれで止めない: 同じ IP（家庭の NAT・会社のプロキシ・同じ端末の古い設定）から
   * 失敗が続いただけで、正しいトークンを持つ持ち主まで締め出されてしまうため。
   * 資格情報を何も見せない要求（ログイン前の画面の /api/auth/me など）も数えない。当て推量ではないので、
   * 数えると画面を開いているだけで上限に届いてしまう。
   */
  const failureLimiter = new IpRateLimiter(30, 10 * 60 * 1000, clockNow)
  /** 止めたことを auth_events に残した時刻（IP ごと）。総当たりの 1 回ごとに行を足すと、記録そのものが溢れるため。 */
  const rateLimitAudited = new Map<string, number>()
  const connectCodes = new ConnectCodeStore(clockNow)
  const uploadTickets = new UploadTicketStore(clockNow)
  /** パスキーの入口（チャレンジの発行と検証）。IP あたり 1 分に 20 回。チャレンジをメモリに溜めさせないためにも絞る。 */
  const passkeyLimiter = new IpRateLimiter(20, 60 * 1000, clockNow)
  /**
   * enroll のセッションがスマホへ渡す URL を出す回数（セッション ID のハッシュごと）。enroll から出したチケットは
   * また enroll にしかならないが、漏れた URL 1 つから使い捨ての入口を際限なく増やせないように絞る。
   */
  const handoffLimiter = new IpRateLimiter(HANDOFF_LIMIT, HANDOFF_WINDOW_MS, clockNow)
  const tickets = new LoginTicketStore(() => core.clock.now().getTime(), config.loginTicketTtlMs ?? LOGIN_TICKET_TTL_MS)
  const sessionTtlMs = config.sessionTtlMs ?? WEB_SESSION_TTL_MS
  const sessionLifetime: WebSessionLifetime = { ttlMs: sessionTtlMs, maxAgeMs: config.sessionMaxAgeMs ?? WEB_SESSION_MAX_AGE_MS }
  const feed = new ChangeFeed(core, config.eventsPollMs ?? 1000)
  const similarity = new SimilarityScheduler(core, {
    onError: (error) => config.auditLog?.(`warn: 内容の近さの計算に失敗しました: ${error instanceof Error ? error.message : String(error)}`),
    // 1 秒を超えたときだけ残す（その間 MCP・Web が止まっている。増えてきたら worker への移行を検討する目安）
    onWarm: (ms) => {
      if (ms >= 1000) config.auditLog?.(`warn: 内容の近さの全組計算に ${Math.round(ms)} ms 掛かりました（その間は応答が止まります）`)
    },
  })
  const heartbeatMs = config.heartbeatMs ?? 15_000
  const mirror = config.mirror?.enabled
    ? new MirrorScheduler(core, { dir: config.mirror.dir, includeDrafts: config.mirror.includeDrafts }, config.mirrorDebounceMs ?? 500)
    : null
  const site = createStaticSite(config.webDistDir === undefined ? defaultWebDistDir() : config.webDistDir)

  /** 認証の出来事を auth_events に残し、ログにも 1 行出す。秘密（トークン・コード・チケット）は渡さないこと。 */
  const recordAudit = (c: Context | null, event: Parameters<AuditFn>[0]) => {
    const info = c ? peer(c) : null
    const row = {
      at: core.clock.now().toISOString(),
      kind: event.kind,
      outcome: event.outcome,
      actor: event.actor ?? null,
      client_id: event.client_id ?? null,
      ip: info?.clientIp ?? null,
      user_agent: c?.req.header('user-agent')?.slice(0, 200) ?? null,
      detail: event.detail?.slice(0, 500) ?? null,
    }
    try {
      core.repos.oauth.appendEvent(row)
    } catch (error) {
      console.error('[synapstor] auth_events に書けませんでした:', error)
    }
    config.auditLog?.(JSON.stringify({ audit: row.kind, ...row }))
  }
  const audit = (c: Context): AuditFn => (event) => recordAudit(c, event)

  /**
   * 人の Web セッション（Cookie）。同意画面と「人だけ」の操作はここを通す。
   * ログインの方法（パスキーなど）を足すときも、ここを差し替えれば済むように 1 つの関数にしている。
   */
  const requireHumanSession = (c: Context): Principal | null => {
    const auth = authenticateCookie(core, getCookie(c, sessionCookie), sessionLifetime)
    // 外からチケットで入っただけ（enroll）のセッションでは同意させない。チケットの URL が漏れても、
    // それだけで接続を許可できないようにするため。パスキーを登録すれば full に上がる
    return auth && auth.principal.role === 'human' && auth.session?.scope !== 'enroll' ? auth.principal : null
  }

  const issueLoginUrl = (baseUrl: string, options: LoginUrlOptions = {}, c: Context | null = null) => {
    const targetActor = options.actor ?? humanActor
    // handoff は recover と両立させない（enroll から recover を出せると、パスキーがあっても足せる入口になる）
    const recover = options.recover === true && options.handoff !== true
    const { ticket, expiresAt } = tickets.issue(targetActor, { recover })
    const detail = options.handoff ? 'handoff' : recover ? 'recover' : null
    recordAudit(c, { kind: 'login.ticket', outcome: 'ok', actor: targetActor, ...(detail ? { detail } : {}) })
    const url = new URL('/login', publicUrl ?? baseUrl)
    url.searchParams.set('ticket', ticket)
    return { url: url.toString(), expiresAt }
  }

  /**
   * 渡した URL の先でパスキーを使えるか。ブラウザが WebAuthn を許すのは安全な文脈（https とループバック）だけなので、
   * 閉じたネットワークの http では「ログインの受け渡し」だけになる。画面がパスキーを約束しないよう、URL と同じ決め方で返す。
   */
  const handoffKindFor = (baseUrl: string): LoginHandoffKind => {
    const target = new URL(publicUrl ?? baseUrl)
    return target.protocol === 'https:' || isLoopbackUrl(target.toString()) ? 'passkey' : 'login'
  }

  // ログイン（チケット・パスキー）の成功で Cookie のセッションを始める
  const startSession = (c: Context<AppEnv>, actor: Actor, options: WebSessionOptions = {}) => {
    const session = createWebSession(core, actor, sessionLifetime, options)
    setCookie(c, sessionCookie, session.id, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      // 外向きが https なら必ず Secure。publicUrl の無い Tailscale 越しの http でも使えるよう、そのときは要求の URL で決める
      secure: secureCookies || new URL(c.req.url).protocol === 'https:',
      // 最長の寿命が TTL より短いときは、Cookie もそれに合わせる（サーバーで終わった Cookie を持ち続けないように）
      maxAge: Math.max(0, Math.floor((session.expiresAt.getTime() - core.clock.now().getTime()) / 1000)),
    })
  }

  /** パスキーの入口の総当たり・チャレンジの溜め込み対策。止めたら投げる。 */
  const passkeyRateLimit = (c: Context) => {
    const result = passkeyLimiter.take(peer(c).clientIp)
    if (result.ok) return
    recordAudit(c, { kind: 'ratelimit', outcome: 'warn', detail: new URL(c.req.url).pathname })
    throw new SynapstorError('RATE_LIMITED', 'パスキーの操作が多すぎます', 'Wait a minute and retry.', { retry_after_s: result.retryAfterS })
  }

  /** /api と /files（添付の中身）の認証。Bearer（人のトークンはこの端末からだけ）か Cookie。enroll のセッションは決まった入口だけ。 */
  const authenticateRequest = (c: Context): AuthContext => {
    const info = peer(c)
    // 先に認証を試す。失敗の回数で止めるのは、無効な資格情報を見せてきたときだけ（failureLimiter の説明）
    const header = c.req.header('authorization')
    const bearer = authenticateBearer(core, header)
    if (bearer) rejectRemoteHumanToken(c, bearer, info)
    const cookie = getCookie(c, sessionCookie)
    const auth = bearer ?? authenticateCookie(core, cookie, sessionLifetime)
    if (!auth) {
      // Bearer でない Authorization（前段のプロキシの Basic など）は資格情報として数えない（presentsBearer）
      if (!presentsBearer(header) && cookie === undefined) throw unauthenticated()
      // 期限切れ・ログアウト済みの Cookie は消させる。残っていると画面が開くたびに同じ失敗を数え続け、
      // そのうち 429 になってログインの画面へ移れなくなるため（消えれば次からは「資格情報なし」の 401 になる）
      if (cookie !== undefined) deleteCookie(c, sessionCookie, { path: '/', secure: secureCookies })
      throw credentialRejected(c, info)
    }
    if (auth.session?.scope === 'enroll' && !ENROLL_API_PATHS.has(new URL(c.req.url).pathname)) {
      throw new SynapstorError('FORBIDDEN', 'パスキーを登録するまで、ほかの操作はできません', 'Register a passkey first (the web UI shows the 「パスキーを登録」 screen).')
    }
    return auth
  }

  /**
   * 認証の失敗を繰り返している接続元か。ループバック（同じ端末の CLI）は数えない。
   * 記録は IP ごとに 1 分に 1 行まで（rateLimitAudited）。止めた要求の数は残らないが、
   * 「この IP を止めている」ことが分かれば足りる。
   */
  function tooManyFailures(c: Context, info: PeerInfo): boolean {
    if (info.local || failureLimiter.peek(info.clientIp).ok) return false
    const now = clockNow()
    const last = rateLimitAudited.get(info.clientIp)
    if (last === undefined || now - last >= RATE_LIMIT_AUDIT_INTERVAL_MS) {
      if (rateLimitAudited.size > 10_000) {
        for (const [ip, at] of rateLimitAudited) if (now - at >= RATE_LIMIT_AUDIT_INTERVAL_MS) rateLimitAudited.delete(ip)
      }
      rateLimitAudited.set(info.clientIp, now)
      recordAudit(c, { kind: 'ratelimit', outcome: 'warn', detail: `too many auth failures on ${new URL(c.req.url).pathname}` })
    }
    return true
  }

  /** 認証の失敗を 1 回数える（ループバックは数えない）。数えるのは、無効な資格情報・コード・チケットを見せた場所だけ。 */
  function countAuthFailure(c: Context): void {
    const info = peer(c)
    if (!info.local) failureLimiter.take(info.clientIp)
  }

  /** 資格情報を見せたが通らなかった。上限を超えた接続元なら 429、そうでなければ 1 回数えて 401。 */
  function credentialRejected(c: Context, info: PeerInfo): SynapstorError {
    if (tooManyFailures(c, info)) return rateLimitedAuth()
    countAuthFailure(c)
    return unauthenticated()
  }

  /**
   * 人の静的トークンは、この端末から直接来たときだけ受ける。人のトークンは承認以外の全てができるので、
   * 外へ出した経路で漏れたときの被害が大きい。外からの人の操作は Web（Cookie）で行う。
   */
  function rejectRemoteHumanToken(c: Context, auth: AuthContext, info: PeerInfo): void {
    if (auth.principal.role !== 'human' || info.local) return
    recordAudit(c, { kind: 'auth.human_token_remote', outcome: 'warn', actor: auth.principal.actor, detail: new URL(c.req.url).pathname })
    throw new SynapstorError(
      'FORBIDDEN',
      '人のトークンは Synapstor を動かしている端末からだけ使えます',
      'Use the human token only on the host running `synapstor serve` (loopback). From other devices, log in to the web UI or use an agent token.',
    )
  }

  // リンクカードの列の読み始めの位置を決める（起動前の書き込みは取りに行かない。取り直しは人が押す）
  core.linkCards.collect()
  const afterWrite = () => {
    feed.poke()
    mirror?.schedule()
    similarity.schedule()
    // 応答を返してから change_log の続きを読む（外への取得はさらに非同期の列で行う）
    setImmediate(() => {
      try {
        core.linkCards.collect()
      } catch (error) {
        config.auditLog?.(`warn: リンクカードの取得の準備に失敗しました: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  return {
    options,
    core,
    config,
    humanActor,
    publicUrl,
    allowlist,
    secureCookies,
    internetFacing,
    sessionCookie,
    peer,
    oauth,
    expose,
    passkeys,
    preauthCookie,
    clockNow,
    loginLimiter,
    failureLimiter,
    rateLimitAudited,
    connectCodes,
    uploadTickets,
    passkeyLimiter,
    handoffLimiter,
    tickets,
    sessionLifetime,
    feed,
    similarity,
    heartbeatMs,
    mirror,
    site,
    recordAudit,
    audit,
    requireHumanSession,
    issueLoginUrl,
    handoffKindFor,
    startSession,
    passkeyRateLimit,
    authenticateRequest,
    tooManyFailures,
    countAuthFailure,
    credentialRejected,
    rejectRemoteHumanToken,
    afterWrite,
  }
}
