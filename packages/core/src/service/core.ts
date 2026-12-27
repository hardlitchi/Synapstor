/**
 * SynapstorCore: server / MCP / CLI が呼ぶ唯一の API（facade）。
 *
 * 中身は service/ のドメイン別のファイルにある。このクラスは共有の状態（kernel.ts の CoreKernel）を 1 つ持ち、
 * 各メソッドはドメインの関数へ 1 行で委譲するだけにする（公開メソッドの名前とシグネチャを変えずに分けるため。adr 0022）。
 *   書き込みの核 write-kernel.ts / ref の解決 resolve.ts / 小物 helpers.ts /
 *   domains/ の read・revisions・activity・similar・users・leases・maintenance・status・sessions・write・designs・health
 */
import {
  ArchiveNodeInput,
  ClaimTaskInput,
  CreateNodeInput,
  CreateQuickTodoInput,
  CreateUserRequest,
  DescribeSchemaInput,
  FetchNodeInput,
  GetGraphInput,
  GraphQuery,
  ListNodesQuery,
  LookupNodesQuery,
  PurgeNodeRequest,
  ListPurgeLogQuery,
  TreeQuery,
  ListProposalsQuery,
  ListArchiveLogQuery,
  ListActivityQuery,
  type ListActivityResponse,
  HealthQuery,
  BriefQuery,
  type BriefResponse,
  type HealthResponse,
  RestoreNodeRequest,
  SetProtectedRequest,
  ListRevisionsInput,
  ListSessionsQuery,
  ListWorktreesQuery,
  ReleaseTaskInput,
  ReportStatusInput,
  ReviewRequest,
  SearchIndexInput,
  DismissPairRequest,
  MergeNodesRequest,
  MoveNodeRequest,
  type MoveNodeResponse,
  SimilarMapQuery,
  SimilarPairsQuery,
  SimilarQuery,
  type SimilarityStatus,
  type DesignsResponse,
  type SimilarMapResponse,
  type SimilarPairsResponse,
  type SimilarResponse,
  type Actor,
  type ClaimTaskResult,
  type DashboardSummary,
  type PinsResponse,
  type NodeUsageResponse,
  type UsageQuery,
  type UsageResponse,
  type LinkCardsResponse,
  type LinkCardsRefreshResponse,
  type DiffResponse,
  type GetNodeResponse,
  type GetRevisionResponse,
  type GraphResponse,
  type ListNodesResponse,
  type LookupNodesResponse,
  type ResolveNodeResponse,
  type PurgeNodeResponse,
  type ListPurgeLogResponse,
  type TreeResponse,
  type ListProposalsResponse,
  type ListArchiveLogResponse,
  type ListRevisionsResponse,
  type ListSessionsResponse,
  type ListUsersResponse,
  type ListApiTokensResponse,
  type ListWorktreesResponse,
  type SuspendUserResponse,
  UpdateTokenOwnerRequest,
  type UpdateTokenOwnerResponse,
  type UserRecord,
  type Worktree,
  type MergePreviewResponse,
  type Principal,
  type ReleaseTaskResult,
  type ReviewResult,
  type RevisionState,
  type TodoView,
} from '@synapstor/shared'
import { z } from 'zod'
import type { MarkdownAnalyzer } from '../markdown/analyzer.js'
import { PluginHost } from '../plugins/host.js'
import type { Repositories } from '../repositories.js'
import type { Clock } from '../util/clock.js'
import { notFound, parseInput } from './errors.js'
import { SimilarityService } from '../similarity/service.js'
import { ForgeSync } from '../forge/sync.js'
import type { LinkCardService } from '../link-cards/service.js'
import type {
  CreateNodeOptions,
  DescribeSchemaResult,
  FetchNodeResult,
  MutationOutcome,
  ReportStatusResult,
  SessionBriefing,
  SearchIndexResult,
  WriteOptions,
} from './types.js'
import { type SynapstorCoreOptions, CoreKernel } from './kernel.js'
import { assertPrincipal } from './helpers.js'
import * as read from './domains/read.js'
import * as revisions from './domains/revisions.js'
import * as activity from './domains/activity.js'
import * as similar from './domains/similar.js'
import * as pins from './domains/pins.js'
import * as uploadSettings from './domains/upload-settings.js'
import * as usage from './domains/usage.js'
import * as linkCards from './domains/link-cards.js'
import * as users from './domains/users.js'
import * as tokens from './domains/tokens.js'
import * as leases from './domains/leases.js'
import * as maintenance from './domains/maintenance.js'
import * as status from './domains/status.js'
import * as sessions from './domains/sessions.js'
import * as write from './domains/write.js'
import * as attachments from './domains/attachments.js'
import * as designs from './domains/designs.js'
import * as manual from './domains/manual.js'
import * as health from './domains/health.js'
import * as briefing from './domains/briefing.js'
import type { FileStore } from '../files/store.js'
import type { UploadFileResponse, UploadSettingsResponse } from '@synapstor/shared'
import type { MutationInput } from './domains/write.js'
export type { SynapstorCoreOptions }
export type { MutationInput }
export { IDEMPOTENCY_TTL_MS, OAUTH_STALE_CLIENT_MS, AUTH_EVENTS_RETENTION_MS } from './domains/maintenance.js'

