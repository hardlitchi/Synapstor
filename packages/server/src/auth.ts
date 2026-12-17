import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createUlidGenerator, type ApiTokenRecord, type SynapstorCore, type WebSessionScope } from '@synapstor/core'
import { normalizeHostName, parseActor, roleOf, type Actor, type Principal } from '@synapstor/shared'

/**
 * =============================================================================
 * 認証の道具（接続トークン・Web セッション・1 回限りのログインチケット）
 * =============================================================================
 * 平文のトークン・セッション ID は DB に残さず、SHA-256 だけを保存する（decisions §8）。
 * DB のファイルが漏れても、そこからエージェントになりすませないようにするため。
 * 比較は safeEqual（timing-safe）で行う。DB で引くキー自体がハッシュなので応答時間からは
 * 平文を推測できないが、引いた後の照合も揃えておくと、別の保存先に差し替えたときに緩まない。
 */

/** トークンの接頭辞。ログや設定ファイルに紛れたとき、何の鍵か一目で分かるように。 */
export const TOKEN_PREFIX = 'syn_'
export const SESSION_COOKIE = 'synapstor_session'
/** ログインチケットの寿命。起動時に端末へ出した URL を、しばらく放置しても使えるだけの長さ。 */
export const LOGIN_TICKET_TTL_MS = 10 * 60 * 1000
/** Web セッションの寿命（使うたびに延びる）。スマホで毎週ログインし直さなくて済む長さ。 */
export const WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
/**
 * Web セッションの最長の寿命（ログインした時刻 created_at から数える。使っても延びない）。
 * Cookie はログインのときに 1 度だけ maxAge = TTL で出し、その後は出し直さないので、ふつうのブラウザは
 * もともとログインから 30 日で Cookie を捨てる。サーバー側で使うたびに延ばしても得をするのは、
 * 盗んだ Cookie を使い続ける人だけになる。そこで既定は TTL と同じ 30 日にし（持ち主には何も変わらない）、
 * 盗まれた Cookie もログインから 30 日で必ず終わるようにする。0 は上限なし（従来どおり、SYNAPSTOR_SESSION_MAX_AGE_DAYS=0）。
 */
export const WEB_SESSION_MAX_AGE_MS = WEB_SESSION_TTL_MS
/** last_seen の書き込みを間引く間隔。画面を開いているだけで毎リクエスト UPDATE しないため。 */
const SESSION_TOUCH_INTERVAL_MS = 60 * 1000

