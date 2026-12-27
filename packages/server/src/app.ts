/**
 * Hono の app を組み立てる（/api・/mcp・OAuth・SSE・Web 配信の配線）。業務ロジックは core に置き、ここは入口だけ。
 *
 * 状態（core・limiter・tickets・feed など）は context.ts の AppContext に、経路は routes/<区切り>.ts の mountX(app, ctx) に置き、
 * ここでは mount を登録順に並べるだけにする。区切り: host-origin / exposure / login / passkey-login / connect / api-auth /
 * account / passkeys / users / nodes / revisions / proposals / status / similar / health / brief / events / mcp / web（ほかに files・sharing・download・oauth）
 */
import { FileStore, createUlidGenerator, type SynapstorCore } from '@synapstor/core'
import { isSynapstorError, type Actor } from '@synapstor/shared'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { LoginTicketStore } from './auth.js'
import type { ExposeMode, ResolvedFilesConfig, ResolvedOAuthConfig } from './config.js'
import { BODY_LIMIT_BYTES, createAppContext, type AppEnv } from './context.js'
import { mountDownload, type DownloadConfig } from './download.js'
import { errorBody, httpStatusOf, internalError, invalidRequest, notFoundRoute } from './errors.js'
import type { ChangeFeed } from './events.js'
import { mountFileApi, mountFileContent } from './files.js'
import type { CreateMcpServer } from './mcp-bridge.js'
import type { MirrorScheduler } from './mirror.js'
import { mountOAuth } from './oauth/routes.js'
import type { OAuthService } from './oauth/service.js'
import type { PasskeyService } from './passkey.js'
import { mountAccount } from './routes/account.js'
import { mountApiAuth } from './routes/api-auth.js'
import { mountConnect } from './routes/connect.js'
import { mountDesigns } from './routes/designs.js'
import { mountEvents } from './routes/events.js'
import { mountExposure } from './routes/exposure.js'
import { mountHealth } from './routes/health.js'
import { mountBrief } from './routes/brief.js'
import { mountHealthz, mountHostOrigin } from './routes/host-origin.js'
import { mountApiLogin, mountLoginPage } from './routes/login.js'
import { mountMcp } from './routes/mcp.js'
import { mountNodes } from './routes/nodes.js'
import { mountPasskeyLogin } from './routes/passkey-login.js'
import { mountPasskeys } from './routes/passkeys.js'
import { mountProposals } from './routes/proposals.js'
import { mountRevisions } from './routes/revisions.js'
import { mountPins } from './routes/pins.js'
import { mountSettings } from './routes/settings.js'
import { mountUpload } from './routes/upload.js'
import { mountUsage } from './routes/usage.js'
import { mountLinkCards } from './routes/link-cards.js'
import { mountSimilar } from './routes/similar.js'
import { mountStatus } from './routes/status.js'
import { mountTokens } from './routes/tokens.js'
import { mountUsers } from './routes/users.js'
import { mountWeb } from './routes/web.js'
import { mountSharing } from './sharing.js'
import type { SimilarityScheduler } from './similarity.js'

/**
 * =============================================================================
 * HTTP の入口（Hono）
 * =============================================================================
 * ここは「認証して core を呼び、結果を JSON にする」だけにする。検証・ガバナンス・楽観ロックは
 * すべて SynapstorCore が持ち、REST と MCP が同じ規則を通る（decisions §4）。
 * 作者は Bearer トークンか Cookie から決め、本文の author は見ない（decisions §8）。
 */

