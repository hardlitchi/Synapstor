import { accessSync, constants, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { fileURLToPath } from 'node:url'
import { checkEmbeddingUrl, ForgeConfigError, parseForgeConfigs, type ForgeConfig } from '@synapstor/core'
import { ACTOR_PATTERN } from '@synapstor/shared'
import { checkRedirectHosts, checkSeconds, ConfigError, EXPOSE_MODES, megabytes, type ExposeMode, type ResolvedConfig } from './config.js'
import { DOWNLOAD_PASSWORD_MIN_LENGTH, DOWNLOAD_REF_PATTERN, type DownloadConfig } from './download.js'

/**
 * =============================================================================
 * 環境変数による設定の上書き（compose.yaml + .env 用）
 * =============================================================================
 * コンテナでは設定ファイル（/data/synapstor.config.json）を初回起動時に自動で作るため、
 * 利用者が触るのは .env だけにしたい。そこで「ファイルの値を環境変数が上書きする」順にした。
 * ファイルを先に読み、その後でここを通すので、コンテナの外（npx で使う人）は環境変数を
 * 置かなければ今までと何も変わらない。
 *
 * 規則:
 *   - 空文字は「未設定」とみなす。compose の env_file は `KEY=` を空文字で渡すため、
 *     書きかけの .env で起動が落ちないようにする。
 *   - 誤りは起動時に ConfigError で止める。黙って既定値に戻すと、公開 URL や
 *     リダイレクト先の許可リストのような安全に関わる値を書き損じても気づけないため。
 *
 * publicUrl / oauth / trustProxy / allowInsecureHttp の形は config.ts（ResolvedConfig）が正。
 * ここは環境変数をその形に写すだけで、設定ファイルの値の検査は config.ts の resolveExposure が行う。
 */

export type LogLevel = 'info' | 'debug'

export interface EnvConfigExtras {
  /** serve 自身で TLS を終端する（プロキシが別拠点で、上流もインターネットを渡るとき）。 */
  tls?: TlsFiles
  logLevel?: LogLevel
  /**
   * 外から見た待ち受けのアドレス（compose の ports で公開しているホスト側のアドレス）。コンテナの中は
   * いつも 0.0.0.0 なので、「平文の http を外に出していないか」の検査（index.ts の assertSafeBinding）はこちらで行う。
   */
  publishedHost?: string
  /** ソース一式のダウンロード（/download）。SYNAPSTOR_DOWNLOAD_PASSWORD があるときだけ。 */
  download?: DownloadConfig
  /** 内容の近さの埋め込み API（decisions §27）。SYNAPSTOR_EMBED_URL があるときだけ。 */
  embedding?: EmbeddingConfig
  /**
   * Web のログインの最長の寿命（日、ログインから数える）。0 は上限なし。書かなければ serve の既定（30 日）。
   * SYNAPSTOR_SESSION_MAX_AGE_DAYS から。
   */
  sessionMaxAgeDays?: number
  /** PR / MR と CI を写すフォージ（decisions §29 の第 2 段）。SYNAPSTOR_FORGES_FILE があるときだけ。 */
  forges?: ForgesConfig
  /** 起動時に製品マニュアル（/manual/synapstor/）を同梱の版に合わせる（decisions §44）。SYNAPSTOR_MANUAL_SYNC。既定は off。 */
  manualSync?: boolean
  /** リンクカードの取得（decisions §48）。SYNAPSTOR_LINK_CARDS（既定 on）・SYNAPSTOR_LINK_CARDS_DENY_HOSTS。 */
  linkCards?: { enabled: boolean; denyHosts: string[] }
  /** チームの規約への入口の path（decisions §49）。SYNAPSTOR_RULES_REF の生の値で、形の検査と警告は serve の起動（index.ts）で行う。 */
  rulesRef?: string
  /** MCP の成功した結果から structuredContent を省き、text だけを返す（decisions §53）。SYNAPSTOR_MCP_TEXT_ONLY。既定は off。 */
  mcpTextOnly?: boolean
}

/**
 * フォージの取り込みの設定。トークンはファイル（Docker secret など）からだけ読む。
 * .env・設定ファイル・DB に置かないのは、平文のトークンを広く読める場所に残さないため。
 * トークンは起動ログ・エラー文に出さない。
 */
export interface ForgesConfig {
  configs: ForgeConfig[]
  /** 取り込みの間隔（分）。 */
  pollMinutes: number
}

/**
 * 埋め込み API の設定。URL・キーは env からだけ受ける（設定ファイル・DB・画面からは変えられない。SSRF の入口を作らないため）。
 * キーは起動ログ・エラー文に出さない。
 */
export interface EmbeddingConfig {
  url: string
  model: string
  apiKey?: string
  allowRemote: boolean
  excludePaths: string[]
  excludeTags: string[]
  maxChars: number
  documentPrefix?: string
  queryPrefix?: string
}

/** TLS のファイルのパス。中身は起動時に読む（tls.ts）。.env に秘密そのものを書かせないため。 */
export interface TlsFiles {
  certPath: string
  keyPath: string
  /** 設定するとクライアント証明書を必須にする（mTLS。この CA が署名したプロキシだけを通す）。 */
  clientCaPath?: string
  /**
   * 通すクライアント証明書の CN。CA が同じでもこの名前のものだけを通す。
   * 人に配るクライアント証明書とプロキシの証明書を同じ CA で出すとき（docs/guide/docker.md の構成 C）、
   * 人の証明書で上流へ直接入られないようにするため。
   */
  clientCns?: string[]
}

export type Env = Record<string, string | undefined>

/** 読む環境変数の一覧。.env.example とドキュメントの表がこれとずれないよう、テストで照合する。 */
export const CONFIG_ENV_NAMES = [
  'SYNAPSTOR_HUMAN_NAME',
  'SYNAPSTOR_HOST',
  'SYNAPSTOR_PUBLISHED_HOST',
  'SYNAPSTOR_PORT',
  'SYNAPSTOR_ALLOWED_HOSTS',
  'SYNAPSTOR_PUBLIC_URL',
  'SYNAPSTOR_TRUST_PROXY',
  'SYNAPSTOR_TLS_CERT',
  'SYNAPSTOR_TLS_KEY',
  'SYNAPSTOR_TLS_CLIENT_CA',
  'SYNAPSTOR_TLS_CLIENT_CN',
  'SYNAPSTOR_ALLOW_INSECURE_HTTP',
  'SYNAPSTOR_EXPOSE',
  'SYNAPSTOR_OAUTH_ENABLED',
  'SYNAPSTOR_OAUTH_REDIRECT_HOSTS',
  'SYNAPSTOR_OAUTH_ALLOW_LOOPBACK',
  'SYNAPSTOR_OAUTH_ACCESS_TOKEN_TTL_SEC',
  'SYNAPSTOR_OAUTH_REFRESH_TOKEN_TTL_SEC',
  'SYNAPSTOR_SESSION_MAX_AGE_DAYS',
  'SYNAPSTOR_MIRROR',
  'SYNAPSTOR_PROJECT_AUTO_CREATE',
  'SYNAPSTOR_MANUAL_SYNC',
  'SYNAPSTOR_LINK_CARDS',
  'SYNAPSTOR_LINK_CARDS_DENY_HOSTS',
  'SYNAPSTOR_RULES_REF',
  'SYNAPSTOR_MCP_TEXT_ONLY',
  'SYNAPSTOR_FILE_MAX_MB',
  'SYNAPSTOR_FILES_QUOTA_MB',
  'SYNAPSTOR_FILES_MIN_FREE_MB',
  'SYNAPSTOR_FILES_ALLOW_DOWNLOADS',
  'SYNAPSTOR_LOG_LEVEL',
  'SYNAPSTOR_DOWNLOAD_PASSWORD',
  'SYNAPSTOR_DOWNLOAD_GIT_DIR',
  'SYNAPSTOR_DOWNLOAD_REF',
  'SYNAPSTOR_EMBED_URL',
  'SYNAPSTOR_EMBED_MODEL',
  'SYNAPSTOR_EMBED_API_KEY',
  'SYNAPSTOR_EMBED_ALLOW_REMOTE',
  'SYNAPSTOR_EMBED_EXCLUDE_PATHS',
  'SYNAPSTOR_EMBED_EXCLUDE_TAGS',
  'SYNAPSTOR_EMBED_MAX_CHARS',
  'SYNAPSTOR_EMBED_DOC_PREFIX',
  'SYNAPSTOR_EMBED_QUERY_PREFIX',
  'SYNAPSTOR_FORGES_FILE',
  'SYNAPSTOR_FORGE_POLL_MINUTES',
] as const

/** 最長の寿命の上限（日）。10 年。これより長いなら 0（上限なし）と同じなので、桁の打ち間違いとみなす。 */
const SESSION_MAX_AGE_DAYS_LIMIT = 3650

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * 設定に環境変数を重ねる。元の config は変えずに新しいオブジェクトを返す。
 * T を受けるのは、config.ts に OAuth の項目が足された版の ResolvedConfig もそのまま通すため。
 */
export function applyEnvOverrides<T extends ResolvedConfig>(config: T, env: Env = process.env): T & EnvConfigExtras {
  const get = (name: (typeof CONFIG_ENV_NAMES)[number]) => {
    const value = env[name]?.trim()
    return value ? value : undefined
  }
  const out: T & EnvConfigExtras = { ...config }

  const humanName = get('SYNAPSTOR_HUMAN_NAME')
  if (humanName !== undefined) {
    if (!ACTOR_PATTERN.test(`human:${humanName}`)) {
      throw new ConfigError(`SYNAPSTOR_HUMAN_NAME「${humanName}」は使えません。小文字英数と . _ - で書いてください（例: synaps）`)
    }
    out.humanName = humanName
  }

  const host = get('SYNAPSTOR_HOST')
  if (host !== undefined) out.host = host
  const publishedHost = get('SYNAPSTOR_PUBLISHED_HOST')
  if (publishedHost !== undefined) out.publishedHost = publishedHost

  const port = get('SYNAPSTOR_PORT')
  if (port !== undefined) {
    const n = Number(port)
    if (!/^\d+$/.test(port) || !Number.isInteger(n) || n < 1 || n > 65535) {
      throw new ConfigError(`SYNAPSTOR_PORT は 1〜65535 の整数にしてください（今の値: ${port}）`)
    }
    out.port = n
  }

  const allowedHosts = new Set(config.allowedHosts)
  for (const h of splitList(get('SYNAPSTOR_ALLOWED_HOSTS'))) {
    if (/[\s/]/.test(h)) throw new ConfigError(`SYNAPSTOR_ALLOWED_HOSTS にはホスト名だけを書いてください（URL やパスは不可）: ${h}`)
    allowedHosts.add(h)
  }

  const publicUrl = get('SYNAPSTOR_PUBLIC_URL')
  if (publicUrl !== undefined) {
    const url = parseHttpUrl('SYNAPSTOR_PUBLIC_URL', publicUrl)
    // 公開 URL は TLS 終端（リバースプロキシ）の外側の URL。http を許すと Cookie と
    // OAuth のコードが平文で流れるので、手元で試すループバックと、SYNAPSTOR_ALLOW_INSECURE_HTTP を
    // 明示した閉じたネットワーク（インターネットに出さない LAN・検証環境）だけを例外にする
    const insecureOptIn = parseBool('SYNAPSTOR_ALLOW_INSECURE_HTTP', get('SYNAPSTOR_ALLOW_INSECURE_HTTP') ?? 'off')
    if (url.protocol !== 'https:' && !LOOPBACK.has(url.hostname) && !insecureOptIn) {
      throw new ConfigError(
        `SYNAPSTOR_PUBLIC_URL は https:// で始めてください: ${publicUrl}（インターネットに出さない閉じたネットワークで http を使うなら SYNAPSTOR_ALLOW_INSECURE_HTTP=on も設定します）`,
      )
    }
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new ConfigError(`SYNAPSTOR_PUBLIC_URL にはパスやクエリを付けないでください（サブパス配信には対応していません）: ${publicUrl}`)
    }
    out.publicUrl = url.origin
    // 公開 URL のホスト名で届く要求を Host 検査（guard.ts）で落とさないよう、許可リストにも足す。
    // 同じ値を 2 か所に書かせると、片方だけ直して 403 になる事故が起きるため
    allowedHosts.add(url.hostname)
  }
  out.allowedHosts = [...allowedHosts]

  const trustProxy = get('SYNAPSTOR_TRUST_PROXY')
  if (trustProxy !== undefined) {
    const list = splitList(trustProxy)
    for (const entry of list) {
      // 範囲（CIDR）は受けない。信じる相手を広げすぎる書き間違いを避けるため、プロキシの IP を 1 つずつ書く
      if (isIP(entry) === 0) throw new ConfigError(`SYNAPSTOR_TRUST_PROXY はプロキシの IP アドレスのカンマ区切りにしてください（範囲指定は使えません。例: 203.0.113.10）: ${entry}`)
    }
    out.trustProxy = list
  }
  const effectiveTrust = out.trustProxy ?? config.trustProxy ?? []
  const effectiveUrl = out.publicUrl ?? config.publicUrl
  if (typeof effectiveUrl === 'string' && effectiveUrl.startsWith('http:') && !LOOPBACK.has(new URL(effectiveUrl).hostname) && effectiveTrust.length > 0) {
    // 前にリバースプロキシがあるなら外に出している。http の公開 URL（閉じたネットワーク向け、関所なし）とは両立しない
    throw new ConfigError('http の SYNAPSTOR_PUBLIC_URL（閉じたネットワーク向け）と SYNAPSTOR_TRUST_PROXY（リバースプロキシ）は一緒に使えません。プロキシで TLS を終端しているなら SYNAPSTOR_PUBLIC_URL を https にしてください')
  }

  const insecure = get('SYNAPSTOR_ALLOW_INSECURE_HTTP')
  if (insecure !== undefined) out.allowInsecureHttp = parseBool('SYNAPSTOR_ALLOW_INSECURE_HTTP', insecure)

  const expose = get('SYNAPSTOR_EXPOSE')
  if (expose !== undefined) {
    // 書き損じを all（広い方）に倒すと、閉じたつもりで Web を外に出してしまう。黙って既定に戻さず止める
    if (!EXPOSE_MODES.includes(expose as ExposeMode)) throw new ConfigError(`SYNAPSTOR_EXPOSE は all か connector にしてください: ${expose}`)
    out.expose = expose as ExposeMode
  }

  const tlsCert = get('SYNAPSTOR_TLS_CERT')
  const tlsKey = get('SYNAPSTOR_TLS_KEY')
  const tlsClientCa = get('SYNAPSTOR_TLS_CLIENT_CA')
  if (tlsCert !== undefined || tlsKey !== undefined || tlsClientCa !== undefined) {
    if (tlsCert === undefined || tlsKey === undefined) {
      // 片方だけだと平文で起動してしまう。TLS のつもりで平文が外に出るのが一番まずいので止める
      throw new ConfigError('SYNAPSTOR_TLS_CERT と SYNAPSTOR_TLS_KEY は両方そろえて設定してください（SYNAPSTOR_TLS_CLIENT_CA を使うときも）')
    }
    for (const [name, path] of [
      ['SYNAPSTOR_TLS_CERT', tlsCert],
      ['SYNAPSTOR_TLS_KEY', tlsKey],
      ['SYNAPSTOR_TLS_CLIENT_CA', tlsClientCa],
    ] as const) {
      if (path === undefined) continue
      if (/-----BEGIN/.test(path)) throw new ConfigError(`${name} には PEM の中身ではなくファイルのパスを書いてください（例: /tls/server.crt）`)
      if (!canRead(path)) throw new ConfigError(`${name} のファイルを読めません: ${path}（コンテナでは UID 10001 が読めるようにしてください）`)
    }
    const clientCns = splitList(get('SYNAPSTOR_TLS_CLIENT_CN') ?? '')
    if (clientCns.length > 0 && tlsClientCa === undefined) {
      // CN だけ書いて CA を忘れると、クライアント証明書をまったく見ないまま起動してしまう
      throw new ConfigError('SYNAPSTOR_TLS_CLIENT_CN を使うときは SYNAPSTOR_TLS_CLIENT_CA も設定してください')
    }
    out.tls = {
      certPath: tlsCert,
      keyPath: tlsKey,
      ...(tlsClientCa !== undefined ? { clientCaPath: tlsClientCa } : {}),
      ...(clientCns.length > 0 ? { clientCns } : {}),
    }
  }

  const oauth = { ...config.oauth }
  const oauthEnabled = get('SYNAPSTOR_OAUTH_ENABLED')
  if (oauthEnabled !== undefined) {
    oauth.enabled = parseBool('SYNAPSTOR_OAUTH_ENABLED', oauthEnabled)
    oauth.enabledByDefault = false
  } else if (oauth.enabledByDefault) {
    // 有効かどうかを書いていなければ、https（か手元のループバック）の公開 URL があるときに有効。
    // 閉じたネットワークの http では切る（MCP の認可と claude.ai は平文の http を受けない）
    const pu = out.publicUrl
    oauth.enabled = typeof pu === 'string' && (pu.startsWith('https:') || LOOPBACK.has(new URL(pu).hostname))
  }
  const redirectHosts = get('SYNAPSTOR_OAUTH_REDIRECT_HOSTS')
  if (redirectHosts !== undefined) oauth.trustedRedirectHosts = checkRedirectHosts(splitList(redirectHosts))
  const loopback = get('SYNAPSTOR_OAUTH_ALLOW_LOOPBACK')
  if (loopback !== undefined) oauth.allowLoopbackRedirects = parseBool('SYNAPSTOR_OAUTH_ALLOW_LOOPBACK', loopback)
  for (const [name, key] of [
    ['SYNAPSTOR_OAUTH_ACCESS_TOKEN_TTL_SEC', 'accessTokenTtlSec'],
    ['SYNAPSTOR_OAUTH_REFRESH_TOKEN_TTL_SEC', 'refreshTokenTtlSec'],
  ] as const) {
    const value = get(name)
    if (value === undefined) continue
    if (!/^\d+$/.test(value)) throw new ConfigError(`${name} は 60 以上の整数（秒）にしてください: ${value}`)
    oauth[key] = checkSeconds(name, Number(value))
  }
  out.oauth = oauth
  if (oauth.enabled && !out.publicUrl) {
    // OAuth の発行者（issuer）と各エンドポイントは公開 URL から組み立てるので、無いと Claude が辿れない
    throw new ConfigError('SYNAPSTOR_OAUTH_ENABLED を on にするときは SYNAPSTOR_PUBLIC_URL（https）も設定してください')
  }

  const mirror = get('SYNAPSTOR_MIRROR')
  if (mirror !== undefined) out.mirror = { ...config.mirror, enabled: parseBool('SYNAPSTOR_MIRROR', mirror) }

  const autoCreate = get('SYNAPSTOR_PROJECT_AUTO_CREATE')
  if (autoCreate !== undefined) out.projects = { autoCreate: parseBool('SYNAPSTOR_PROJECT_AUTO_CREATE', autoCreate) }
  const manualSync = get('SYNAPSTOR_MANUAL_SYNC')
  if (manualSync !== undefined) out.manualSync = parseBool('SYNAPSTOR_MANUAL_SYNC', manualSync)
  // 不正な値は起動を止めずに無視して警告する（規約の入口は無くても使える補助で、書き損じで serve を落とさない）ので、ここでは検査しない
  const rulesRef = get('SYNAPSTOR_RULES_REF')
  if (rulesRef !== undefined) out.rulesRef = rulesRef
  const mcpTextOnly = get('SYNAPSTOR_MCP_TEXT_ONLY')
  if (mcpTextOnly !== undefined) out.mcpTextOnly = parseBool('SYNAPSTOR_MCP_TEXT_ONLY', mcpTextOnly)
  // リンクカード（decisions §48）。取りに行かない名前は、自分の公開名（publicUrl）に加えて VPS・自宅の DDNS などを並べる
  const linkCards = get('SYNAPSTOR_LINK_CARDS')
  const denyHosts = get('SYNAPSTOR_LINK_CARDS_DENY_HOSTS')
  if (linkCards !== undefined || denyHosts !== undefined) {
    out.linkCards = {
      enabled: linkCards === undefined ? true : parseBool('SYNAPSTOR_LINK_CARDS', linkCards),
      denyHosts: (denyHosts ?? '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => h !== ''),
    }
  }

  // 添付ファイル（decisions §22）。compose の既定（512MB のメモリ・同じボリュームの DB）に合わせて控えめにしている
  const files = { ...config.files }
  for (const [name, key] of [
    ['SYNAPSTOR_FILE_MAX_MB', 'maxBytes'],
    ['SYNAPSTOR_FILES_QUOTA_MB', 'quotaBytes'],
    ['SYNAPSTOR_FILES_MIN_FREE_MB', 'minFreeBytes'],
  ] as const) {
    const value = get(name)
    if (value === undefined) continue
    if (!/^\d+(?:\.\d+)?$/.test(value)) throw new ConfigError(`${name} は 1 以上の数（MB）にしてください: ${value}`)
    files[key] = megabytes(name, Number(value))
  }
  const allowDownloads = get('SYNAPSTOR_FILES_ALLOW_DOWNLOADS')
  if (allowDownloads !== undefined) files.allowDownloads = parseBool('SYNAPSTOR_FILES_ALLOW_DOWNLOADS', allowDownloads)
  out.files = files

  const sessionMaxAgeDays = get('SYNAPSTOR_SESSION_MAX_AGE_DAYS')
  if (sessionMaxAgeDays !== undefined) {
    // 0 は「上限なし」の明示の指定。負の数・小数・単位付き（30d）は書き損じなので止める（黙って上限なしにしない）
    if (!/^\d+$/.test(sessionMaxAgeDays) || Number(sessionMaxAgeDays) > SESSION_MAX_AGE_DAYS_LIMIT) {
      throw new ConfigError(
        `SYNAPSTOR_SESSION_MAX_AGE_DAYS は 0〜${SESSION_MAX_AGE_DAYS_LIMIT} の整数（日）にしてください。0 で上限なし（今の値: ${sessionMaxAgeDays}）`,
      )
    }
    out.sessionMaxAgeDays = Number(sessionMaxAgeDays)
  }

  const logLevel = get('SYNAPSTOR_LOG_LEVEL')
  if (logLevel !== undefined) {
    if (logLevel !== 'info' && logLevel !== 'debug') throw new ConfigError(`SYNAPSTOR_LOG_LEVEL は info か debug にしてください: ${logLevel}`)
    out.logLevel = logLevel
  }

  const downloadPassword = get('SYNAPSTOR_DOWNLOAD_PASSWORD')
  if (downloadPassword !== undefined) {
    // ログインと違ってパスキーで守られない入口なので、短いパスワードは起動の時点で断る
    if (downloadPassword.length < DOWNLOAD_PASSWORD_MIN_LENGTH) {
      throw new ConfigError(`SYNAPSTOR_DOWNLOAD_PASSWORD は ${DOWNLOAD_PASSWORD_MIN_LENGTH} 文字以上にしてください（例: openssl rand -base64 18 で作る）`)
    }
    // コンテナの外（リポジトリを clone して serve している）なら、このリポジトリ自身の .git を既定にする
    // 読めるかどうかは起動を止めずに mountDownload が警告する。/download は付け足しの機能で、.git の権限は
    // デプロイの道具が更新のたびに作り直しうるため、それでナレッジ全体が
    // 止まらないようにする（読めない間の /download は「ソースの置き場を読めません」を出し、ZIP は配らない）
    const gitDir = get('SYNAPSTOR_DOWNLOAD_GIT_DIR') ?? fileURLToPath(new URL('../../../.git', import.meta.url))
    const ref = get('SYNAPSTOR_DOWNLOAD_REF')
    if (ref !== undefined && !DOWNLOAD_REF_PATTERN.test(ref)) {
      throw new ConfigError(`SYNAPSTOR_DOWNLOAD_REF にはブランチかタグの名前を書いてください（英数と . _ / -）: ${ref}`)
    }
    out.download = { password: downloadPassword, gitDir, ...(ref !== undefined ? { ref } : {}) }
  }

  const embedUrl = get('SYNAPSTOR_EMBED_URL')
  if (embedUrl !== undefined) {
    const model = get('SYNAPSTOR_EMBED_MODEL')
    if (model === undefined) throw new ConfigError('SYNAPSTOR_EMBED_URL を使うには SYNAPSTOR_EMBED_MODEL（例: bge-m3）も書いてください')
    const allowRemote = parseBool('SYNAPSTOR_EMBED_ALLOW_REMOTE', get('SYNAPSTOR_EMBED_ALLOW_REMOTE') ?? 'off')
    try {
      checkEmbeddingUrl(embedUrl, allowRemote)
    } catch (error) {
      throw new ConfigError(error instanceof Error ? error.message : String(error))
    }
    const maxChars = get('SYNAPSTOR_EMBED_MAX_CHARS')
    const max = maxChars === undefined ? 4000 : Number(maxChars)
    if (!Number.isInteger(max) || max < 200 || max > 32000) throw new ConfigError('SYNAPSTOR_EMBED_MAX_CHARS は 200〜32000 の整数にしてください')
    const prefix = (name: 'SYNAPSTOR_EMBED_DOC_PREFIX' | 'SYNAPSTOR_EMBED_QUERY_PREFIX') => {
      // env の値は前後の空白を落とすので、`passage:` のように書いてもらい、区切りの空白はこちらで足す
      const value = get(name)
      return value === undefined ? undefined : `${value} `
    }
    const apiKey = get('SYNAPSTOR_EMBED_API_KEY')
    const documentPrefix = prefix('SYNAPSTOR_EMBED_DOC_PREFIX')
    const queryPrefix = prefix('SYNAPSTOR_EMBED_QUERY_PREFIX')
    out.embedding = {
      url: embedUrl,
      model,
      allowRemote,
      excludePaths: splitList(get('SYNAPSTOR_EMBED_EXCLUDE_PATHS') ?? ''),
      excludeTags: get('SYNAPSTOR_EMBED_EXCLUDE_TAGS') === undefined ? ['sec:private'] : splitList(get('SYNAPSTOR_EMBED_EXCLUDE_TAGS') ?? ''),
      maxChars: max,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(documentPrefix !== undefined ? { documentPrefix } : {}),
      ...(queryPrefix !== undefined ? { queryPrefix } : {}),
    }
  }

  const forgesFile = get('SYNAPSTOR_FORGES_FILE')
  if (forgesFile !== undefined) {
    if (forgesFile.trimStart().startsWith('[')) throw new ConfigError('SYNAPSTOR_FORGES_FILE には JSON の中身ではなくファイルのパスを書いてください（例: /run/secrets/synapstor_forges）')
    let text: string
    try {
      text = readFileSync(forgesFile, 'utf8')
    } catch {
      throw new ConfigError(`SYNAPSTOR_FORGES_FILE のファイルを読めません: ${forgesFile}（コンテナでは UID 10001 が読めるようにしてください）`)
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      // 位置などを含む JSON.parse の文面は、トークンの一部を写しうるので出さない
      throw new ConfigError(`SYNAPSTOR_FORGES_FILE が JSON として読めません: ${forgesFile}`)
    }
    let configs: ForgeConfig[]
    try {
      configs = parseForgeConfigs(json)
    } catch (error) {
      throw new ConfigError(`SYNAPSTOR_FORGES_FILE: ${error instanceof ForgeConfigError ? error.message : '設定を読めません'}`)
    }
    const poll = get('SYNAPSTOR_FORGE_POLL_MINUTES')
    const pollMinutes = poll === undefined ? 10 : Number(poll)
    // 短すぎるとフォージのレート制限を食い、長すぎると写しが古いままになる
    if (!/^\d+$/.test(poll ?? '10') || pollMinutes < 2 || pollMinutes > 1440) throw new ConfigError(`SYNAPSTOR_FORGE_POLL_MINUTES は 2〜1440 の整数（分）にしてください: ${poll}`)
    out.forges = { configs, pollMinutes }
  } else if (get('SYNAPSTOR_FORGE_POLL_MINUTES') !== undefined) {
    throw new ConfigError('SYNAPSTOR_FORGE_POLL_MINUTES を使うには SYNAPSTOR_FORGES_FILE も設定してください')
  }

  return out
}

function canRead(path: string): boolean {
  try {
    accessSync(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

function splitList(value: string | undefined): string[] {
  if (value === undefined) return []
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

function parseBool(name: string, value: string): boolean {
  const v = value.toLowerCase()
  if (['1', 'true', 'on', 'yes'].includes(v)) return true
  if (['0', 'false', 'off', 'no'].includes(v)) return false
  throw new ConfigError(`${name} は on か off にしてください（true / false、1 / 0 も可）: ${value}`)
}

function parseHttpUrl(name: string, value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ConfigError(`${name} が URL として読めません: ${value}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError(`${name} は http(s):// の URL にしてください: ${value}`)
  if (url.username || url.password) throw new ConfigError(`${name} に認証情報（user:pass@）を入れないでください`)
  return url
}