/**
 * =============================================================================
 * SynapstorCore: server / MCP / CLI が呼ぶ唯一の API
 * =============================================================================
 * 検証・ガバナンス・楽観ロック・tldr の鮮度・冪等性・レート制限・change_log をここに集める。
 * MCP と REST が別々に同じ規則を実装すると、片方だけ緩む場所が必ず生まれるため（decisions §4, §11）。
 *
 * 作者（author）は引数から受け取らない。どのメソッドも先頭で Principal（呼び手が接続トークンや
 * Cookie から解決したもの）を受け、版の author・セッションの actor は常にそこから取る（decisions §8）。
 * 入力に author が紛れ込んでいても zod の strip で捨てられる。
 *
 * 書き込み 1 回 = 1 トランザクション（版の INSERT・head の更新・索引・change_log・冪等キー）。
 */

export class SynapstorCore {
  /** 共有の状態（service/kernel.ts）。ドメインの関数にはこの 1 つだけを渡す。 */
  private readonly k: CoreKernel
  readonly repos: Repositories
  readonly analyzer: MarkdownAnalyzer
  readonly clock: Clock
  readonly plugins: PluginHost
  /** 内容の近さの索引（serve のメモリ。DB の nodes から作り直せる派生データ）。 */
  readonly similarity: SimilarityService
  /** フォージの写し（serve が定期に syncAll を回す）。 */
  readonly forge: ForgeSync
  /** リンクカードの取得の列（serve が書き込みの後に collect を呼ぶ、decisions §48）。 */
  readonly linkCards: LinkCardService

  constructor(options: SynapstorCoreOptions) {
    this.k = new CoreKernel(options)
    this.repos = this.k.repos
    this.analyzer = this.k.analyzer
    this.clock = this.k.clock
    this.plugins = this.k.plugins
    this.similarity = this.k.similarity
    this.forge = this.k.forge
    this.linkCards = this.k.linkCards
    if (options.humanName) {
      this.ensureOwner(options.humanName)
    }
  }

  // ===========================================================================
  // チームメンバー管理（decisions §30、0017_multi_user.sql）
  // ===========================================================================

  ensureOwner(humanNameOrActor: string, displayName?: string): UserRecord {
    return users.ensureOwner(this.k, humanNameOrActor, displayName)
  }

  isOwner(principal: Principal): boolean {
    return users.isOwner(this.k, principal)
  }

  listUsers(principal: Principal): ListUsersResponse {
    return users.listUsers(this.k, principal)
  }

  registerUser(principal: Principal, input: z.input<typeof CreateUserRequest>): UserRecord {
    return users.registerUser(this.k, principal, input)
  }

  suspendUser(principal: Principal, targetActorOrName: string, reason?: string): SuspendUserResponse {
    return users.suspendUser(this.k, principal, targetActorOrName, reason)
  }

  activateUser(principal: Principal, targetActorOrName: string): { user: UserRecord } {
    return users.activateUser(this.k, principal, targetActorOrName)
  }

  listTokens(principal: Principal): ListApiTokensResponse {
    return tokens.listTokens(this.k, principal)
  }

  updateTokenOwner(principal: Principal, tokenId: string, input: z.input<typeof UpdateTokenOwnerRequest>): UpdateTokenOwnerResponse {
    return tokens.updateTokenOwner(this.k, principal, tokenId, input)
  }

  // ===========================================================================
  // 読み取り
  // ===========================================================================

  searchIndex(principal: Principal, input: z.input<typeof SearchIndexInput>): SearchIndexResult {
    return read.searchIndex(this.k, principal, input)
  }

  listNodes(principal: Principal, query: z.input<typeof ListNodesQuery>): ListNodesResponse {
    return read.listNodes(this.k, principal, query)
  }

  listTree(principal: Principal, query: z.input<typeof TreeQuery>): TreeResponse {
    return read.listTree(this.k, principal, query)
  }