export interface AppConfig {
  /** Cookie セッションの principal（`human:<humanName>`）。 */
  humanName: string
  host?: string
  port?: number
  /** Host / Origin として追加で許すホスト名（Tailscale の IP など）。 */
  allowedHosts?: string[]
  mirror?: { enabled: boolean; dir: string; includeDrafts?: boolean } | null
  /** Web のビルドの置き場所。undefined なら packages/web/dist、null なら配信しない。 */
  webDistDir?: string | null
  /** change_log を見に行く間隔（既定 1 秒）。 */
  eventsPollMs?: number
  /** SSE の心拍の間隔（既定 15 秒）。途中のプロキシに切られないように。 */
  heartbeatMs?: number
  mirrorDebounceMs?: number
  loginTicketTtlMs?: number
  sessionTtlMs?: number
  /**
   * Web セッションの最長の寿命（ログインから数える、ミリ秒）。0 は上限なし。既定は WEB_SESSION_MAX_AGE_MS（30 日）。
   * serve では SYNAPSTOR_SESSION_MAX_AGE_DAYS から決める（config-env.ts）。
   */
  sessionMaxAgeMs?: number
  /**
   * 外向きの origin（例 https://synapstor.example.com）。OAuth の issuer / resource、ログイン URL、
   * Cookie の Secure はこれから決める（リクエストのヘッダからは作らない）。
   */
  publicUrl?: string
  /** 信頼するリバースプロキシの IP。直接の接続元がこれのときだけ X-Forwarded-For を読む。 */
  trustProxy?: string[]
  /**
   * 外（ループバック以外）に見せる範囲。all（既定）は Web・/api も出す（パスキーが 1 つ以上あるときだけ）、
   * connector は /mcp と OAuth だけ。publicUrl が無いときは外に出していないので効かない。
   */
  expose?: ExposeMode
  /** MCP の OAuth。enabled かつ publicUrl があるときだけ有効。 */
  oauth?: ResolvedOAuthConfig
  /** 認証の出来事（auth_events）を 1 行の JSON で書き出す先。serve はログに出す。秘密は入らない。 */
  auditLog?: (line: string) => void
  /** ソース一式のダウンロード（/download）。パスワードがあるときだけ開ける。 */
  download?: DownloadConfig | null
  /** 添付ファイル（decisions §22）。null なら添付は使えない（/api/files・/files は 404）。 */
  files?: ResolvedFilesConfig | null
  /** MCP の instructions と onboard に足す、チームの規約への入口の path（SYNAPSTOR_RULES_REF、decisions §49）。検査済みのものだけ渡す。 */
  rulesRef?: string
  /** MCP の成功した結果から structuredContent を省き、text だけを返す（SYNAPSTOR_MCP_TEXT_ONLY、decisions §53）。 */
  mcpTextOnly?: boolean
}

export interface AppOptions {
  core: SynapstorCore
  config: AppConfig
  /** テストや別実装の差し込み用。省略時は @synapstor/mcp の createMcpServer。 */
  createMcpServer?: CreateMcpServer
}

export interface SynapstorApp {
  app: Hono<Env>
  tickets: LoginTicketStore
  feed: ChangeFeed
  mirror: MirrorScheduler | null
  /** 内容の近さの計算（listen の後に start する）。 */
  similarity: SimilarityScheduler
  oauth: OAuthService | null
  passkeys: PasskeyService
  /** 1 回限りのログイン URL を作る（serve の起動時と /api/auth/tickets）。publicUrl があればそちらを使う。 */
  issueLoginUrl(baseUrl: string, options?: LoginUrlOptions): { url: string; expiresAt: Date }
  close(): void
}

type Env = AppEnv

export interface LoginUrlOptions {
  actor?: Actor
  recover?: boolean
  /** enroll のセッションが自分のスマホへ渡すために出したもの（auth_events の detail に handoff と残す）。 */
  handoff?: boolean
}

/** 軽量フックを配る場所（routes/connect.ts）。index.ts の export * とテストが app.js から読むので、ここからも出す。 */
export { HOOK_SCRIPT_PATH } from './routes/connect.js'

