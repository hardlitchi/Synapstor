import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { pathToFileURL } from 'node:url'
import type { SynapstorPlugin } from '@synapstor/core'
import { ACTOR_PATTERN, LIMITS } from '@synapstor/shared'

/**
 * =============================================================================
 * 設定（synapstor.config.json）
 * =============================================================================
 * decisions §15 は `synapstor.config.ts` を想定しているが、Phase 1 は JSON にした。
 * .ts を読むには tsx などのローダーを serve の実行時に抱える必要があり、CLI を npx で
 * 起動したときに壊れやすいため。プラグインはモジュールの指定子（相対パスかパッケージ名）を
 * 列挙し、起動時に import する。信頼済みのものだけを書く前提で、隔離はしない（Phase 3）。
 *
 * 読み込み（ファイル → ResolvedConfig）をここに置くのは、serve（server）と CLI の
 * どちらからも同じ規則でパスを解決するため。
 */

export const CONFIG_FILE_NAME = 'synapstor.config.json'
export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 7777
export const DEFAULT_DB_PATH = '.synapstor/synapstor.db'
export const DEFAULT_MIRROR_DIR = 'mirror'

/** ファイルに書く形。パスは設定ファイルのディレクトリからの相対で書いてよい。 */
export interface SynapstorConfigFile {
  /** SQLite のパス。 */
  db?: string
  /** Web の Cookie セッションに付ける人の名前（`human:<humanName>`）。 */
  humanName: string
  server?: {
    host?: string
    port?: number
    /**
     * Host / Origin として受け付ける追加のホスト名（例: Tailscale の IP や MagicDNS 名）。
     * 127.0.0.1 / localhost / ::1 と、待ち受けているホスト名は常に許可する。
     */
    allowedHosts?: string[]
  }
  mirror?: {
    enabled?: boolean
    dir?: string
    includeDrafts?: boolean
  }
  /**
   * 添付ファイル（decisions §22）。dir の既定は DB と同じディレクトリの `files/`（バックアップ・ボリュームを一緒にするため）。
   * 大きさは MB。環境変数 SYNAPSTOR_FILE_MAX_MB / SYNAPSTOR_FILES_QUOTA_MB / SYNAPSTOR_FILES_MIN_FREE_MB /
   * SYNAPSTOR_FILES_ALLOW_DOWNLOADS が優先。
   */
  files?: {
    dir?: string
    maxMb?: number
    quotaMb?: number
    minFreeMb?: number
    allowDownloads?: boolean
  }
  /** 信頼済みプラグインのモジュール指定子。 */
  plugins?: string[]
  projects?: {
    /**
     * report_status の project（git の remote）が既存の project / app の repos・タグ・パスに当たらないとき、
     * project ノードを下書きで自動作成するか。既定 false（作らずに候補を返す）。
     * 環境変数 SYNAPSTOR_PROJECT_AUTO_CREATE が優先。
     */
    autoCreate?: boolean
  }
  /**
   * 外から見える origin（例 `https://synapstor.example.com`）。TLS を終端するリバースプロキシの外側の URL。
   * OAuth の issuer / resource、ログイン URL、Cookie の Secure の判断はすべてこれから作り、
   * リクエストのヘッダ（Host・X-Forwarded-*）からは作らない（偽られても URL が変わらないように）。
   * 環境変数 SYNAPSTOR_PUBLIC_URL が優先。
   */
  publicUrl?: string
  /**
   * 信頼するリバースプロキシの IP（例 `["10.0.0.5"]`。範囲指定は持たない）。直接の接続元がこれに
   * 含まれるときだけ X-Forwarded-For を読み、ログとレート制限の IP に使う。URL は作らない。既定は空（どれも信じない）。
   * 環境変数 SYNAPSTOR_TRUST_PROXY（カンマ区切り）が優先。
   */
  trustProxy?: string[]
  /**
   * ループバック以外で待ち受けるのに publicUrl が https でなくても起動する（Tailscale など、経路が
   * 暗号化済みの VPN の内側だけで使うとき）。環境変数 SYNAPSTOR_ALLOW_INSECURE_HTTP=1 でも有効。
   */
  allowInsecureHttp?: boolean
  /**
   * 外（ループバック以外）に何を見せるか。`all`（既定）は Web・/api も出す（パスキーが 1 つ以上あるときだけ）、
   * `connector` は /mcp と OAuth（同意画面）だけ。publicUrl があるときだけ効く。環境変数 SYNAPSTOR_EXPOSE が優先。
   */
  expose?: ExposeMode
  /** MCP の OAuth（Claude のカスタムコネクタなど）。publicUrl があれば既定で有効。 */
  oauth?: {
    /** 環境変数 SYNAPSTOR_OAUTH_ENABLED。 */
    enabled?: boolean
    /**
     * 動的登録で受け付ける redirect_uri のホスト名（https のみ、完全一致）。
     * 既定は claude.ai / claude.com と Gemini の公式リダイレクトホスト（DEFAULT_OAUTH_REDIRECT_HOSTS）。
     * 環境変数 SYNAPSTOR_OAUTH_REDIRECT_HOSTS（カンマ区切り）。
     */
    trustedRedirectHosts?: string[]
    /**
     * http://127.0.0.1 / localhost の任意のポートへの redirect_uri を許す（Claude Code などのネイティブクライアント用、RFC 8252）。
     * 同じ端末の任意のプロセスがそのポートで待てるので、同意画面で警告を出す。既定は有効。
     * 環境変数 SYNAPSTOR_OAUTH_ALLOW_LOOPBACK=0 で止める。
     */
    allowLoopbackRedirects?: boolean
    accessTokenTtlSec?: number
    /** リフレッシュトークンの寿命（使うたびに延びる）。 */
    refreshTokenTtlSec?: number
    /** 同意 1 回から続くトークン系列の絶対寿命。延長はこれを超えない。 */
    maxGrantLifetimeSec?: number
  }
}

