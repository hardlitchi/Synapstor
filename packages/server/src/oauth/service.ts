import { createHash } from 'node:crypto'
import { createUlidGenerator, type OAuthClientRecord, type OAuthGrantRecord, type SynapstorCore } from '@synapstor/core'
import { ACTOR_PATTERN, parseActor, type Actor, type Principal } from '@synapstor/shared'
import { isSuspended, randomSecret, safeEqual, sha256 } from '../auth.js'
import type { ResolvedOAuthConfig } from '../config.js'

/**
 * =============================================================================
 * OAuth 2.1 の認可サーバー（MCP Authorization 2025-11-25 の範囲）
 * =============================================================================
 * Synapstor の持ち主は 1 人（humanName）なので、ユーザーの選択もアカウントも無い。同意画面で
 * 「どのエージェント名（agent:<name>）で書かせるか」と「読み取りだけにするか」を人が決め、
 * トークンはそのエージェントの principal に解決する（作者はトークンから、decisions §8）。
 *
 * 守っていること:
 *   - 公開クライアントだけ（シークレットを持たない）。身元は redirect_uri（許可したホストだけ）と PKCE S256 で担保する
 *   - 認可コードは 1 回限り・5 分・ハッシュで保存し、client_id・redirect_uri・resource・code_challenge に縛る。
 *     2 回目が来たら、1 回目で出したトークンの系列（grant）ごと止める（RFC 6749 §4.1.2）
 *   - リフレッシュトークンは使うたびに入れ替える。30 秒以内の再送（応答を受け取り損ねたクライアントの再試行）だけは
 *     新しい組を返し、それ以外の再使用は盗用とみなして系列ごと止める
 *   - アクセストークンの宛先（resource）は `${publicUrl}/mcp` だけ。/api では使えない（RFC 8707 の audience）
 *   - 秘密はすべて SHA-256 で保存し、照合は safeEqual
 */

export const SCOPE_READ = 'synapstor:read'
export const SCOPE_WRITE = 'synapstor:write'
export const SCOPE_OFFLINE = 'offline_access'
/** 保護リソースのメタデータに出すスコープ。offline_access は出さない（MCP の仕様、リソースの権限ではないため）。 */
export const RESOURCE_SCOPES = [SCOPE_READ, SCOPE_WRITE]

export const ACCESS_TOKEN_PREFIX = 'syn_at_'
export const REFRESH_TOKEN_PREFIX = 'syn_rt_'
/**
 * 認可コードの寿命。短いほど漏れたときの窓が狭いが、Antigravity のように戻り先の画面に出たコードを
 * 人が端末へ貼るクライアントでは、許可 → コピー → 画面の切り替え → 貼り付けに 1 分では足りないことがある。
 * 1 回限り・PKCE・client_id と redirect_uri への縛りがあるので、寿命を延ばしても盗んだコードだけでは使えない。
 * RFC 6749 §4.1.2 の上限 10 分の内側に置く。
 */
export const CODE_TTL_MS = 5 * 60 * 1000
/** 同意画面を開いてから押すまでの猶予。ログインし直してから押せるだけの長さ。 */
export const PENDING_TTL_MS = 15 * 60 * 1000
/** 使用済みのリフレッシュトークンをもう一度受け付ける猶予（応答を取りこぼしたクライアントの再試行のため）。 */
export const REFRESH_GRACE_MS = 30 * 1000
const PENDING_MAX = 1000
const CLIENT_NAME_MAX = 100
/**
 * 1 クライアントあたりの redirect_uris の上限。Gemini のカスタムコネクタは DCR で
 * 本番・sandbox・test の各 /r/・/a/ の計 6 URI を同時に送るため、5 では拒否される。余裕を持って 10 にする。
 */
const REDIRECT_URIS_MAX = 10
const REDIRECT_URI_MAX_LENGTH = 512
/**
 * state の長さ上限。Gemini（Google Connected Apps）などは署名・暗号化済みの文字列を state に載せるため
 * 1024 字を超えることがある。DB には保存せず一時的な認可要求のメモリ保持と 302 リダイレクトで返すだけなので 4096 まで受ける。
 */