export function createApp(options: AppOptions): SynapstorApp {
  const ctx = createAppContext(options)
  const { core, config, peer, oauth, passkeys, clockNow, tickets, feed, similarity, mirror, audit, requireHumanSession, issueLoginUrl, authenticateRequest } = ctx

  const app = new Hono<Env>()

  // ===========================================================================
  // 認証の前に置くもの。並びがそのまま認可の意味を持つ（Host/Origin の検査 → 外への関所 → 公開の入口 → /api の認証）。
  // ここに置いた /api の経路は未ログインで呼べる。並べ替えたら route-policy.test.ts の EXPECTED_MIDDLEWARE と照らす
  // ===========================================================================
  // 全体: Host / Origin と共通ヘッダ、死活確認
  mountHostOrigin(app, ctx)
  mountHealthz(app, ctx)

  // 外に出す範囲（decisions §14）
  mountExposure(app, ctx)

  app.onError((err, c) => {
    if (isSynapstorError(err)) {
      const status = httpStatusOf(err) as ContentfulStatusCode
      if (err.code === 'RATE_LIMITED' && err.extra.retry_after_s !== undefined) c.header('retry-after', String(err.extra.retry_after_s))
      // 失敗の回数はここでは数えない。401 には「資格情報を見せなかった」ものも混ざるので、
      // 数えるのは無効な資格情報を見せた場所（credentialRejected / countAuthFailure の呼び出し元）だけにする
      if (status === 401) c.header('www-authenticate', 'Bearer realm="synapstor"')
      return c.json(errorBody(err), status)
    }
    console.error('[synapstor] unhandled error:', err)
    return c.json(errorBody(internalError()), 500)
  })

  // ログイン（1 回限りのチケット → Cookie）。GET /login と POST /api/auth/login の間に /api の本文の上限を置く
  mountLoginPage(app, ctx)
  const apiBodyLimit = bodyLimit({ maxSize: BODY_LIMIT_BYTES, onError: (c) => c.json(errorBody(invalidRequest('本文が大きすぎます', [{ path: '(root)', message: 'too large' }])), 413) })
  // 添付のアップロードだけは 4MB の上限の外。上限は FileStore が流しながら数えて切る（ここで全量を読むとメモリに載る）
  // 共有の取り込み（/api/import、sharing.ts）も同じ。200MB の上限は流しながら数える
  app.use('/api/*', (c, next) => (c.req.method === 'POST' && ['/api/files', '/api/import'].includes(new URL(c.req.url).pathname) ? next() : apiBodyLimit(c, next)))
  mountApiLogin(app, ctx)

  // パスキーでのログイン（未ログインで呼ぶ）とログアウト
  mountPasskeyLogin(app, ctx)

  // 端末をつなぐ（synapstor connect）: コードをトークンに換える
  mountConnect(app, ctx)

  // ソース一式のダウンロード。ログインではなくパスワードで守る入口なので、/api の認証より前に置く
  mountDownload(app, { config: config.download ?? null, clientIp: (c) => peer(c).clientIp, audit, now: clockNow })

  // ===========================================================================
  // /api の認証。これより後ろの /api/* には、認証を通った要求（c.get('auth')）だけが届く
  // ===========================================================================
  mountApiAuth(app, ctx)

  // ===========================================================================
  // 認証の後に置くもの。/api の経路と、/api の外で自前に確かめる入口（/files・OAuth・/mcp）と、最後に Web 配信
  // ===========================================================================
  // 接続中のアプリ（OAuth）・認証の記録（人の Web だけ）
  mountAccount(app, ctx)
  // パスキーの登録・一覧・名前・取り消し（人の Web だけ）
  mountPasskeys(app, ctx)
  // チームメンバー管理（decisions §30）
  mountUsers(app, ctx)
  // 接続トークンの一覧・所有者の設定と変更（人の Web だけ）
  mountTokens(app, ctx)
  // ノード・版・差分・提案
  mountNodes(app, ctx)
  mountRevisions(app, ctx)
  mountProposals(app, ctx)
  // 状況
  mountStatus(app, ctx)
  mountPins(app, ctx)
  // 読まれ方（decisions §57）
  mountUsage(app, ctx)
  // 内容の近さ（decisions §27）
  mountSimilar(app, ctx)
  // デザイン（decisions §42）
  mountDesigns(app, ctx)
  // リンクカード（decisions §48）
  mountLinkCards(app, ctx)
  // 整理の点検（decisions §50）
  mountHealth(app, ctx)
  // 開始時のブリーフィングを MCP の外から（decisions §53）
  mountBrief(app, ctx)
  // SSE
  mountEvents(app, ctx)

  // 添付ファイル（decisions §22）と共有
  const fileStore = config.files ? new FileStore({ repos: core.repos, clock: core.clock, newId: createUlidGenerator(core.clock) }, config.files) : null
  if (fileStore) {
    fileStore.sweepTmp()
    mountFileApi(app, { store: fileStore, core, authenticate: authenticateRequest, recordAudit: ctx.recordAudit })
    mountUpload(app, ctx, fileStore)
  }
  mountSharing(app, { core, files: fileStore })
  // アップロードの上限（decisions §62）
  mountSettings(app, ctx, fileStore)

  app.all('/api/*', (c) => {
    throw notFoundRoute(new URL(c.req.url).pathname)
  })

  // 中身は本文に書く URL（/files/<id>/<名前>）で配る。Web 配信（app.get('*')）より前に置く
  if (fileStore) mountFileContent(app, { store: fileStore, core, authenticate: authenticateRequest })

  // OAuth（MCP の認可サーバー）
  if (oauth) {
    mountOAuth(app, { service: oauth, requireHumanSession, passkeyCount: () => passkeys.activeCount(), peer, audit, now: () => core.clock.now() })
  }

  // MCP（Streamable HTTP、ステートレス）
  mountMcp(app, ctx, fileStore)

  // Web 配信と、どれにも当たらなかった要求の 404。いちばん最後
  mountWeb(app, ctx)

  return {
    app,
    tickets,
    feed,
    mirror,
    similarity,
    oauth,
    passkeys,
    issueLoginUrl,
    close() {
      feed.stop()
      mirror?.flush()
      similarity.stop()
      core.linkCards.stop()
    },
  }
}
