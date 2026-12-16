/**
 * =============================================================================
 * serve へ「届かない」ときの原因の見分け（CLI・stdio 中継・フック・doctor で共用）
 * =============================================================================
 * 以前は fetch の失敗をどれも「serve につながりません／起動してください」にまとめていた。
 * 実際の原因は、serve が居ない（ECONNREFUSED）・名前が引けない・証明書（社内 CA や TLS 検査）・
 * 途中のプロキシが答えた（407 や HTML の 403）・Host の許可リスト・トークンと幅があり、直しかたが全部違う。
 * 「起動してください」と言われて serve を何度も起動し直す、という迷子をなくすため、ここで種類に分ける。
 *
 * 文言は呼び手が決める（CLI は日本語、エージェントに見せる中継は英語）。ここは種類と手がかりだけを返す。
 * DOM にも Node にも依存しない（fetch のエラーの形と Response の中身だけを見る）。
 */

export type ReachFailureKind =
  /** 相手のポートで誰も待っていない。serve が止まっている・ポートや待受のアドレス（127.0.0.1 と ::1）が違う。 */
  | 'refused'
  /** ホスト名が引けない。 */
  | 'dns'
  /** 時間切れ。途中で落とされている（ファイアウォール・届かないプロキシ）ことが多い。 */
  | 'timeout'
  /** 証明書を検証できない。自前の CA・社内の TLS 検査。 */
  | 'tls'
  /** つながった直後に切られた。http と https の取り違えでも起きる。 */
  | 'reset'
  /** プロキシが認証を求めた（407）。ループバックまでプロキシへ送っている。 */
  | 'proxy-auth'
  /** Synapstor ではない誰か（プロキシ・別のサーバー）が答えた。 */
  | 'not-synapstor'
  /** serve が Host の許可リストで断った。 */
  | 'host-forbidden'
  /** serve がトークン（またはコード）を断った。 */
  | 'unauthenticated'
  /** serve が権限で断った（人のトークンを外から使った、など）。 */
  | 'forbidden'
  /** 上のどれでもない。 */
  | 'other'

export interface ReachFailure {
  kind: ReachFailureKind
  /** 手がかり（エラーコードや HTTP 状態）。資格情報は含めない。 */
  detail: string
  status?: number
  /** Synapstor のエラー本文から取れたとき（error.code / message / hint）。 */
  code?: string
  message?: string
  hint?: string
}

const TLS_CODES = /^(SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT(_LOCALLY)?|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|ERR_TLS_CERT_ALTNAME_INVALID|ERR_SSL_.*|CERT_.*)$/

/** fetch が投げたもの（TypeError: fetch failed と、その cause）を種類に分ける。 */
export function classifyFetchError(error: unknown): ReachFailure {
  const chain: Array<{ name?: string; code?: string; message?: string }> = []
  let current: unknown = error
  // cause は入れ子になる（undici は TypeError → AggregateError / Error の順）。深追いしすぎない
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const e = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; errors?: unknown }
    chain.push({
      name: typeof e.name === 'string' ? e.name : undefined,
      code: typeof e.code === 'string' ? e.code : undefined,
      message: typeof e.message === 'string' ? e.message : undefined,
    })
    // AggregateError（localhost が ::1 と 127.0.0.1 の両方に解決されて両方断られた、など）は先頭を見る
    current = e.cause ?? (Array.isArray(e.errors) ? e.errors[0] : undefined)
  }
  const codes = chain.map((c) => c.code).filter((c): c is string => c !== undefined)
  const text = chain.map((c) => `${c.name ?? ''} ${c.code ?? ''} ${c.message ?? ''}`).join(' ')
  const detail = codes[codes.length - 1] ?? chain[chain.length - 1]?.message ?? String(error)

  if (codes.includes('ECONNREFUSED')) return { kind: 'refused', detail: 'ECONNREFUSED' }
  if (codes.some((c) => c === 'ENOTFOUND' || c === 'EAI_AGAIN')) return { kind: 'dns', detail: codes.find((c) => c === 'ENOTFOUND' || c === 'EAI_AGAIN')! }
  if (codes.some((c) => TLS_CODES.test(c)) || /certificate|self[- ]signed|ssl|tls/i.test(text)) return { kind: 'tls', detail }
  if (codes.some((c) => c === 'ETIMEDOUT' || c === 'UND_ERR_CONNECT_TIMEOUT' || c === 'UND_ERR_HEADERS_TIMEOUT') || chain.some((c) => c.name === 'TimeoutError' || c.name === 'AbortError')) {
    return { kind: 'timeout', detail }
  }
  if (codes.some((c) => c === 'ECONNRESET' || c === 'EPIPE' || c === 'UND_ERR_SOCKET') || /socket hang up|other side closed/i.test(text)) return { kind: 'reset', detail }
  return { kind: 'other', detail }
}

/**
 * 応答が失敗だったとき、誰が何で断ったかを分ける。body は読んだ本文（JSON でなくてよい）。
 * Synapstor のエラーは必ず `{ error: { code, message, hint } }` の JSON なので、その形でなければ途中の誰かが答えている。
 */