const STATE_MAX_LENGTH = 4096
/** RFC 7636 §4.1 の code_verifier の文字と長さ。S256 の challenge は 43 文字の base64url。 */
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/
/** last_used_at の書き込みを間引く間隔（MCP の要求ごとに UPDATE しない）。 */
const GRANT_TOUCH_INTERVAL_MS = 60 * 1000

export type AuditFn = (event: { kind: string; outcome: 'ok' | 'fail' | 'warn'; actor?: string | null; client_id?: string | null; detail?: string | null }) => void

/** RFC 6749 §5.2 / RFC 7591 §3.2.2 のエラー。HTTP の状態と一緒に返す。 */
export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description)
  }
  toJSON() {
    return { error: this.error, error_description: this.description }
  }
}

export interface AuthorizeRequest {
  client: OAuthClientRecord
  redirectUri: string
  state: string
  codeChallenge: string
  resource: string
  /** 求められたスコープ（read は必ず入る）。 */
  scopes: string[]
}

/** 同意を待っている認可要求。サーバーのメモリにだけ置く（Cookie に生の値を載せない）。 */
interface PendingRequest {
  request: AuthorizeRequest
  csrfSha256: string
  expiresAt: number
}

export type AuthorizeValidation =
  /** redirect_uri が信用できないので、戻さずに画面でエラーを見せる（RFC 6749 §4.1.2.1）。 */
  | { kind: 'page-error'; message: string }
  /** redirect_uri は正しいので、エラーをクライアントへ返す。 */
  | { kind: 'redirect-error'; location: string }
  | { kind: 'ok'; request: AuthorizeRequest }

export interface TokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

export interface OAuthPrincipal {
  principal: Principal
  grant: OAuthGrantRecord
  scopes: string[]
}

export class OAuthService {
  readonly issuer: string
  readonly resource: string
  private readonly pending = new Map<string, PendingRequest>()
  private readonly newId: () => string

  constructor(
    private readonly core: SynapstorCore,
    publicUrl: string,
    readonly config: ResolvedOAuthConfig,
  ) {
    this.issuer = publicUrl
    this.resource = `${publicUrl}/mcp`
    this.newId = createUlidGenerator(core.clock)
  }

  private now(): Date {
    return this.core.clock.now()
  }

  // --- メタデータ ---------------------------------------------------------------