/** 推測されては困る値。256 ビット。 */
export function randomSecret(bytes = 32): string {
  return randomBytes(bytes).toString('base64url')
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 長さの違いや先頭の一致から中身を推測されない比較。 */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 認証の結果。via は Cookie か Bearer か（承認は Cookie = Web からだけ受けるため）。 */
export interface AuthContext {
  principal: Principal
  via: 'bearer' | 'cookie'
  token: Pick<ApiTokenRecord, 'id' | 'label' | 'host'> | null
  /** OAuth のアクセストークンで来たとき（/mcp だけ）。スコープでツールを絞る。 */
  oauth?: { grantId: string; clientId: string; clientName: string | null; scopes: string[] }
  /**
   * Cookie で来たときのセッション。scope が enroll なら、パスキーの登録しかさせない
   * （外からチケットで入った直後、0004_webauthn.sql）。
   */
  session?: { idSha256: string; scope: WebSessionScope; credentialId: string | null }
}

// --- 接続トークン -----------------------------------------------------------------

export interface IssuedToken {
  /** 平文。表示はこの 1 回だけ。 */
  token: string
  record: ApiTokenRecord
}

/**
 * 台帳で停止中のメンバーか（decisions §30）。台帳に無い actor（記録が無いメンバーやエージェント）は停止中として扱わない。
 * ログイン・パスキー・端末の接続・OAuth・作者の解決がどれもこの 1 つを通る。入口ごとに写すと、どれか 1 つだけ
 * 判定が緩んでも気づけないため（停止したはずの人が、ある入口からだけ入れてしまう）。
 */
export function isSuspended(user: { status: string } | null | undefined): boolean {
  return user?.status === 'suspended'
}

/**
 * 認証した actor から Principal（sponsor・isOwner を含む）を解決する（decisions §30）。
 * 人間ユーザー本人、またはエージェントのスポンサーが台帳で suspended になっていれば null を返して拒否する。
 */
export function resolvePrincipal(core: SynapstorCore, actor: Actor, issuedBy?: Actor | null): Principal | null {
  let base: Principal
  try {
    base = parseActor(actor)
  } catch {
    return null
  }
  if (base.role === 'human') {
    const user = core.repos.users.findByActor(actor)
    if (isSuspended(user)) return null
    return { actor, role: 'human', sponsor: actor, isOwner: user ? user.role === 'owner' : false }
  }
  const sponsor = issuedBy ?? null
  if (sponsor) {
    const owner = core.repos.users.findByActor(sponsor)
    if (isSuspended(owner)) return null
  }
  return { actor, role: 'agent', sponsor, isOwner: false }
}

/** 接続トークンを発行する（CLI の `synapstor init` / `token create` から呼ぶ）。 */
export function issueApiToken(
  core: SynapstorCore,
  input: { actor: string; label?: string | null; host?: string | null; issuedBy?: Actor | null },
): IssuedToken {
  const principal = parseActor(input.actor)
  const token = `${TOKEN_PREFIX}${randomSecret(32)}`
  const now = core.clock.now().toISOString()
  const issuedBy = input.issuedBy !== undefined ? input.issuedBy : (principal.role === 'human' ? principal.actor : null)
  const record: ApiTokenRecord = {
    id: createUlidGenerator(core.clock)(),
    token_sha256: sha256(token),
    actor: principal.actor,
    role: principal.role,
    label: input.label ?? null,
    host: normalizeHostName(input.host),
    issued_by: issuedBy,
    created_at: now,
    last_used_at: null,
    revoked_at: null,
  }
  core.repos.tokens.insert(record)
  return { token, record }
}

/**
 * Bearer の資格情報を見せているか（中身が正しいかは問わない）。認証の失敗として数えるかどうかの判断に使う。
 * Basic などほかの方式は数えない: 前段のリバースプロキシが自分の Basic 認証のヘッダをそのまま流してくることがあり、
 * それを「無効なトークン」と数えると、ログアウトしただけの人が 429 で締め出されるため。
 */
export function presentsBearer(header: string | undefined): boolean {
  return header !== undefined && /^Bearer\s+\S/i.test(header)
}

/**
 * `Authorization: Bearer <token>` を Principal に。無効なら null。
 * touch: false は「まだ有効か」を見るだけ（開いたままの SSE の確かめ直しで、使った時刻を進めないため）。
 */
export function authenticateBearer(core: SynapstorCore, header: string | undefined, options: { touch?: boolean } = {}): AuthContext | null {
  if (!header) return null
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header)
  if (!match) return null
  const presented = match[1]!
  if (!presented.startsWith(TOKEN_PREFIX) || presented.length > 200) return null
  const hash = sha256(presented)
  const record = core.repos.tokens.findActiveBySha256(hash)
  if (!record || !safeEqual(record.token_sha256, hash)) return null
  // role は actor から導く。列の値と食い違っていたら、どちらを信じるべきか分からないので拒む
  if (roleOf(record.actor) !== record.role) return null
  const principal = resolvePrincipal(core, record.actor, record.issued_by ?? null)
  if (!principal) return null
  const now = core.clock.now()
  if (options.touch !== false && (!record.last_used_at || now.getTime() - Date.parse(record.last_used_at) > SESSION_TOUCH_INTERVAL_MS)) {
    core.repos.tokens.touch(record.id, now.toISOString())
  }
  return { principal, via: 'bearer', token: { id: record.id, label: record.label, host: record.host } }
}

// --- Web セッション -----------------------------------------------------------------

/** Web セッションの寿命の決めかた。maxAgeMs が 0 なら最長の寿命は無い。 */
export interface WebSessionLifetime {
  ttlMs: number
  maxAgeMs: number
}

