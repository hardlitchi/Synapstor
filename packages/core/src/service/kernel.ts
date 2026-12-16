// SynapstorCore の共有の状態（repos・時計・id・ガバナンス・プラグイン・レート制限・内容の近さ・フォージ）。
// 状態を持つ limiter と bulkDepth はこの 1 インスタンスにだけ置く。ドメインのファイルは k として受け取り、写しを持たない
// （写すと bulkWrite の深さがインスタンスごとに分かれ、一括の書き込みの間もレート制限を数えてしまうため）。
import type { Principal, RevisionSource } from '@synapstor/shared'
import { defaultMarkdownAnalyzer, type MarkdownAnalyzer } from '../markdown/analyzer.js'
import { builtinKindsPlugin } from '../plugins/builtin.js'
import { builtinNotationsPlugin } from '../plugins/notations.js'
import { PluginHost, type RegisteredKind, type SynapstorPlugin } from '../plugins/host.js'
import type { Repositories } from '../repositories.js'
import { systemClock, type Clock } from '../util/clock.js'
import { createUlidGenerator, type IdGenerator } from '../util/ulid.js'
import { defaultGovernancePolicy, type GovernancePolicy } from './governance.js'
import { WriteRateLimiter, type RateLimitOptions } from './rate-limit.js'
import { SimilarityService, type SimilarityOptions } from '../similarity/service.js'
import type { ForgeConfig } from '../forge/config.js'
import type { SafeGet } from '../forge/http.js'
import { ForgeSync } from '../forge/sync.js'
import { LinkCardService, type LinkCardOptions } from '../link-cards/service.js'
import type { WriteOptions } from './types.js'

export interface SynapstorCoreOptions {
  repos: Repositories
  analyzer?: MarkdownAnalyzer
  clock?: Clock
  governance?: GovernancePolicy
  /** 書き込みのレート制限。false で無効（テストや一括取り込み用）。既定 30 回/分。 */
  rateLimit?: RateLimitOptions | false
  /** 組込み kind の後に読み込む信頼済みプラグイン（decisions §15）。 */
  plugins?: SynapstorPlugin[]
  idGenerator?: IdGenerator
  /**
   * report_status の project（git の remote か名前）が既存の project に当たらないとき、下書きで作るか。
   * 既定 false: 作らずに VALIDATION_FAILED で候補を返す。自動で作ると、人が先に作った project と
   * 書きかたが少し違うだけで別の project が増え、ダッシュボードが割れるため（設定 projects.autoCreate）。
   */
  projectAutoCreate?: boolean
  /** 内容の近さ（decisions §27）。埋め込み API を使うときの provider と、送る範囲。 */
  similarity?: SimilarityOptions
  /** PR / MR と CI を写すフォージ（decisions §29 の第 2 段）。設定ファイルから読んだもの。 */
  forges?: ForgeConfig[]
  /** フォージへの GET（テストで差し替える）。既定は SSRF 対策をした safeGetJson。 */
  forgeGet?: SafeGet
  /**
   * 設定の初期オーナー名（`humanName`、decisions §30）。指定されていれば起動時に
   * `users` テーブルへ `role = 'owner', status = 'active'` として自動登録する。
   */
  humanName?: string
  /** リンクカードの取得（decisions §48）。serve が書き込みの後に collect を呼ぶ。 */
  linkCards?: LinkCardOptions
}

export class CoreKernel {
  readonly repos: Repositories
  readonly analyzer: MarkdownAnalyzer
  readonly clock: Clock
  readonly plugins: PluginHost
  /** 内容の近さの索引（serve のメモリ。DB の nodes から作り直せる派生データ）。 */
  readonly similarity: SimilarityService
  /** フォージの写し（serve が定期に syncAll を回す）。 */
  readonly forge: ForgeSync
  /** リンクカードの取得の列と控え（serve が書き込みの後に collect を呼ぶ）。 */
  readonly linkCards: LinkCardService
  readonly governance: GovernancePolicy
  readonly limiter: WriteRateLimiter | null
  readonly newId: IdGenerator
  readonly projectAutoCreate: boolean
  /** bulkWrite の中にいる深さ。0 でなければレート制限を数えない。 */
  bulkDepth = 0

  constructor(options: SynapstorCoreOptions) {
    this.projectAutoCreate = options.projectAutoCreate === true
    this.repos = options.repos
    this.analyzer = options.analyzer ?? defaultMarkdownAnalyzer
    this.clock = options.clock ?? systemClock
    this.governance = options.governance ?? defaultGovernancePolicy
    this.limiter = options.rateLimit === false ? null : new WriteRateLimiter(this.clock, options.rateLimit ?? { writesPerMinute: 30 })
    this.newId = options.idGenerator ?? createUlidGenerator(this.clock)
    this.plugins = new PluginHost()
    this.similarity = new SimilarityService(this.repos, this.clock, options.similarity)
    this.forge = new ForgeSync(this.repos, this.clock, options.forges ?? [], options.forgeGet)
    this.linkCards = new LinkCardService(this.repos, this.clock, options.linkCards)
    this.plugins.load(builtinKindsPlugin)
    this.plugins.load(builtinNotationsPlugin)
    for (const plugin of options.plugins ?? []) this.plugins.load(plugin)
  }
}

export function nowIso(k: CoreKernel): string {
  return k.clock.now().toISOString()
}

export function sourceOf(principal: Principal, options: WriteOptions): RevisionSource {
  return options.source ?? (principal.role === 'human' ? 'web' : 'mcp')
}

export function kindOf(k: CoreKernel, name: string): RegisteredKind {
  const kind = k.plugins.getKind(name)
  if (!kind) throw new Error(`kind ${name} が登録されていません`)
  return kind
}
