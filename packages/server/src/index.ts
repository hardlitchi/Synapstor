// @synapstor/server — Hono で /api（REST + SSE）、/mcp（Streamable HTTP）、Web 配信を束ねる。
// 入出力の型は @synapstor/shared の api.ts、一覧は docs/design/api.md。
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { serve } from '@hono/node-server'
import { OpenAICompatibleProvider, openSynapstorCore, type SimilarityOptions, type SqliteRepositories, type SynapstorCore } from '@synapstor/core'
import { normalizeRulesRef } from '@synapstor/mcp'
import { LIMITS } from '@synapstor/shared'
import { createApp, type AppConfig, type SynapstorApp } from './app.js'
import { ConfigError, DEFAULT_HOST, type ResolvedFilesConfig, DEFAULT_PORT, loadPlugins, resolveExposure, type ResolvedConfig } from './config.js'
import type { EmbeddingConfig, ForgesConfig, TlsFiles } from './config-env.js'
import { loadTlsServerOptions, requireClientCert } from './tls.js'

export * from './app.js'
export * from './auth.js'
export * from './config.js'
export * from './config-env.js'
export * from './guard.js'
export { contentDisposition, parseRange } from './files.js'
export { ChangeFeed, type FeedEvent, type FeedListener } from './events.js'
export { MirrorScheduler } from './mirror.js'
export type { CreateMcpServer, McpServerLike } from './mcp-bridge.js'

// 既定の待ち受けは config.ts の DEFAULT_HOST（127.0.0.1）。トークンを持たない LAN 内の他端末から
// 届かないようにするため（スマホからは Tailscale などの VPN 経由、decisions §14）。

export interface StartServerOptions extends Partial<Omit<ResolvedConfig, 'mirror' | 'oauth' | 'files'>> {
  files?: ResolvedConfig['files'] | null
  oauth?: ResolvedConfig['oauth']
  humanName: string
  /** 既に開いた core を使う（テスト用）。省略時は dbPath を開く。 */
  core?: SynapstorCore
  dbPath?: string
  mirror?: AppConfig['mirror']
  webDistDir?: string | null
  /** 起動時の表示先。既定は console.log。 */
  log?: (line: string) => void
  /** 'debug' なら要求ごとに 1 行の記録を出す（リバースプロキシ越しの疎通確認用）。 */
  logLevel?: 'info' | 'debug'
  /** 自分で TLS を終端する（client CA があれば mTLS）。config-env.ts の SYNAPSTOR_TLS_*。 */
  tls?: TlsFiles
  /** 外から見た待ち受けのアドレス（compose の ports のホスト側）。安全確認はこちらで行う。 */
  publishedHost?: string
  /** ソース一式のダウンロード（config-env.ts の SYNAPSTOR_DOWNLOAD_*）。 */
  download?: AppConfig['download']
  /** 内容の近さの埋め込み API（config-env.ts の SYNAPSTOR_EMBED_*）。無ければ字面の近さだけ。 */
  embedding?: EmbeddingConfig
  /** Web のログインの最長の寿命（日）。0 は上限なし、省略は既定（30 日）。config-env.ts の SYNAPSTOR_SESSION_MAX_AGE_DAYS。 */
  sessionMaxAgeDays?: number
  /** フォージの PR / MR と CI の取り込み（config-env.ts の SYNAPSTOR_FORGES_FILE）。 */
  forges?: ForgesConfig
  /** 起動時に製品マニュアルを同梱の版に合わせる（SYNAPSTOR_MANUAL_SYNC、decisions §44）。 */
  manualSync?: boolean
  /** リンクカードの取得（SYNAPSTOR_LINK_CARDS・_DENY_HOSTS、decisions §48）。省略は on。 */
  linkCards?: { enabled: boolean; denyHosts: string[] }
  /** チームの規約への入口の path（SYNAPSTOR_RULES_REF、decisions §49）。不正なら警告して無視する。 */
  rulesRef?: string
  /** MCP の成功した結果から structuredContent を省く（SYNAPSTOR_MCP_TEXT_ONLY、decisions §53）。 */
  mcpTextOnly?: boolean
}

export interface RunningServer extends SynapstorApp {
  core: SynapstorCore
  url: string
  loginUrl: string
  stop(): Promise<void>
}