  lookupNodes(principal: Principal, query: z.input<typeof LookupNodesQuery>): LookupNodesResponse {
    return read.lookupNodes(this.k, principal, query)
  }

  resolveNodePath(principal: Principal, query: Record<string, string | undefined>): ResolveNodeResponse {
    return read.resolveNodePath(this.k, principal, query)
  }

  fetchNode(principal: Principal, input: z.input<typeof FetchNodeInput>): FetchNodeResult {
    return read.fetchNode(this.k, principal, input)
  }

  getNode(principal: Principal, id: string, rev?: number): GetNodeResponse {
    return read.getNode(this.k, principal, id, rev)
  }

  getGraph(principal: Principal, input: z.input<typeof GetGraphInput>): GraphResponse {
    return read.getGraph(this.k, principal, input)
  }

  graphForWeb(principal: Principal, query: z.input<typeof GraphQuery>): GraphResponse {
    return read.graphForWeb(this.k, principal, query)
  }

  listRevisions(
    principal: Principal,
    input: Omit<z.input<typeof ListRevisionsInput>, 'diff_from' | 'diff_to' | 'state'> & { state?: RevisionState },
  ): ListRevisionsResponse {
    return revisions.listRevisions(this.k, principal, input)
  }

  getRevision(principal: Principal, revisionId: string): GetRevisionResponse {
    return revisions.getRevision(this.k, principal, revisionId)
  }

  diffRevisions(principal: Principal, input: { ref: string; from: number; to?: number }): DiffResponse {
    return revisions.diffRevisions(this.k, principal, input)
  }

  listProposals(principal: Principal, query: z.input<typeof ListProposalsQuery> = {}): ListProposalsResponse {
    return revisions.listProposals(this.k, principal, query)
  }

  listSessions(principal: Principal, query: z.input<typeof ListSessionsQuery> = {}): ListSessionsResponse {
    return status.listSessions(this.k, principal, query)
  }

  dashboardSummary(principal: Principal): DashboardSummary {
    return status.dashboardSummary(this.k, principal)
  }

  // リンクカード（decisions §48）
  listLinkCards(principal: Principal, urls: string[]): LinkCardsResponse {
    return linkCards.listLinkCards(this.k, principal, urls)
  }

  refreshLinkCards(principal: Principal, ref: string): LinkCardsRefreshResponse {
    return linkCards.refreshLinkCards(this.k, principal, ref)
  }

  // ピン（decisions §45）
  listPins(principal: Principal): PinsResponse {
    return pins.listPins(this.k, principal)
  }

  pinNode(principal: Principal, ref: string): PinsResponse {
    return pins.pinNode(this.k, principal, ref)
  }

  unpinNode(principal: Principal, ref: string): PinsResponse {
    return pins.unpinNode(this.k, principal, ref)
  }

  // 読まれ方（decisions §57）
  recordWebRead(principal: Principal, nodeId: string): { counted: true } {
    return usage.recordWebRead(this.k, principal, nodeId)
  }

  nodeUsage(principal: Principal, nodeId: string, query: UsageQuery): NodeUsageResponse {
    return usage.nodeUsage(this.k, principal, nodeId, query)
  }

  usageReport(principal: Principal, query: UsageQuery): UsageResponse {
    return usage.usageReport(this.k, principal, query)
  }

  listHumanTodos(viewerActor?: Actor | string | null): TodoView[] {
    return status.listHumanTodos(this.k, viewerActor)
  }

  listWorktrees(principal: Principal, query: z.input<typeof ListWorktreesQuery> = {}): ListWorktreesResponse {
    return status.listWorktrees(this.k, principal, query)
  }

  markWorktreeGone(principal: Principal, id: string): { worktree: Worktree } {
    return status.markWorktreeGone(this.k, principal, id)
  }

  describeSchema(principal: Principal, input: z.input<typeof DescribeSchemaInput> = {}): DescribeSchemaResult {
    return read.describeSchema(this.k, principal, input)
  }

  // ===========================================================================
  // 書き込み
  // ===========================================================================

  bulkWrite<T>(principal: Principal, work: () => T): T {
    return write.bulkWrite(this.k, principal, work)
  }

  createNode(principal: Principal, input: z.input<typeof CreateNodeInput>, options: CreateNodeOptions = {}): MutationOutcome {
    return write.createNode(this.k, principal, input, options)
  }

  createQuickTodo(principal: Principal, input: z.input<typeof CreateQuickTodoInput>): MutationOutcome {
    return write.createQuickTodo(this.k, principal, input)
  }