export function classifyHttpFailure(status: number, contentType: string | null, body: unknown): ReachFailure {
  const shaped = synapstorError(body)
  const detail = `HTTP ${status}`
  if (status === 407) return { kind: 'proxy-auth', detail, status }
  // 401 は本文の形を問わずトークンの断りとみなす。プロキシの認証は 407 で来るので取り違えにくく、
  // 逆に本文を Synapstor の形に限ると、MCP の中継のように本文が届かない経路で「プロキシのせい」と誤って案内してしまう
  if (status === 401) return { kind: 'unauthenticated', detail, status, code: shaped?.code, message: shaped?.message, hint: shaped?.hint }
  if (!shaped) {
    const html = (contentType ?? '').includes('text/html') || (typeof body === 'string' && /^\s*<(!doctype|html)/i.test(body))
    return { kind: 'not-synapstor', detail: html ? `${detail} (HTML)` : detail, status }
  }
  const base = { detail, status, code: shaped.code, message: shaped.message, hint: shaped.hint }
  if (shaped.code === 'UNAUTHENTICATED') return { kind: 'unauthenticated', ...base }
  // Host の許可リストの断りは hint で見分ける（server/src/guard.ts の checkHostAndOrigin）。code は ほかの 403 と同じ FORBIDDEN
  if (status === 403 && /allowedHosts|--allow-host/.test(shaped.hint ?? '')) return { kind: 'host-forbidden', ...base }
  if (status === 403 || shaped.code === 'FORBIDDEN') return { kind: 'forbidden', ...base }
  return { kind: 'other', ...base }
}

function synapstorError(body: unknown): { code: string; message?: string; hint?: string } | null {
  if (!body || typeof body !== 'object') return null
  const error = (body as { error?: unknown }).error
  if (!error || typeof error !== 'object') return null
  const e = error as { code?: unknown; message?: unknown; hint?: unknown }
  if (typeof e.code !== 'string') return null
  return { code: e.code, message: typeof e.message === 'string' ? e.message : undefined, hint: typeof e.hint === 'string' ? e.hint : undefined }
}

// --- プロキシの環境変数 --------------------------------------------------------------

export type EnvLike = Readonly<Record<string, string | undefined>>

export interface ProxyEnvReport {
  /** 設定されているプロキシの変数（名前と、資格情報を伏せた値）。 */
  proxies: Array<{ name: string; value: string }>
  /** NO_PROXY / no_proxy の値（無ければ null）。 */
  noProxy: string | null
  /** Node の fetch が環境のプロキシを使う設定か（NODE_USE_ENV_PROXY・--use-env-proxy）。 */
  nodeUsesEnvProxy: boolean
  /** NODE_EXTRA_CA_CERTS（証明書のファイル名だけ。中身は読まない）。 */
  extraCaCerts: string | null
}

const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']

export function proxyEnvReport(env: EnvLike): ProxyEnvReport {
  const proxies = PROXY_VARS.filter((name) => env[name]).map((name) => ({ name, value: maskCredentials(env[name]!) }))
  // 両方あるときは小文字を見る（Node と Claude Code は小文字を優先する）
  const noProxy = env.no_proxy ?? env.NO_PROXY ?? null
  const nodeUsesEnvProxy = env.NODE_USE_ENV_PROXY === '1' || /(^|\s)--use-env-proxy(\s|$)/.test(env.NODE_OPTIONS ?? '')
  return { proxies, noProxy: noProxy === '' ? null : noProxy, nodeUsesEnvProxy, extraCaCerts: env.NODE_EXTRA_CA_CERTS || null }
}

/**
 * URL に埋め込まれた user:pass を伏せる。プロキシの URL はそのまま画面やログに出すと、
 * 社内の資格情報がスクリーンショットや issue に貼られて漏れるため。
 */
export function maskCredentials(value: string): string {
  // 「user:pass@host」は URL としても読めてしまう（user: がスキーム扱い）ので、:// のあるものだけを URL として扱う
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value.replace(/^[^@/\s]+@/, '***@')
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = url.username ? '***' : ''
      url.password = url.password ? '***' : ''
    }
    return url.toString().replace(/\/$/, value.endsWith('/') ? '/' : '')
  } catch {
    // URL の形でなくても「user:pass@」は伏せる
    return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^@/\s]+@/i, (_m, scheme: string | undefined) => `${scheme ?? ''}***@`)
  }
}

/** ループバックの名前。NO_PROXY の解釈はクライアントごとに違い、localhost だけでは 127.0.0.1 を外さない実装がある。 */
export const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1'] as const

/**
 * NO_PROXY が host を外しているか（保守的な判定）。実装ごとの違い（先頭のドット・CIDR・ポート付き）のうち、
 * どの実装でも外れる書きかただけを「外れている」とみなす: `*`、または名前の完全一致（ポートは無視、[::1] と ::1 は同じ）。
 * 迷う書きかた（127.0.0.0/8 など）は外れていない側に倒して、警告を出す。警告が余計に出るほうが、黙って詰まるより安い。
 */
export function noProxyCovers(noProxy: string | null, host: string): boolean {
  if (!noProxy) return false
  const target = stripBrackets(host).toLowerCase()
  return noProxy
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => entry === '*' || stripBrackets(entry.replace(/:\d+$/, '')) === target || stripBrackets(entry) === target)
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.includes(']') ? host.slice(1, host.indexOf(']')) : host
}

/** ループバックの名前のうち、NO_PROXY で外れていないもの。プロキシが無ければ空。 */
export function loopbackMissingFromNoProxy(report: ProxyEnvReport): string[] {
  if (report.proxies.length === 0) return []
  return LOOPBACK_NO_PROXY.filter((host) => !noProxyCovers(report.noProxy, host))
}

export function isLoopbackHost(hostname: string): boolean {
  const host = stripBrackets(hostname).toLowerCase()
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
}