const DEFAULT_LIFETIME: WebSessionLifetime = { ttlMs: WEB_SESSION_TTL_MS, maxAgeMs: WEB_SESSION_MAX_AGE_MS }

/** 次の期限。使うたびに延ばすが、最長の寿命（ログインから数える）は越えさせない。 */
function nextExpiry(now: number, createdAt: number, lifetime: WebSessionLifetime): number {
  const sliding = now + lifetime.ttlMs
  return lifetime.maxAgeMs > 0 ? Math.min(sliding, createdAt + lifetime.maxAgeMs) : sliding
}

export interface WebSessionOptions {
  /** 既定は full。外からチケットで入ったときだけ enroll（パスキーの登録しかできない）。 */
  scope?: WebSessionScope
  /** パスキーで入ったときのパスキー（webauthn_credentials.id）。取り消したら一緒に終わらせるため。 */
  credentialId?: string | null
}

/** Cookie を発行する。返すのは Cookie に入れる平文の ID で、DB にはハッシュだけを書く。 */
export function createWebSession(
  core: SynapstorCore,
  actor: Actor,
  lifetime: WebSessionLifetime = DEFAULT_LIFETIME,
  options: WebSessionOptions = {},
): { id: string; expiresAt: Date } {
  const id = randomSecret(32)
  const now = core.clock.now()
  const expiresAt = new Date(nextExpiry(now.getTime(), now.getTime(), lifetime))
  core.repos.tokens.insertWebSession({
    id_sha256: sha256(id),
    actor,
    created_at: now.toISOString(),
    last_seen_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
    scope: options.scope ?? 'full',
    credential_id: options.credentialId ?? null,
  })
  return { id, expiresAt }
}

export function authenticateCookie(
  core: SynapstorCore,
  sessionId: string | undefined,
  lifetime: WebSessionLifetime = DEFAULT_LIFETIME,
): AuthContext | null {
  if (!sessionId || sessionId.length > 200) return null
  const hash = sha256(sessionId)
  const now = core.clock.now()
  const session = core.repos.tokens.findWebSession(hash, now.toISOString())
  if (!session || !safeEqual(session.id_sha256, hash)) return null
  const createdAt = Date.parse(session.created_at)
  // expires_at の照合だけに頼らない。上限を入れる前に延びた行や、上限を縮めて起動し直したときの行も、ここで終わらせる。
  // 行も消す（期限まで残すと、上限を外して起動し直したときに生き返るため）
  if (lifetime.maxAgeMs > 0 && now.getTime() - createdAt >= lifetime.maxAgeMs) {
    core.repos.tokens.deleteWebSession(hash)
    return null
  }
  const principal = resolvePrincipal(core, session.actor)
  if (!principal || principal.role !== 'human') return null
  if (now.getTime() - Date.parse(session.last_seen_at) > SESSION_TOUCH_INTERVAL_MS) {
    core.repos.tokens.touchWebSession(hash, now.toISOString(), new Date(nextExpiry(now.getTime(), createdAt, lifetime)).toISOString())
  }
  return { principal, via: 'cookie', token: null, session: { idSha256: hash, scope: session.scope, credentialId: session.credential_id } }
}

/**
 * そのセッションがまだ有効か（ログアウト・ほかの端末のログアウト・期限・最長の寿命）。期限は延ばさない。
 * 開いたままの SSE を心拍ごとに確かめ直すためのもの。ここで延ばすと、画面を開いているだけで
 * 上限なし（maxAgeMs = 0）のセッションが永遠に生き続けるため。
 */
export function webSessionActive(core: SynapstorCore, idSha256: string, lifetime: WebSessionLifetime = DEFAULT_LIFETIME): boolean {
  const now = core.clock.now()
  const session = core.repos.tokens.findWebSession(idSha256, now.toISOString())
  if (!session) return false
  return lifetime.maxAgeMs <= 0 || now.getTime() - Date.parse(session.created_at) < lifetime.maxAgeMs
}