  proposeMutation(principal: Principal, input: MutationInput, options: WriteOptions = {}): MutationOutcome {
    return write.proposeMutation(this.k, principal, input, options)
  }

  /** MCP の attach_file（decisions §40）。置き場（FileStore）は serve が持つので呼び手が渡す。 */
  attachFile(principal: Principal, input: unknown, files: FileStore | null): Promise<UploadFileResponse> {
    return attachments.attachFile(this.k, files, principal, input)
  }

  /** attach_file を名前だけで呼んだとき（decisions §63）。中身は後から receiveUpload で受ける。札は serve が出す。 */
  prepareUpload(principal: Principal, input: unknown, files: FileStore | null): { name: string; max_bytes: number } {
    return attachments.prepareUpload(this.k, files, principal, input)
  }

  /** 札で送られてきた中身を受ける。 */
  receiveUpload(principal: Principal, name: string, body: AsyncIterable<Uint8Array>, declaredLength: number | undefined, files: FileStore): Promise<UploadFileResponse> {
    return attachments.receiveUpload(files, principal, name, body, declaredLength)
  }

  /** アップロードの上限（decisions §62）。置き場（FileStore）は serve が持つので呼び手が渡す。 */
  getUploadSettings(principal: Principal, files: FileStore | null): UploadSettingsResponse {
    return uploadSettings.getUploadSettings(this.k, files, principal)
  }

  updateUploadSettings(principal: Principal, input: unknown, files: FileStore | null): UploadSettingsResponse {
    return uploadSettings.updateUploadSettings(this.k, files, principal, input)
  }

  archiveNode(principal: Principal, input: z.input<typeof ArchiveNodeInput>, options: WriteOptions = {}): MutationOutcome {
    return write.archiveNode(this.k, principal, input, options)
  }

  restoreNode(principal: Principal, id: string, request: z.input<typeof RestoreNodeRequest>): MutationOutcome {
    return write.restoreNode(this.k, principal, id, request)
  }

  purgeNode(principal: Principal, id: string, request: z.input<typeof PurgeNodeRequest>): PurgeNodeResponse {
    return write.purgeNode(this.k, principal, id, request)
  }

  listPurgeLog(principal: Principal, query: z.input<typeof ListPurgeLogQuery> = {}): ListPurgeLogResponse {
    return activity.listPurgeLog(this.k, principal, query)
  }

  setProtected(principal: Principal, id: string, request: z.input<typeof SetProtectedRequest>): MutationOutcome {
    return write.setProtected(this.k, principal, id, request)
  }

  listActivity(principal: Principal, query: z.input<typeof ListActivityQuery> = {}): ListActivityResponse {
    return activity.listActivity(this.k, principal, query)
  }

  listArchiveLog(principal: Principal, query: z.input<typeof ListArchiveLogQuery> = {}): ListArchiveLogResponse {
    return activity.listArchiveLog(this.k, principal, query)
  }

  reviewProposal(
    principal: Principal,
    revisionId: string,
    decision: 'approve' | 'reject',
    request: z.input<typeof ReviewRequest> = {},
  ): ReviewResult {
    return revisions.reviewProposal(this.k, principal, revisionId, decision, request)
  }

  mergePreview(principal: Principal, revisionId: string): MergePreviewResponse {
    return revisions.mergePreview(this.k, principal, revisionId)
  }

  reportStatus(
    principal: Principal,
    input: z.input<typeof ReportStatusInput>,
    options: { vendor?: string | null; host?: string | null; source?: 'report' | 'hook' } = {},
  ): ReportStatusResult {
    return sessions.reportStatus(this.k, principal, input, options)
  }

  noteToolCall(principal: Principal, options: { vendor?: string | null; host?: string | null } = {}): void {
    return sessions.noteToolCall(this.k, principal, options)
  }

  endIdleSessions(): number {
    return sessions.endIdleSessions(this.k)
  }

  // ===========================================================================
  // タスクのリース（claim_task / release_task）
  // ===========================================================================

  claimTask(principal: Principal, input: z.input<typeof ClaimTaskInput>, options: { host?: string | null } = {}): ClaimTaskResult {
    return leases.claimTask(this.k, principal, input, options)
  }

  releaseTask(principal: Principal, input: z.input<typeof ReleaseTaskInput>): ReleaseTaskResult {
    return leases.releaseTask(this.k, principal, input)
  }

  // ===========================================================================
  // プラグインのツール
  // ===========================================================================