  /** RFC 9728。`resource` は利用者が Claude に入れる URL と完全に一致させる。 */
  protectedResourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: RESOURCE_SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: 'Synapstor',
    }
  }

  /** RFC 8414。CIMD はまだ受け付けないので client_id_metadata_document_supported は出さない。 */
  authorizationServerMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      registration_endpoint: `${this.issuer}/oauth/register`,
      revocation_endpoint: `${this.issuer}/oauth/revoke`,
      scopes_supported: [...RESOURCE_SCOPES, SCOPE_OFFLINE],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      // RFC 9207: 認可応答に iss を付ける（別の認可サーバーの応答とすり替えられないように）
      authorization_response_iss_parameter_supported: true,
    }
  }

  /** `WWW-Authenticate` の値。Claude はこれを見て OAuth を始める（401 のときだけ）。 */
  wwwAuthenticate(invalidToken: boolean): string {
    const parts = [`resource_metadata="${this.issuer}/.well-known/oauth-protected-resource/mcp"`, `scope="${RESOURCE_SCOPES.join(' ')}"`]
    if (invalidToken) parts.unshift('error="invalid_token"', 'error_description="The access token is invalid or expired"')
    return `Bearer ${parts.join(', ')}`
  }

  // --- redirect_uri ---------------------------------------------------------------

  /** 登録できる redirect_uri か。https は許可したホストだけ、http はループバック（許可したときだけ）。 */
  checkRedirectUri(uri: string): string | null {
    if (uri.length > REDIRECT_URI_MAX_LENGTH) return 'redirect_uri is too long'
    if (uri.includes('#')) return 'redirect_uri must not contain a fragment'
    let url: URL
    try {
      url = new URL(uri)
    } catch {
      return 'redirect_uri is not a URL'
    }
    if (url.username || url.password) return 'redirect_uri must not contain credentials'
    if (url.protocol === 'https:') {
      if (url.port !== '' || !this.config.trustedRedirectHosts.includes(url.hostname)) {
        return `redirect_uri host "${url.host}" is not allowed on this server (allowed: ${this.config.trustedRedirectHosts.join(', ')})`
      }
      return null
    }
    if (url.protocol === 'http:' && isLoopbackRedirect(url)) {
      return this.config.allowLoopbackRedirects ? null : 'loopback redirect_uri is disabled on this server'
    }
    return 'redirect_uri must be https (or a loopback http URL)'
  }

  /**
   * 登録済みのものと一致するか。完全一致だけ。ループバックだけはポートを無視する
   * （ネイティブアプリは起動のたびに空いているポートで待つ、RFC 8252 §7.3）。
   */
  matchRedirectUri(client: OAuthClientRecord, requested: string): boolean {
    if (client.redirect_uris.includes(requested)) return this.checkRedirectUri(requested) === null
    let want: URL
    try {
      want = new URL(requested)
    } catch {
      return false
    }
    if (want.protocol !== 'http:' || !isLoopbackRedirect(want) || !this.config.allowLoopbackRedirects || requested.includes('#')) return false
    return client.redirect_uris.some((registered) => {
      const r = new URL(registered)
      return r.protocol === 'http:' && r.hostname === want.hostname && r.pathname === want.pathname && r.search === want.search
    })
  }

  // --- 動的登録（RFC 7591） ---------------------------------------------------------------

  register(body: unknown, ip: string | null, audit: AuditFn): Record<string, unknown> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new OAuthError('invalid_client_metadata', 'The request body must be a JSON object')
    const meta = body as Record<string, unknown>
    const uris = meta.redirect_uris
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > REDIRECT_URIS_MAX || uris.some((u) => typeof u !== 'string')) {
      const detail = `redirect_uris must be an array of 1-${REDIRECT_URIS_MAX} strings`
      audit({ kind: 'oauth.register', outcome: 'fail', detail })
      throw new OAuthError('invalid_redirect_uri', detail)
    }
    for (const uri of uris as string[]) {
      const problem = this.checkRedirectUri(uri)
      if (problem) {
        audit({ kind: 'oauth.register', outcome: 'fail', detail: problem })
        throw new OAuthError('invalid_redirect_uri', problem)
      }
    }
    let name: string | null = null
    if (meta.client_name !== undefined) {
      if (typeof meta.client_name !== 'string' || meta.client_name.length > CLIENT_NAME_MAX || /[\p{Cc}\p{Cf}]/u.test(meta.client_name)) {
        throw new OAuthError('invalid_client_metadata', `client_name must be a printable string of at most ${CLIENT_NAME_MAX} characters`)
      }
      name = meta.client_name.trim() || null
    }
    const grantTypes = meta.grant_types ?? ['authorization_code', 'refresh_token']
    if (!Array.isArray(grantTypes) || grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
      throw new OAuthError('invalid_client_metadata', 'grant_types must be a subset of ["authorization_code", "refresh_token"]')
    }
    const responseTypes = meta.response_types ?? ['code']
    if (!Array.isArray(responseTypes) || responseTypes.some((r) => r !== 'code')) {
      throw new OAuthError('invalid_client_metadata', 'response_types must be ["code"]')
    }
    // 公開クライアントだけ。シークレットを求められても発行せず、none で登録したことを応答で知らせる（RFC 7591 §3.2.1）
    const now = this.now()
    const record: OAuthClientRecord = {
      client_id: randomSecret(18),
      registration_type: 'dcr',
      client_name: name,
      redirect_uris: [...new Set(uris as string[])],
      created_at: now.toISOString(),
      created_ip: ip,
    }
    this.core.repos.oauth.insertClient(record)
    audit({ kind: 'oauth.register', outcome: 'ok', client_id: record.client_id, detail: name ? `client_name=${name}` : null })
    return {
      client_id: record.client_id,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: name ?? undefined,
      redirect_uris: record.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: [...RESOURCE_SCOPES, SCOPE_OFFLINE].join(' '),
    }
  }

  // --- 認可要求 ---------------------------------------------------------------

  validateAuthorize(query: Record<string, string | undefined>): AuthorizeValidation {
    const clientId = query.client_id
    const client = clientId && clientId.length <= 200 ? this.core.repos.oauth.findClient(clientId) : null
    if (!client) return { kind: 'page-error', message: 'このアプリ（client_id）は登録されていません。接続をやり直してください。' }
    const redirectUri = query.redirect_uri
    if (!redirectUri || !this.matchRedirectUri(client, redirectUri)) {
      return { kind: 'page-error', message: '戻り先（redirect_uri）がこのアプリの登録と一致しません。接続をやり直してください。' }
    }
    const state = query.state
    const fail = (error: string, description: string) => ({ kind: 'redirect-error' as const, location: this.redirectWith(redirectUri, { error, error_description: description, state }) })
    if (query.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be "code"')
    if (!state) return fail('invalid_request', 'state is required')
    if (state.length > STATE_MAX_LENGTH) return fail('invalid_request', 'state is too long')
    if (query.code_challenge_method !== 'S256') return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required')
    if (!query.code_challenge || !CHALLENGE_PATTERN.test(query.code_challenge)) return fail('invalid_request', 'code_challenge must be a base64url SHA-256 (43 characters)')
    if (query.resource !== undefined && query.resource !== this.resource) return fail('invalid_target', `resource must be ${this.resource}`)
    if (query.request !== undefined || query.request_uri !== undefined) return fail('request_not_supported', 'Request objects are not supported')
    return {
      kind: 'ok',
      request: { client, redirectUri, state, codeChallenge: query.code_challenge, resource: this.resource, scopes: parseScopes(query.scope) },
    }
  }

  /** 同意を待つ要求を覚え、画面の URL に載せる id を返す。 */
  createPending(request: AuthorizeRequest): { id: string } {
    this.sweepPending()
    if (this.pending.size >= PENDING_MAX) {
      // 古いものから捨てる（同意画面を開くだけの要求で、メモリを際限なく使わせない）
      const oldest = this.pending.keys().next().value
      if (oldest !== undefined) this.pending.delete(oldest)
    }
    const id = randomSecret(18)
    // CSRF トークンは同意画面を出すときに作る（reissueCsrf）。それまでは何とも一致しない値を置く
    this.pending.set(id, { request, csrfSha256: sha256(randomSecret(32)), expiresAt: this.now().getTime() + PENDING_TTL_MS })
    return { id }
  }

  /** 同意画面を出すたびに CSRF トークンを作り直す。前に出した画面のトークンはそこで使えなくなる。 */
  reissueCsrf(id: string): { csrf: string } {
    const entry = this.pending.get(id)
    if (!entry) throw new OAuthError('invalid_request', 'unknown request')
    const csrf = randomSecret(32)
    entry.csrfSha256 = sha256(csrf)
    return { csrf }
  }

  /** 画面の再表示用。CSRF は確かめない（POST の時に確かめる）。 */
  peekPending(id: string | undefined): AuthorizeRequest | null {
    this.sweepPending()
    return (id && this.pending.get(id)?.request) || null
  }

  /**
   * 同意フォームの POST を検証し、使えたら要求を取り出す（取り出したら消えるので 2 回は押せない）。
   * CSRF が合わなければ null。未ログインのときは呼ばない（押し直せるよう、要求を残しておくため）。
   */
  takePending(id: string | undefined, csrf: string | undefined): AuthorizeRequest | null {
    this.sweepPending()
    if (!id || !csrf || csrf.length > 200) return null
    const entry = this.pending.get(id)
    if (!entry || !safeEqual(entry.csrfSha256, sha256(csrf))) return null
    this.pending.delete(id)
    return entry.request
  }

  private sweepPending(): void {
    const now = this.now().getTime()
    for (const [id, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(id)
  }

  /** 許可: 認可コードを出して、戻り先の URL を返す。 */
  approve(request: AuthorizeRequest, approver: Principal, input: { agentName: string; readOnly: boolean }, audit: AuditFn): string {
    if (approver.role !== 'human') throw new OAuthError('access_denied', 'Only a human can approve', 403)
    const actor = `agent:${input.agentName}`
    if (!ACTOR_PATTERN.test(actor)) throw new OAuthError('invalid_request', 'invalid agent name')
    const scopes = input.readOnly ? [SCOPE_READ] : request.scopes
    const code = randomSecret(32)
    const now = this.now()
    this.core.repos.oauth.insertCode({
      code_sha256: sha256(code),
      client_id: request.client.client_id,
      redirect_uri: request.redirectUri,
      code_challenge: request.codeChallenge,
      resource: request.resource,
      scope: scopes.join(' '),
      actor: actor as Actor,
      approved_by: approver.actor,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + CODE_TTL_MS).toISOString(),
      used_at: null,
      grant_id: null,
    })
    audit({ kind: 'oauth.consent', outcome: 'ok', actor, client_id: request.client.client_id, detail: `approved_by=${approver.actor} scope=${scopes.join(' ')}` })
    return this.redirectWith(request.redirectUri, { code, state: request.state })
  }

  deny(request: AuthorizeRequest, approver: Principal, audit: AuditFn): string {
    audit({ kind: 'oauth.consent', outcome: 'fail', client_id: request.client.client_id, detail: `denied_by=${approver.actor}` })
    return this.redirectWith(request.redirectUri, { error: 'access_denied', error_description: 'The user denied the request', state: request.state })
  }

  private redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
    const url = new URL(redirectUri)
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value)
    url.searchParams.set('iss', this.issuer)
    return url.toString()
  }

  // --- トークン ---------------------------------------------------------------

  token(form: Record<string, string | undefined>, basicClientId: string | null, audit: AuditFn): TokenResponse {
    const clientId = form.client_id ?? basicClientId ?? undefined
    if (!clientId || clientId.length > 200) throw new OAuthError('invalid_client', 'client_id is required', 401)
    const client = this.core.repos.oauth.findClient(clientId)
    if (!client) throw new OAuthError('invalid_client', 'Unknown client', 401)
    if (form.grant_type === 'authorization_code') return this.exchangeCode(client, form, audit)
    if (form.grant_type === 'refresh_token') return this.refresh(client, form, audit)
    throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token')
  }

  private exchangeCode(client: OAuthClientRecord, form: Record<string, string | undefined>, audit: AuditFn): TokenResponse {
    const code = pastedCode(form.code)
    if (!code || code.length > 200) throw new OAuthError('invalid_request', 'code is required')
    const hash = sha256(code)
    const record = this.core.repos.oauth.findCode(hash)
    if (!record || !safeEqual(record.code_sha256, hash)) {
      audit({ kind: 'oauth.token', outcome: 'fail', client_id: client.client_id, detail: 'unknown authorization code' })
      throw new OAuthError('invalid_grant', 'The authorization code is invalid')
    }
    if (!safeEqual(record.client_id, client.client_id)) {
      // 同意の途中でクライアントが登録し直すと（Antigravity CLI で起きる）、前の client_id に出したコードが新しい client_id で届く。
      // 理由が分からないと利用者は同じコードを貼り直し続けるので、記録と説明に残す。コードは使用済みにしない（本来のクライアントの交換を妨げない）
      audit({ kind: 'oauth.token', outcome: 'fail', actor: record.actor, client_id: client.client_id, detail: `authorization code was issued to client ${record.client_id}` })
      throw new OAuthError('invalid_grant', 'The authorization code was issued to a different client. The client may have restarted the sign-in; open the newest authorization URL and approve again')
    }
    const now = this.now()
    if (record.used_at !== null) {
      // 2 回目のコード: 1 回目で出したトークンは盗まれたコードから出たかもしれないので止める
      if (record.grant_id) this.core.repos.oauth.revokeGrant(record.grant_id, now.toISOString(), 'authorization code reused')
      audit({ kind: 'oauth.code_reuse', outcome: 'warn', actor: record.actor, client_id: client.client_id, detail: record.grant_id ? `revoked grant ${record.grant_id}` : null })
      throw new OAuthError('invalid_grant', 'The authorization code was already used')
    }
    if (Date.parse(record.expires_at) <= now.getTime()) {
      audit({ kind: 'oauth.token', outcome: 'fail', actor: record.actor, client_id: client.client_id, detail: 'authorization code expired' })
      throw new OAuthError('invalid_grant', 'The authorization code has expired')
    }
    if (isSuspended(this.core.repos.users.findByActor(record.approved_by))) {
      audit({ kind: 'oauth.token', outcome: 'fail', actor: record.actor, client_id: client.client_id, detail: 'approving user suspended' })
      throw new OAuthError('invalid_grant', 'The approving user account is suspended')
    }
    if (form.redirect_uri !== record.redirect_uri) {
      audit({ kind: 'oauth.token', outcome: 'fail', actor: record.actor, client_id: client.client_id, detail: 'redirect_uri mismatch' })
      throw new OAuthError('invalid_grant', 'redirect_uri does not match the authorization request')
    }
    if (form.resource !== undefined && form.resource !== record.resource) throw new OAuthError('invalid_target', `resource must be ${record.resource}`)
    const verifier = form.code_verifier
    if (!verifier || !VERIFIER_PATTERN.test(verifier) || !safeEqual(s256(verifier), record.code_challenge)) {
      audit({ kind: 'oauth.token', outcome: 'fail', actor: record.actor, client_id: client.client_id, detail: 'PKCE verification failed' })
      throw new OAuthError('invalid_grant', 'PKCE verification failed')
    }
    const grant: OAuthGrantRecord = {
      id: this.newId(),
      client_id: client.client_id,
      actor: record.actor,
      scope: record.scope,
      resource: record.resource,
      approved_by: record.approved_by,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + this.config.maxGrantLifetimeSec * 1000).toISOString(),
      last_used_at: null,
      revoked_at: null,
      revoked_reason: null,
    }
    const response = this.core.repos.transaction((repos) => {
      repos.oauth.insertGrant(grant)
      // 同時に 2 つ来ても片方だけが通るよう、「未使用なら使用済みにする」の更新件数で決める
      if (!repos.oauth.markCodeUsed(hash, now.toISOString(), grant.id)) throw new OAuthError('invalid_grant', 'The authorization code was already used')
      return this.issueTokens(grant, now)
    })
    audit({ kind: 'oauth.token', outcome: 'ok', actor: grant.actor, client_id: client.client_id, detail: `grant=${grant.id} scope=${grant.scope}` })
    return response
  }

  private refresh(client: OAuthClientRecord, form: Record<string, string | undefined>, audit: AuditFn): TokenResponse {
    const presented = form.refresh_token
    if (!presented || !presented.startsWith(REFRESH_TOKEN_PREFIX) || presented.length > 200) throw new OAuthError('invalid_grant', 'The refresh token is invalid')
    const hash = sha256(presented)
    const token = this.core.repos.oauth.findToken(hash)
    if (!token || token.kind !== 'refresh' || !safeEqual(token.token_sha256, hash)) throw new OAuthError('invalid_grant', 'The refresh token is invalid')
    const grant = this.core.repos.oauth.findGrant(token.grant_id)
    const now = this.now()
    if (!grant || !safeEqual(grant.client_id, client.client_id)) throw new OAuthError('invalid_grant', 'The refresh token is invalid')
    if (grant.revoked_at !== null || token.revoked_at !== null) throw new OAuthError('invalid_grant', 'The refresh token has been revoked')
    if (isSuspended(this.core.repos.users.findByActor(grant.approved_by))) {
      throw new OAuthError('invalid_grant', 'The approving user account is suspended')
    }
    if (Date.parse(token.expires_at) <= now.getTime() || Date.parse(grant.expires_at) <= now.getTime()) {
      throw new OAuthError('invalid_grant', 'The refresh token has expired')
    }
    if (form.scope !== undefined) {
      const granted = new Set(grant.scope.split(' '))
      if (form.scope.split(' ').filter(Boolean).some((s) => s !== SCOPE_OFFLINE && !granted.has(s))) {
        throw new OAuthError('invalid_scope', 'The requested scope exceeds the granted scope')
      }
    }
    let usedAt = token.used_at
    if (usedAt === null && !this.core.repos.oauth.markTokenUsed(hash, now.toISOString())) {
      // 読んでから印を付けるまでの間に、同じトークンで別の要求が入れ替えを済ませた（並行した再送）
      usedAt = this.core.repos.oauth.findToken(hash)?.used_at ?? now.toISOString()
    }
    if (usedAt !== null && now.getTime() - Date.parse(usedAt) > REFRESH_GRACE_MS) {
      // 入れ替え済みのリフレッシュトークンがまた来た: どちらかが盗んだ側なので、系列ごと止める
      this.core.repos.oauth.revokeGrant(grant.id, now.toISOString(), 'refresh token reused')
      audit({ kind: 'oauth.refresh_reuse', outcome: 'warn', actor: grant.actor, client_id: client.client_id, detail: `revoked grant ${grant.id}` })
      throw new OAuthError('invalid_grant', 'The refresh token was already used')
    }
    const response = this.core.repos.transaction((repos) => {
      // 猶予内の再送: 1 回目で出した組（後継）を取り消してから出し直す。系列に生きたリフレッシュトークンが
      // 常に 1 つだけになるようにし、後継と再送の両方が使える（= 再利用を検知できない）状態を作らない
      if (usedAt !== null) repos.oauth.revokeGrantTokens(grant.id, now.toISOString())
      return this.issueTokens(grant, now)
    })
    audit({
      kind: 'oauth.refresh',
      outcome: 'ok',
      actor: grant.actor,
      client_id: client.client_id,
      detail: usedAt !== null ? `grant=${grant.id} (resent within grace period)` : `grant=${grant.id}`,
    })
    return response
  }

  private issueTokens(grant: OAuthGrantRecord, now: Date): TokenResponse {
    const limit = Date.parse(grant.expires_at)
    const accessExpires = Math.min(now.getTime() + this.config.accessTokenTtlSec * 1000, limit)
    const refreshExpires = Math.min(now.getTime() + this.config.refreshTokenTtlSec * 1000, limit)
    const access = `${ACCESS_TOKEN_PREFIX}${randomSecret(32)}`
    const refresh = `${REFRESH_TOKEN_PREFIX}${randomSecret(32)}`
    for (const [value, kind, expires] of [
      [access, 'access', accessExpires],
      [refresh, 'refresh', refreshExpires],
    ] as const) {
      this.core.repos.oauth.insertToken({
        token_sha256: sha256(value),
        grant_id: grant.id,
        kind,
        created_at: now.toISOString(),
        expires_at: new Date(expires).toISOString(),
        used_at: null,
        revoked_at: null,
      })
    }
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor((accessExpires - now.getTime()) / 1000)),
      refresh_token: refresh,
      scope: grant.scope,
    }
  }

  /** RFC 7009。リフレッシュトークンなら系列ごと、アクセストークンならそれだけを止める。知らない値でも 200。 */
  revoke(form: Record<string, string | undefined>, basicClientId: string | null, audit: AuditFn): void {
    const clientId = form.client_id ?? basicClientId ?? undefined
    const presented = form.token
    if (!clientId || !presented || presented.length > 200) throw new OAuthError('invalid_request', 'token and client_id are required')
    const hash = sha256(presented)
    const token = this.core.repos.oauth.findToken(hash)
    if (!token) return
    const grant = this.core.repos.oauth.findGrant(token.grant_id)
    if (!grant || !safeEqual(grant.client_id, clientId)) return
    const at = this.now().toISOString()
    if (token.kind === 'refresh') this.core.repos.oauth.revokeGrant(grant.id, at, 'revoked by client')
    else this.core.repos.oauth.revokeToken(hash, at)
    audit({ kind: 'oauth.revoke', outcome: 'ok', actor: grant.actor, client_id: clientId, detail: `${token.kind} token (by client)` })
  }

  /** Web の「接続中のアプリ」から取り消す。 */
  revokeGrantByHuman(grantId: string, human: Principal, audit: AuditFn): boolean {
    const grant = this.core.repos.oauth.findGrant(grantId)
    if (!grant) return false
    const revoked = this.core.repos.oauth.revokeGrant(grant.id, this.now().toISOString(), `revoked by ${human.actor}`)
    if (revoked) audit({ kind: 'oauth.revoke', outcome: 'ok', actor: grant.actor, client_id: grant.client_id, detail: `grant=${grant.id} by ${human.actor}` })
    return revoked
  }

  // --- 保護リソース（/mcp）側 ---------------------------------------------------------------

  /** アクセストークンを principal に。無効・期限切れ・宛先違いなら null。 */
  /**
   * 発行した覚えがあり、取り消されておらず、期限だけが切れたアクセストークンか。
   * そういう要求は当て推量ではなく更新し忘れなので、認証の失敗に数えない（数えると、同じ IP の予算が尽きたときに
   * 正しく更新しようとするクライアントまで 429 になり、401 の WWW-Authenticate を受け取れないため）。
   * 応答はふつうの 401 と同じなので、これで新しく分かることは無い（違いは数えるかどうかだけで、
   * それを観測するには 256 ビットのトークンの本物を持っている必要がある）。
   */
  isExpiredAccessToken(presented: string): boolean {
    if (!presented.startsWith(ACCESS_TOKEN_PREFIX) || presented.length > 200) return false
    const hash = sha256(presented)
    const token = this.core.repos.oauth.findToken(hash)
    if (!token || token.kind !== 'access' || token.revoked_at !== null || !safeEqual(token.token_sha256, hash)) return false
    return Date.parse(token.expires_at) <= this.now().getTime()
  }

  authenticateAccessToken(presented: string): OAuthPrincipal | null {
    if (!presented.startsWith(ACCESS_TOKEN_PREFIX) || presented.length > 200) return null
    const hash = sha256(presented)
    const token = this.core.repos.oauth.findToken(hash)
    if (!token || token.kind !== 'access' || token.revoked_at !== null || !safeEqual(token.token_sha256, hash)) return null
    const now = this.now()
    if (Date.parse(token.expires_at) <= now.getTime()) return null
    const grant = this.core.repos.oauth.findGrant(token.grant_id)
    if (!grant || grant.revoked_at !== null || Date.parse(grant.expires_at) <= now.getTime()) return null
    if (grant.resource !== this.resource) return null
    if (isSuspended(this.core.repos.users.findByActor(grant.approved_by))) return null
    let principal: Principal
    try {
      principal = parseActor(grant.actor, { sponsor: grant.approved_by, isOwner: false })
    } catch {
      return null
    }
    // OAuth で人の権限は渡さない（DB の CHECK に加えてここでも止める）
    if (principal.role !== 'agent') return null
    if (!grant.last_used_at || now.getTime() - Date.parse(grant.last_used_at) > GRANT_TOUCH_INTERVAL_MS) {
      this.core.repos.oauth.touchGrant(grant.id, now.toISOString())
    }
    return { principal, grant, scopes: grant.scope.split(' ').filter(Boolean) }
  }
}