/** 外に見せる範囲（decisions §14）。 */
export type ExposeMode = 'all' | 'connector'
export const EXPOSE_MODES: readonly ExposeMode[] = ['all', 'connector']

/**
 * カスタムコネクタ（Claude・Gemini）が redirect_uri に使うホストの既定リスト。
 * Gemini は DCR 1 回で本番・sandbox・test の 3 ホスト（各 /r/・/a/ の計 6 URI）をまとめて送るため、
 * 3 ホストすべてを既定で受ける必要がある。vertexaisearch.cloud.google.com は Gemini Enterprise / Team 向け。
 */
export const DEFAULT_OAUTH_REDIRECT_HOSTS = [
  'claude.ai',
  'claude.com',
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
  'vertexaisearch.cloud.google.com',
]

export interface ResolvedOAuthConfig {
  enabled: boolean
  /** 設定ファイルで enabled を書いていない（publicUrl の有無で決める）。環境変数で publicUrl が足されたときに使う。 */
  enabledByDefault: boolean
  trustedRedirectHosts: string[]
  allowLoopbackRedirects: boolean
  accessTokenTtlSec: number
  refreshTokenTtlSec: number
  maxGrantLifetimeSec: number
}

/** 読み込み後の形。パスはすべて絶対パス。 */
export interface ResolvedConfig {
  /** 設定ファイルのあるディレクトリ（プロジェクトの根）。 */
  rootDir: string
  configPath: string | null
  dbPath: string
  humanName: string
  host: string
  port: number
  allowedHosts: string[]
  mirror: { enabled: boolean; dir: string; includeDrafts: boolean }
  files: ResolvedFilesConfig
  plugins: string[]
  projects: { autoCreate: boolean }
  /** 末尾の `/` なしの origin。 */
  publicUrl?: string
  trustProxy: string[]
  allowInsecureHttp: boolean
  expose: ExposeMode
  oauth: ResolvedOAuthConfig
}

export interface ResolvedFilesConfig {
  dir: string
  maxBytes: number
  quotaBytes: number
  minFreeBytes: number
  allowDownloads: boolean
}

const MB = 1024 * 1024

/** MB の設定値を確かめてバイトにする。0 や負の値は「受けない」ではなく設定の誤りとして止める。 */
export function megabytes(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new ConfigError(`${name} は 1 以上の数（MB）にしてください`)
  return Math.floor(value * MB)
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
}