  /** プラグインのツールを呼ぶ。書き込みはハンドラが this（core）を通して行う。 */
  async callPluginTool(principal: Principal, name: string, input: unknown): Promise<unknown> {
    assertPrincipal(principal)
    const tool = this.plugins.getTool(name)
    if (!tool) {
      throw notFound('ツール', name, this.plugins.listTools().map((t) => t.name).filter((n) => n.startsWith(name.split('__')[0] ?? '')))
    }
    const parsed = parseInput(tool.inputSchema, input, name)
    return await tool.handler({ core: this, plugin: tool.plugin }, parsed, principal)
  }

  // ===========================================================================
  // 保守
  // ===========================================================================

  purgeExpired(): {
    idempotency_keys: number
    web_sessions: number
    oauth_codes: number
    oauth_tokens: number
    oauth_clients: number
    auth_events: number
  } {
    return maintenance.purgeExpired(this.k)
  }

  /**
   * 製品マニュアル（/manual/synapstor/）を同梱の版に合わせる（decisions §44）。serve の起動時（設定で有効なとき）と
   * `synapstor manual` だけが呼ぶ。REST・MCP には出さない（エージェントや Web から走らせる理由が無いため）。
   */
  syncManual(mode: manual.ManualSyncMode = 'sync'): manual.ManualSyncReport {
    return manual.syncManual(this.k, mode)
  }

  reindexIfNeeded(): { nodes: number } | null {
    return maintenance.reindexIfNeeded(this.k)
  }

  reindexAll(): { nodes: number } {
    return maintenance.reindexAll(this.k)
  }

  // ===========================================================================
  // デザイン（decisions §42）
  // ===========================================================================

  listDesigns(principal: Principal): DesignsResponse {
    return designs.listDesigns(this.k, principal)
  }

  // ===========================================================================
  // 整理の点検（decisions §50）
  // ===========================================================================

  healthReport(principal: Principal, query: z.input<typeof HealthQuery> = {}): HealthResponse {
    return health.healthReport(this.k, principal, query)
  }

  /**
   * 開始時のブリーフィング（decisions §51）。MCP の report_status start が応答に足す。読むだけ（Read ACL は無い、§30）。
   * projectId は report_status が解決したノード、rulesRef は SYNAPSTOR_RULES_REF。どの部分も無ければ null。
   */
  sessionBriefing(principal: Principal, options: { projectId?: string | null; rulesRef?: string | null; budget?: number; knownRulesRev?: number | null }): SessionBriefing | null {
    assertPrincipal(principal)
    return briefing.sessionBriefing(this.k, options)
  }

  /** GET /api/brief・`synapstor brief`（decisions §53）。report_status start と同じブリーフィングを、セッションを始めずに返す。読むだけ。 */
  briefReport(principal: Principal, query: z.input<typeof BriefQuery> = {}, rulesRef: string | null = null): BriefResponse {
    assertPrincipal(principal)
    return briefing.briefReport(this.k, query, rulesRef)
  }

  // ===========================================================================
  // 内容の近さ（decisions §27、adr 0018）
  // ===========================================================================

  similarityStatus(principal: Principal): SimilarityStatus {
    return similar.similarityStatus(this.k, principal)
  }

  similarNodes(principal: Principal, query: z.input<typeof SimilarQuery>): SimilarResponse {
    return similar.similarNodes(this.k, principal, query)
  }

  similarPairs(principal: Principal, query: z.input<typeof SimilarPairsQuery> = {}): SimilarPairsResponse {
    return similar.similarPairs(this.k, principal, query)
  }

  similarMap(principal: Principal, query: z.input<typeof SimilarMapQuery> = {}): SimilarMapResponse {
    return similar.similarMap(this.k, principal, query)
  }

  dismissSimilarPair(principal: Principal, request: z.input<typeof DismissPairRequest>): { ok: true } {
    return similar.dismissSimilarPair(this.k, principal, request)
  }

  mergeNodes(principal: Principal, request: z.input<typeof MergeNodesRequest>): { keep: MutationOutcome; drop: MutationOutcome } {
    return similar.mergeNodes(this.k, principal, request)
  }

  moveNode(principal: Principal, ref: string, request: z.input<typeof MoveNodeRequest>): MoveNodeResponse {
    return write.moveNode(this.k, principal, ref, request)
  }

  async searchByContent(
    principal: Principal,
    input: z.input<typeof SearchIndexInput>,
  ): Promise<SearchIndexResult & { scores: Map<string, number>; measure: string; model: string; mode: 'vector' | 'hybrid' }> {
    return similar.searchByContent(this.k, principal, input)
  }
}