/** ログアウト。Cookie の平文は DB に無いので、ハッシュにしてから行を消す。消せたら true。 */
export function endWebSession(core: SynapstorCore, sessionId: string): boolean {
  if (sessionId.length > 200) return false
  return core.repos.tokens.deleteWebSession(sha256(sessionId))
}

// --- ログインチケット -----------------------------------------------------------------

/**
 * 1 回限りのログインチケット。メモリにだけ持つ。
 * DB に置かないのは、serve を再起動したら古い URL を確実に無効にしたいのと、
 * 寿命 10 分の値をわざわざ永続化する理由がないため。ここでもハッシュで持ち、
 * プロセスのダンプに平文が残らないようにする。
 */
export class LoginTicketStore {
  private readonly tickets = new Map<string, { actor: Actor; expiresAt: number; recover: boolean }>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = LOGIN_TICKET_TTL_MS,
  ) {}

  /**
   * recover: パスキーがすでにあっても、外からの新しいパスキーの登録を許すチケット。
   * 起動ログに出る URL や、ふだんの login-url が漏れただけでパスキーを足されないよう、既定は false。
   */
  issue(actor: Actor, options: { recover?: boolean } = {}): { ticket: string; expiresAt: Date } {
    this.sweep()
    const ticket = randomSecret(32)
    const expiresAt = this.now() + this.ttlMs
    this.tickets.set(sha256(ticket), { actor, expiresAt, recover: options.recover === true })
    return { ticket, expiresAt: new Date(expiresAt) }
  }

  /** 使えたら actor を返し、その場で消す（同じ URL を 2 回使えない）。 */
  consume(ticket: string | undefined): Actor | null {
    return this.consumeTicket(ticket)?.actor ?? null
  }

  /** consume と同じだが、recover の印も返す。 */
  consumeTicket(ticket: string | undefined): { actor: Actor; recover: boolean } | null {
    this.sweep()
    if (!ticket || ticket.length > 200) return null
    const hash = sha256(ticket)
    for (const [key, entry] of this.tickets) {
      if (safeEqual(key, hash)) {
        this.tickets.delete(key)
        return entry.expiresAt > this.now() ? { actor: entry.actor, recover: entry.recover } : null
      }
    }
    return null
  }

  /** 停止したメンバー向けの未使用チケットを即座に無効化する。 */
  revokeActor(actor: Actor): number {
    let removed = 0
    for (const [key, entry] of this.tickets) {
      if (entry.actor === actor) {
        this.tickets.delete(key)
        removed += 1
      }
    }
    return removed
  }

  private sweep(): void {
    const now = this.now()
    for (const [key, entry] of this.tickets) if (entry.expiresAt <= now) this.tickets.delete(key)
  }
}

// --- 端末をつなぐコード（synapstor connect） ---------------------------------------------

export const CONNECT_CODE_TTL_MS = 10 * 60 * 1000
/** 出したまま使われていないコードの上限。画面のボタンを連打されても、メモリに溜めないため。 */
const CONNECT_CODE_MAX_PENDING = 20
/** 紛らわしい 0/O・1/I/L を除いた 31 文字。スマホの画面から PC の端末へ手で打ち写すことがあるため。 */
const CONNECT_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CONNECT_CODE_LENGTH = 12

/**
 * 端末に接続トークンを渡すための 1 回限りのコード。
 *
 * トークンそのものを画面に出して打ち写させないのは、画面の写真・シェルの履歴・チャットに貼った跡など、
 * 長く残る場所に長く効く秘密を置かないため。コードは 10 分で切れ、1 回使えば消え、
 * 交換で出るトークンは端末の設定ファイルにだけ書かれる。
 * 12 文字（約 59 ビット）と、/oauth/connect の失敗の回数制限（IP ごと）で、当て推量は現実的でない。
 * LoginTicketStore と同じくメモリにだけ持ち、serve を再起動すると出したコードは全て無効になる。
 */