/** serve の本体。core を開き、HTTP で待ち受け、1 回限りのログイン URL を表示する。 */
export async function startServer(config: StartServerOptions): Promise<RunningServer> {
  const log = config.log ?? ((line: string) => console.log(line))
  let core = config.core
  let pluginNames: string[] = []
  if (!core) {
    if (!config.dbPath) throw new Error('startServer: dbPath か core が必要です')
    mkdirSync(dirname(config.dbPath), { recursive: true })
    const plugins = config.rootDir ? await loadPlugins({ plugins: config.plugins ?? [], rootDir: config.rootDir }) : []
    core = openSynapstorCore(config.dbPath, {
      plugins,
      humanName: config.humanName,
      projectAutoCreate: config.projects?.autoCreate === true,
      ...(config.embedding ? { similarity: similarityOptions(config.embedding) } : {}),
      ...(config.forges ? { forges: config.forges.configs } : {}),
      // 画像の置き場は DB の隣（添付と同じボリューム。作り直せる控えなので、消えてもカードは文字で出る）
      linkCards: { enabled: config.linkCards?.enabled !== false, denyHosts: linkCardDenyHosts(config), imageDir: join(dirname(config.dbPath), 'link-card-images'), videoDir: join(dirname(config.dbPath), 'link-card-videos') },
    })
    pluginNames = plugins.map((plugin) => plugin.name)
  }
  const host = config.host ?? DEFAULT_HOST
  // CLI は設定ファイル + 環境変数（config-env.ts）を読んだ値を渡す。直接呼ばれたとき（テスト）は渡された項目だけで決める
  const exposure = config.oauth
    ? {
        publicUrl: config.publicUrl ?? undefined,
        trustProxy: config.trustProxy ?? [],
        allowInsecureHttp: config.allowInsecureHttp ?? false,
        expose: config.expose ?? 'all',
        oauth: config.oauth,
      }
    : resolveExposure(config)
  // serve 自身が TLS を終端するなら、経路は暗号化されている
  assertSafeBinding(config.publishedHost ?? host, exposure.publicUrl, exposure.allowInsecureHttp || config.tls !== undefined)
  let rulesRef: string | undefined
  if (config.rulesRef !== undefined) {
    rulesRef = normalizeRulesRef(config.rulesRef) ?? undefined
    if (!rulesRef) log('warn: SYNAPSTOR_RULES_REF は無視しました（先頭が / で、空白・制御文字・.. を含まない 64 字以内の path にしてください）')
  }
  const synapstor = createApp({
    core,
    config: {
      humanName: config.humanName,
      host,
      port: config.port ?? DEFAULT_PORT,
      allowedHosts: config.allowedHosts ?? [],
      mirror: config.mirror ?? null,
      webDistDir: config.webDistDir,
      publicUrl: exposure.publicUrl,
      trustProxy: exposure.trustProxy,
      expose: exposure.expose,
      oauth: exposure.oauth,
      auditLog: (line) => log(line),
      download: config.download ?? null,
      ...(rulesRef ? { rulesRef } : {}),
      ...(config.mcpTextOnly ? { mcpTextOnly: true } : {}),
      ...(config.sessionMaxAgeDays !== undefined ? { sessionMaxAgeMs: config.sessionMaxAgeDays * 24 * 60 * 60 * 1000 } : {}),
      // 添付の置き場の既定は DB の隣（同じボリューム・同じバックアップの単位にする）。core だけを渡されたテストでは使わない
      files: config.files ?? (config.dbPath ? defaultFilesConfig(config.dbPath) : null),
    },
  })

  // 0002 より前の DB を開いたときは、本文のリンクの索引（link_targets）が空のまま。
  // そのままだと後から作られたノードへのリンクが被リンクに出ないので、起動時に 1 度だけ作り直す
  const reindexed = core.reindexIfNeeded()
  if (reindexed) log(`索引を作り直しました（${reindexed.nodes} ノード）`)
  // 製品マニュアルは数ノードの書き込みで軽いので、ミラーの同期より前に済ませて、書いた分もミラーに載せる。
  // 失敗しても起動は止めない（マニュアルが古いままでも本体は使えるため）
  if (config.manualSync) {
    try {
      const report = core.syncManual('sync')
      const changed = report.items.filter((item) => item.action === 'created' || item.action === 'updated').length
      const skipped = report.items.filter((item) => item.action === 'customized').length
      log(`マニュアル ${report.version}: 書き込み ${changed}、人が直したので飛ばし ${skipped}（/manual/synapstor/）`)
    } catch (error) {
      log(`warn: マニュアルを合わせられませんでした: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // 起動時に一度そろえておく（serve が止まっていた間に CLI から書かれた分も反映する）
  synapstor.mirror?.syncNow()
  // 期限切れの冪等キーと Web セッションを掃除する。1 日 1 回で足りる
  core.purgeExpired()
  const purgeTimer = setInterval(() => core.purgeExpired(), 24 * 60 * 60 * 1000)
  purgeTimer.unref()
  // 2 時間報告の無いセッションを終える。ダッシュボードの「作業中」が実際とずれないよう、こちらは 10 分ごと
  const endIdle = () => {
    try {
      core.endIdleSessions()
    } catch (error) {
      log(`warn: 放置されたセッションを終えられませんでした: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  endIdle()
  const idleTimer = setInterval(endIdle, 10 * 60 * 1000)
  idleTimer.unref()

  const tls = config.tls ? loadTlsServerOptions(config.tls) : null
  let fetch = config.logLevel === 'debug' ? withAccessLog(synapstor.app.fetch, log) : synapstor.app.fetch
  if (tls?.mutual) fetch = requireClientCert(fetch, tls.clientCns)
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const s = serve(
      { fetch, hostname: host, port: config.port ?? DEFAULT_PORT, ...(tls ? { createServer: tls.createServer, serverOptions: tls.serverOptions } : {}) },
      () => resolve(s),
    )
    s.once('error', reject)
  })
  const address = server.address() as AddressInfo
  const displayHost = host.includes(':') ? `[${host}]` : host === '0.0.0.0' ? '127.0.0.1' : host
  const url = `${tls ? 'https' : 'http'}://${displayHost}:${address.port}`
  // 公開 URL（リバースプロキシの外側）があればそちらで出す（issueLoginUrl が publicUrl を優先する）。
  // コンテナの中の 127.0.0.1 は利用者のブラウザからは届かないことがあるため
  const { url: loginUrl, expiresAt } = synapstor.issueLoginUrl(url)

  log(`Synapstor: ${url} で待ち受けています（/api, /mcp, Web）`)
  // 内容の近さの計算は listen の後に始める（起動を重くしない）
  synapstor.similarity.start()
  // フォージの取り込みも listen の後に始める（フォージが遅くても起動を待たせない）
  let forgeTimer: ReturnType<typeof setInterval> | null = null
  if (core.forge.configured) {
    const forgeCore = core
    const syncForges = () => {
      forgeCore.forge.syncAll().then(
        (result) => {
          if (result.failed > 0) log(`warn: フォージの取り込みで ${result.failed} / ${result.repos} 件のリポジトリが失敗しました（理由は /repos の画面に出ます）`)
        },
        () => log('warn: フォージの取り込みに失敗しました'),
      )
    }
    syncForges()
    forgeTimer = setInterval(syncForges, (config.forges?.pollMinutes ?? 10) * 60 * 1000)
    forgeTimer.unref()
    log(`フォージ: ${core.forge.forges.map((f) => `${f.id}（${f.host}）`).join(', ')} の PR を ${config.forges?.pollMinutes ?? 10} 分ごとに読みます（対象 ${core.forge.targets().length} リポジトリ）`)
  }
  if (config.embedding) log(`内容の近さ: 埋め込み API ${new URL(config.embedding.url).host}（${config.embedding.model}）で計算します`)
  if (exposure.publicUrl) log(`外向きの URL: ${exposure.publicUrl}（MCP: ${exposure.publicUrl}/mcp${synapstor.oauth ? '、OAuth 有効' : ''}）`)
  if (exposure.publicUrl && !exposure.publicUrl.startsWith('https:') && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(exposure.publicUrl).hostname)) {
    log('閉じたネットワーク向け（http）: ログインはログイン URL だけ（パスキーと Claude の OAuth は https が要るので使えません）。インターネットには出さないでください')
  }
  if (exposure.publicUrl?.startsWith('https:')) {
    const passkeys = core.repos.webauthn.countActive()
    if (exposure.expose === 'connector') log('外からの公開: コネクタだけ（/mcp と OAuth の同意画面。SYNAPSTOR_EXPOSE=connector）')
    else if (passkeys === 0) log('外からの公開: パスキーが未登録なので、Web と /api は外から閉じています。上のログイン URL を開いて最初のパスキーを登録してください')
    else log(`外からの公開: Web・/api・コネクタ（パスキー ${passkeys} 件）`)
  }
  if (config.download) log(`ソースのダウンロード: ${exposure.publicUrl ?? url}/download（パスワードが要ります）`)
  if (pluginNames.length > 0) log(`プラグイン: ${pluginNames.join(', ')}`)
  if (tls) log(tls.mutual ? 'TLS: 有効（クライアント証明書を必須にしています）' : 'TLS: 有効')
  log(`ブラウザでログイン（1 回限り、${expiresAt.toLocaleTimeString()} まで有効）:`)
  log(`  ${loginUrl}`)
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !exposure.publicUrl?.startsWith('https:')) {
    log(`注意: ${host} で http のまま待ち受けています。この経路に届く端末はすべて serve に接続を試みられます（VPN か、インターネットから切り離したネットワークの内側だけにしてください）。`)
  }

  const coreRef = core
  return {
    ...synapstor,
    core: coreRef,
    url,
    loginUrl,
    async stop() {
      clearInterval(purgeTimer)
      if (forgeTimer) clearInterval(forgeTimer)
      synapstor.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      // 渡された core は呼び手のもの。自分で開いたときだけ閉じる
      if (!config.core) closeCore(coreRef)
    },
  }
}