/** cwd から親へ向かって設定ファイルを探す。git と同じく、サブディレクトリからでも使えるように。 */
export function findConfigFile(startDir: string = process.cwd()): string | null {
  let dir = resolve(startDir)
  for (;;) {
    const candidate = join(dir, CONFIG_FILE_NAME)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

export function loadConfigFile(configPath: string): ResolvedConfig {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (error) {
    throw new ConfigError(`${configPath} を読めません: ${(error as Error).message}`)
  }
  return resolveConfig(raw as SynapstorConfigFile, dirname(resolve(configPath)), resolve(configPath))
}

/**
 * ファイルの中身を検査して絶対パスに直す。zod を使わず手で見るのは、エラー文を
 * 「どのキーをどう直せばよいか」の日本語にしたいのと、項目が少ないため。
 */
export function resolveConfig(
  file: SynapstorConfigFile,
  rootDir: string,
  configPath: string | null = null,
): ResolvedConfig {
  if (typeof file !== 'object' || file === null) throw new ConfigError('設定はオブジェクトにしてください')
  const humanName = file.humanName
  if (typeof humanName !== 'string' || !ACTOR_PATTERN.test(`human:${humanName}`)) {
    throw new ConfigError('humanName は小文字英数と . _ - で書いてください（例: "synaps"）')
  }
  const port = file.server?.port ?? DEFAULT_PORT
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('server.port は 0〜65535 の整数にしてください')
  const allowedHosts = file.server?.allowedHosts ?? []
  if (!Array.isArray(allowedHosts) || allowedHosts.some((h) => typeof h !== 'string')) {
    throw new ConfigError('server.allowedHosts は文字列の配列にしてください')
  }
  const plugins = file.plugins ?? []
  if (!Array.isArray(plugins) || plugins.some((p) => typeof p !== 'string')) throw new ConfigError('plugins は文字列の配列にしてください')
  const abs = (path: string) => (isAbsolute(path) ? path : resolve(rootDir, path))
  return {
    rootDir,
    configPath,
    dbPath: abs(file.db ?? DEFAULT_DB_PATH),
    humanName,
    host: file.server?.host ?? DEFAULT_HOST,
    port,
    allowedHosts,
    mirror: {
      enabled: file.mirror?.enabled ?? true,
      dir: abs(file.mirror?.dir ?? DEFAULT_MIRROR_DIR),
      includeDrafts: file.mirror?.includeDrafts ?? true,
    },
    files: {
      dir: abs(file.files?.dir ?? join(dirname(file.db ?? DEFAULT_DB_PATH), 'files')),
      maxBytes: file.files?.maxMb !== undefined ? megabytes('files.maxMb', file.files.maxMb) : LIMITS.fileMaxBytesDefault,
      quotaBytes: file.files?.quotaMb !== undefined ? megabytes('files.quotaMb', file.files.quotaMb) : LIMITS.filesQuotaBytesDefault,
      minFreeBytes: file.files?.minFreeMb !== undefined ? megabytes('files.minFreeMb', file.files.minFreeMb) : LIMITS.filesMinFreeBytesDefault,
      allowDownloads: file.files?.allowDownloads ?? true,
    },
    plugins,
    projects: { autoCreate: file.projects?.autoCreate === true },
    ...resolveExposure(file),
  }
}

/**
 * 外に出すための設定（publicUrl・プロキシ・OAuth）を設定ファイルから読む。環境変数（SYNAPSTOR_PUBLIC_URL など）は
 * config-env.ts の applyEnvOverrides がこの後に重ねる（環境変数を読む場所を 1 か所にするため）。
 */
export function resolveExposure(
  file: Pick<SynapstorConfigFile, 'publicUrl' | 'trustProxy' | 'allowInsecureHttp' | 'expose' | 'oauth'>,
): Pick<ResolvedConfig, 'publicUrl' | 'trustProxy' | 'allowInsecureHttp' | 'expose' | 'oauth'> {
  const publicUrl = normalizePublicUrl(file.publicUrl, file.allowInsecureHttp ?? false)
  const trustProxy = file.trustProxy ?? []
  if (publicUrl?.startsWith('http:') && !LOOPBACK_NAMES.has(new URL(publicUrl).hostname) && Array.isArray(trustProxy) && trustProxy.length > 0) {
    // 前にリバースプロキシがあるなら外に出している。http の公開 URL（閉じたネットワーク向け、関所なし）とは両立しない
    throw new ConfigError('http の publicUrl（閉じたネットワーク向け）と trustProxy（リバースプロキシ）は一緒に使えません。プロキシで TLS を終端しているなら publicUrl を https にしてください')
  }
  if (!Array.isArray(trustProxy) || trustProxy.some((p) => typeof p !== 'string' || isIP(p.trim()) === 0)) {
    throw new ConfigError('trustProxy はプロキシの IP アドレスの配列にしてください（範囲指定は使えません）')
  }
  const o = file.oauth ?? {}
  // OAuth は https（か手元のループバック）の publicUrl だけ。閉じたネットワークの http では既定で切り、明示されたら止める
  const oauthCapable = publicUrl !== undefined && (publicUrl.startsWith('https:') || LOOPBACK_NAMES.has(new URL(publicUrl).hostname))
  const enabled = o.enabled ?? oauthCapable
  if (enabled && !publicUrl) {
    throw new ConfigError('OAuth を有効にするには publicUrl（SYNAPSTOR_PUBLIC_URL）が要ります。issuer と resource をそこから作るためです')
  }
  if (enabled && !oauthCapable) {
    throw new ConfigError('OAuth には https の publicUrl が要ります（MCP の認可と claude.ai は平文の http を受けません）。閉じたネットワークではエージェントのトークンを使ってください')
  }
  const trustedRedirectHosts = checkRedirectHosts(o.trustedRedirectHosts ?? DEFAULT_OAUTH_REDIRECT_HOSTS)
  const expose = file.expose ?? 'all'
  if (!EXPOSE_MODES.includes(expose)) throw new ConfigError(`expose は all か connector にしてください: ${String(expose)}`)
  return {
    publicUrl,
    trustProxy: trustProxy.map((p) => p.trim()),
    allowInsecureHttp: file.allowInsecureHttp ?? false,
    expose,
    oauth: {
      enabled,
      enabledByDefault: o.enabled === undefined,
      trustedRedirectHosts,
      allowLoopbackRedirects: o.allowLoopbackRedirects ?? true,
      accessTokenTtlSec: checkSeconds('oauth.accessTokenTtlSec', o.accessTokenTtlSec ?? 3600),
      refreshTokenTtlSec: checkSeconds('oauth.refreshTokenTtlSec', o.refreshTokenTtlSec ?? 30 * 24 * 3600),
      maxGrantLifetimeSec: checkSeconds('oauth.maxGrantLifetimeSec', o.maxGrantLifetimeSec ?? 90 * 24 * 3600),
    },
  }
}

/** redirect_uri のホスト名の許可リスト。ホスト名だけ（scheme・ポート・パスなし）を小文字で。 */
export function checkRedirectHosts(hosts: string[]): string[] {
  if (!Array.isArray(hosts)) throw new ConfigError('oauth.trustedRedirectHosts はホスト名の配列にしてください')
  return hosts.map((raw) => {
    const host = String(raw).trim().toLowerCase()
    if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith('.') || host.includes('..')) {
      throw new ConfigError(`OAuth の戻り先のホスト（oauth.trustedRedirectHosts / SYNAPSTOR_OAUTH_REDIRECT_HOSTS）にはホスト名だけを書いてください（例: claude.ai）: ${raw}`)
    }
    return host
  })
}

export function checkSeconds(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 60) throw new ConfigError(`${name} は 60 以上の整数（秒）にしてください: ${value}`)
  return value
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * publicUrl は origin だけ（パス・クエリなし）。https 以外はループバックだけ許す。平文の http で外に出すと
 * Cookie もトークンも経路上で読めてしまうため（OAuth 2.1 も認可サーバーに TLS を求める）。
 */
export function normalizePublicUrl(value: string | undefined, allowInsecureHttp = false): string | undefined {
  if (value === undefined || value.trim() === '') return undefined
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new ConfigError(`publicUrl「${value}」は URL ではありません（例: https://synapstor.example.com）`)
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.username || url.password) {
    throw new ConfigError(`publicUrl は origin だけにしてください（パスやクエリなし。例: https://synapstor.example.com）: ${value}`)
  }
  // allowInsecureHttp は、インターネットに出さない閉じたネットワーク（LAN・検証環境）で http の URL を使うための明示の許可
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (LOOPBACK_NAMES.has(url.hostname) || allowInsecureHttp))) {
    throw new ConfigError(`publicUrl は https にしてください（http はループバックか、allowInsecureHttp / SYNAPSTOR_ALLOW_INSECURE_HTTP=on の閉じたネットワークだけ）: ${value}`)
  }
  return url.origin
}