export class ConnectCodeStore {
  private readonly codes = new Map<string, { issuedBy: Actor; host: string | null; expiresAt: number }>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = CONNECT_CODE_TTL_MS,
  ) {}

  /** 出しすぎなら null。 */
  issue(issuedBy: Actor, host: string | null): { code: string; expiresAt: Date } | null {
    this.sweep()
    if (this.codes.size >= CONNECT_CODE_MAX_PENDING) return null
    const bytes = randomBytes(CONNECT_CODE_LENGTH)
    let raw = ''
    // 256 は 31 で割り切れないので、偏りが出ないよう 248（31 の倍数）以上の値は捨てて引き直す
    for (let i = 0; raw.length < CONNECT_CODE_LENGTH; i++) {
      const byte = i < bytes.length ? bytes[i]! : randomBytes(1)[0]!
      if (byte < 248) raw += CONNECT_CODE_ALPHABET[byte % CONNECT_CODE_ALPHABET.length]
    }
    const expiresAt = this.now() + this.ttlMs
    this.codes.set(sha256(raw), { issuedBy, host, expiresAt })
    return { code: formatConnectCode(raw), expiresAt: new Date(expiresAt) }
  }

  /** 消さずに中身を見る（本文の検査に通ってから consume するため）。 */
  peek(code: string): { issuedBy: Actor; host: string | null } | null {
    this.sweep()
    const raw = normalizeConnectCode(code)
    if (raw === null) return null
    const hash = sha256(raw)
    for (const [key, entry] of this.codes) if (safeEqual(key, hash)) return { issuedBy: entry.issuedBy, host: entry.host }
    return null
  }

  /** 使えたら発行した人と端末名を返し、その場で消す。 */
  consume(code: string): { issuedBy: Actor; host: string | null } | null {
    this.sweep()
    const raw = normalizeConnectCode(code)
    if (raw === null) return null
    const hash = sha256(raw)
    for (const [key, entry] of this.codes) {
      if (safeEqual(key, hash)) {
        this.codes.delete(key)
        return entry.expiresAt > this.now() ? { issuedBy: entry.issuedBy, host: entry.host } : null
      }
    }
    return null
  }

  /** 停止したメンバーが出した未使用コードを即座に無効化する。 */
  revokeActor(actor: Actor): number {
    let removed = 0
    for (const [key, entry] of this.codes) {
      if (entry.issuedBy === actor) {
        this.codes.delete(key)
        removed += 1
      }
    }
    return removed
  }

  private sweep(): void {
    const now = this.now()
    for (const [key, entry] of this.codes) if (entry.expiresAt <= now) this.codes.delete(key)
  }
}

/** 4 文字ずつ - で区切る（読み上げ・打ち写しやすさのため。照合では区切りを無視する）。 */
function formatConnectCode(raw: string): string {
  return raw.match(/.{1,4}/g)!.join('-')
}

/** 区切り・空白・小文字を許して受ける。文字の種類が合わなければ null（照合の前に弾く）。 */
export function normalizeConnectCode(code: string): string | null {
  const raw = code.toUpperCase().replace(/[\s-]+/g, '')
  if (raw.length !== CONNECT_CODE_LENGTH) return null
  for (const ch of raw) if (!CONNECT_CODE_ALPHABET.includes(ch)) return null
  return raw
}

// --- ベンダー -----------------------------------------------------------------

const KNOWN_VENDORS: Array<[RegExp, string]> = [
  [/gemini|google/, 'gemini'],
  [/claude|anthropic/, 'claude'],
  [/antigravity/, 'antigravity'],
  [/codex|openai|gpt|chatgpt/, 'openai'],
  [/cursor/, 'cursor'],
  [/copilot/, 'copilot'],
]

/**
 * トークンの actor / label から、ダッシュボードに出すベンダー名を推す（agent:gemini-cli → gemini）。
 * MCP の clientInfo は自己申告なので使わない（decisions §8）。分からなければ actor 名の先頭の語。
 */
export function vendorFromToken(actor: Actor, label: string | null): string | null {
  if (actor.startsWith('human:')) return null
  const name = actor.slice(actor.indexOf(':') + 1)
  for (const source of [name, label ?? '']) {
    const lower = source.toLowerCase()
    for (const [pattern, vendor] of KNOWN_VENDORS) if (pattern.test(lower)) return vendor
  }
  return name.split(/[-._]/)[0] || null
}