/** 求められたスコープを、こちらの知っているものに絞る。書き込みは読み取りを含む。何も無ければ両方。 */
export function parseScopes(scope: string | undefined): string[] {
  const requested = new Set((scope ?? '').split(' ').filter(Boolean))
  const wantsWrite = requested.has(SCOPE_WRITE)
  const wantsRead = requested.has(SCOPE_READ)
  if (!wantsWrite && !wantsRead) return [SCOPE_READ, SCOPE_WRITE]
  return wantsWrite ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ]
}

export function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

export function isLoopbackRedirect(url: URL): boolean {
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
}

const GEMINI_REDIRECT_HOSTS = new Set([
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
  'vertexaisearch.cloud.google.com',
])

/**
 * 同意画面のエージェント名の既定値。表示用のラベルなので、戻り先のホストから分かりやすい名前を付ける
 * （claude.ai → claude-web、Google の OAuth リダイレクト → gemini-web、ループバック → claude-code）。
 * 同じ名前は使い回す（-2 などを足さない）。
 */
export function defaultAgentName(redirectUri: string): string {
  let url: URL
  try {
    url = new URL(redirectUri)
  } catch {
    return 'oauth-client'
  }
  if (url.hostname === 'claude.ai' || url.hostname === 'claude.com' || url.hostname.endsWith('.claude.ai') || url.hostname.endsWith('.claude.com')) return 'claude-web'
  if (GEMINI_REDIRECT_HOSTS.has(url.hostname)) return 'gemini-web'
  if (isLoopbackRedirect(url)) return 'claude-code'
  const slug = url.hostname.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return slug && /^[a-z0-9]/.test(slug) ? slug : 'oauth-client'
}

/**
 * 人が貼ったコードを、出したときの形に戻す。戻り先の画面からコピーして端末へ貼るクライアントでは、
 * 前後の空白や改行が付いたり、コードの代わりに戻り先の URL を丸ごと貼られたりする。どちらもハッシュが合わず
 * 「invalid」としか返せないので、ここで取り除く。コードは base64url なので、空白や `?` `=` を含むことはない。
 */
export function pastedCode(value: string | undefined): string | undefined {
  if (value === undefined || value.length > 2000) return value
  const trimmed = value.trim()
  if (!trimmed.includes('code=')) return trimmed
  const query = trimmed.includes('?') ? trimmed.slice(trimmed.indexOf('?') + 1) : trimmed
  return new URLSearchParams(query.split('#')[0]).get('code')?.trim() || trimmed
}