/**
 * ループバック以外で待ち受けるなら、外向きの URL が https であることを求める。平文の http のまま外に出すと、
 * Cookie もトークンも経路の途中で読めてしまうため。VPN（Tailscale など）の内側だけで使うときは
 * allowInsecureHttp（SYNAPSTOR_ALLOW_INSECURE_HTTP=1）で明示的に外す。
 */
export function assertSafeBinding(host: string, publicUrl: string | undefined, allowInsecureHttp: boolean): void {
  if (['127.0.0.1', 'localhost', '::1'].includes(host) || allowInsecureHttp) return
  if (publicUrl?.startsWith('https:')) return
  throw new ConfigError(
    `${host} で待ち受けるには、TLS を終端するリバースプロキシの外側の URL を publicUrl（SYNAPSTOR_PUBLIC_URL）に https で設定してください。` +
      'Tailscale などの暗号化された VPN の内側だけで使うなら SYNAPSTOR_ALLOW_INSECURE_HTTP=1（設定では allowInsecureHttp: true）を指定します。',
  )
}

/**
 * 要求ごとの記録。クエリ文字列は出さない（/login?ticket= や OAuth の code が残らないように）。
 */
function withAccessLog<A extends unknown[]>(fetch: (request: Request, ...rest: A) => Response | Promise<Response>, log: (line: string) => void) {
  return async (request: Request, ...rest: A): Promise<Response> => {
    const started = Date.now()
    const response = await fetch(request, ...rest)
    log(`${new Date().toISOString()} ${request.method} ${new URL(request.url).pathname} ${response.status} ${Date.now() - started}ms`)
    return response
  }
}