/**
 * プラグインを import する。相対パスは設定ファイルからの相対、それ以外はプロジェクトの
 * node_modules から解決する（serve を別のディレクトリから起動しても同じものを読むため）。
 */
export async function loadPlugins(config: Pick<ResolvedConfig, 'plugins' | 'rootDir'>): Promise<SynapstorPlugin[]> {
  const require = createRequire(join(config.rootDir, 'package.json'))
  const plugins: SynapstorPlugin[] = []
  for (const spec of config.plugins) {
    // 相対・絶対パスも require.resolve に通す。ディレクトリ（package.json の main）を指したときに、
    // ESM の import() はディレクトリを読めず ERR_UNSUPPORTED_DIR_IMPORT で落ちるため
    const target = spec.startsWith('.') || isAbsolute(spec) ? resolve(config.rootDir, spec) : spec
    let path: string
    try {
      path = require.resolve(target)
    } catch (error) {
      throw new ConfigError(
        `プラグイン ${spec} が見つかりません（${config.rootDir} から解決）: ${(error as Error).message.split('\n')[0]}。` +
          'パッケージ名ならプロジェクトに npm install し、パスなら synapstor.config.json からの相対で書いてください',
      )
    }
    const mod = (await import(pathToFileURL(path).href)) as { default?: unknown; plugin?: unknown }
    const plugin = (mod.default ?? mod.plugin) as Partial<SynapstorPlugin> | undefined
    if (!plugin || typeof plugin !== 'object' || typeof plugin.name !== 'string' || typeof plugin.setup !== 'function') {
      throw new ConfigError(`プラグイン ${spec} が SynapstorPlugin（name と setup）を default export していません`)
    }
    plugins.push(plugin as SynapstorPlugin)
  }
  return plugins
}