/**
 * core が開いた SQLite を閉じる。SynapstorCore に close が無い（repository を差し替えられる
 * ように DB を隠している）ので、SQLite 実装のときだけ db を閉じる。
 */
export function closeCore(core: SynapstorCore): void {
  ;(core.repos as Partial<SqliteRepositories>).db?.close()
}

/** 設定ファイルを通さずに serve を起こしたとき（テスト・直接の呼び出し）の添付の置き場。 */
function defaultFilesConfig(dbPath: string): ResolvedFilesConfig {
  return {
    dir: join(dirname(dbPath), 'files'),
    maxBytes: LIMITS.fileMaxBytesDefault,
    quotaBytes: LIMITS.filesQuotaBytesDefault,
    minFreeBytes: LIMITS.filesMinFreeBytesDefault,
    allowDownloads: true,
  }
}

/** env の設定から core の内容の近さの設定を作る。キーは provider の中にだけ持つ（ログ・DB に出さない）。 */
function similarityOptions(embedding: EmbeddingConfig): SimilarityOptions {
  return {
    provider: new OpenAICompatibleProvider({
      url: embedding.url,
      model: embedding.model,
      apiKey: embedding.apiKey ?? null,
      allowRemote: embedding.allowRemote,
      ...(embedding.documentPrefix !== undefined ? { documentPrefix: embedding.documentPrefix } : {}),
      ...(embedding.queryPrefix !== undefined ? { queryPrefix: embedding.queryPrefix } : {}),
    }),
    excludePaths: embedding.excludePaths,
    excludeTags: embedding.excludeTags,
    maxChars: embedding.maxChars,
  }
}

/** リンクカードで取りに行かない名前。自分の公開名は必ず入れる（エージェントが自分の URL を書いて自分を叩かせないように）。 */
function linkCardDenyHosts(config: StartServerOptions): string[] {
  const out = new Set(config.linkCards?.denyHosts ?? [])
  try {
    if (config.publicUrl) out.add(new URL(config.publicUrl).hostname.toLowerCase())
  } catch {
    // 公開 URL の形の誤りは resolveExposure が別に知らせる
  }
  return [...out]
}
