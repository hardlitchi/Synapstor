import type {
  ArchiveNodeRequest,
  DismissPairRequest,
  MergeNodesRequest,
  MoveNodeRequest,
  MoveNodeResponse,
  MutationResult as SimilarMutationResult,
  SimilarityMeasure,
  SimilarityStatus,
  SimilarMapResponse,
  SimilarPairsResponse,
  SimilarResponse,
  ListArchiveLogResponse,
  ListActivityResponse,
  ActivityGroup,
  RestoreNodeRequest,
  SetProtectedRequest,
  AuthMeResponse,
  ConnectCodeResponse,
  CreateUserRequest,
  CreateUserResponse,
  IssueTicketRequest,
  LoginTicketResponse,
  ListAuthEventsResponse,
  ListApiTokensResponse,
  ListOAuthGrantsResponse,
  ListPasskeysResponse,
  ListUsersResponse,
  RevokeOtherSessionsResponse,
  SuspendUserResponse,
  UpdateTokenOwnerResponse,
  PasskeyRegisteredResponse,
  PasskeySummary,
  Actor,
  UserRecord,
  CreateNodeRequest,
  CreateQuickTodoInput,
  DashboardSummary,
  PinsResponse,
  NodeUsageResponse,
  UsageQuery,
  UsageResponse,
  LinkCardsResponse,
  LinkCardsRefreshResponse,
  DesignsResponse,
  HealthResponse,
  HealthRule,
  HealthSeverity,
  ListWorktreesResponse,
  Worktree,
  DiffResponse,
  EdgeType,
  ExportPreview,
  ExportRequest,
  ImportConflictMode,
  ImportPlan,
  ImportStatus,
  FileRecord,
  GraphDirection,
  GraphResponse,
  GetNodeResponse,
  GetRevisionResponse,
  ListFilesResponse,
  ListUnusedFilesResponse,
  PurgeFileRequest,
  PurgeFileResponse,
  ListNodesResponse,
  LookupNodesResponse,
  ResolveNodeResponse,
  PurgeNodeRequest,
  PurgeNodeResponse,
  ListPurgeLogResponse,
  ListProposalsResponse,
  MergePreviewResponse,
  ListRevisionsResponse,
  ListSessionsResponse,
  MutateNodeRequest,
  MutationResult,
  NodeStatus,
  ReleaseTaskResult,
  ReviewRequest,
  ReviewResult,
  RevisionState,
  SessionState,
  TreeResponse,
  TreeStatus,
  UpdateUploadSettingsRequest,
  UploadFileResponse,
  UploadSettingsResponse,
} from '@synapstor/shared'

import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@/composables/webauthn'

/**
 * 画面から見た API。実装は 2 つ（http.ts = 本物の /api、mock/ = 手もとの見本）。
 *
 * 画面は必ずこの interface を通す。モックと本物を env 1 つで入れ替えられるのは、
 * どちらもここに合わせているからで、ストアやビューが fetch を直接呼ぶと崩れる。
 *
 * 一覧の引数は shared の zod スキーマ（ListNodesQuery など）の「クエリ文字列を
 * 読んだあと」の形ではなく、画面が組み立てやすい形（配列は配列）にしている。
 * csv への直しは http.ts の toQuery が行う。
 */

export interface ListNodesParams {
  query?: string
  kind?: string
  tags?: string[]
  status?: NodeStatus[]
  path_prefix?: string
  limit?: number
  cursor?: string
}

/** GET /api/graph の引数。ref を省くと全体の概観。 */
export interface GraphParams {
  ref?: string
  depth?: number
  direction?: GraphDirection
  types?: EdgeType[]
  kind?: string
  tags?: string[]
  path_prefix?: string
  member?: string
  limit?: number
}

export interface ListRevisionsParams {
  state?: RevisionState
  before_rev?: number
  limit?: number
}

export interface ListProposalsParams {
  state?: RevisionState
  node_id?: string
  author?: string
  limit?: number
  cursor?: string
}

export interface ListSessionsParams {
  state?: SessionState
  host?: string
  limit?: number
}

/**
 * SSE（/api/events）で届く 1 件。画面は「何かが変わった」ことだけを使って読み直す。
 * kind は SSE の event 名（change = change_log の 1 件、session = report_status の更新）か、
 * ポーリングに落ちたときの poll。
 */
export interface ChangeSignal {
  seq: number | null
  kind: 'change' | 'session' | 'poll'
}

export interface SynapstorApi {
  /** 画面に出す接続先の名前（「見本のデータ」など）。 */
  readonly label: string
  readonly isMock: boolean

  /** いまの利用者。未ログインなら UNAUTHENTICATED の ApiError（status 401）。 */
  me(): Promise<AuthMeResponse>
  /** Cookie のセッションを消す。 */
  logout(): Promise<void>
  /** 別の端末（スマホ）でログインするための 1 回限りの URL。オーナーは actor を指定して他メンバーの招待・復旧も行える。 */
  issueLoginUrl(body?: IssueTicketRequest): Promise<LoginTicketResponse>
  /** チームメンバー一覧（ログイン中の人間全員）。 */
  listUsers(): Promise<ListUsersResponse>
  /** 新しいメンバーを台帳に登録し、招待用ログイン URL を出す（オーナー限定）。 */
  registerUser(body: CreateUserRequest): Promise<CreateUserResponse>
  /** メンバーを停止し、本人のパスキー・セッション・配下エージェントのトークンと OAuth 接続を一括失効する（オーナー限定）。 */
  suspendUser(actor: Actor, reason?: string): Promise<SuspendUserResponse>
  /** 停止中のメンバーを再有効化する（オーナー限定）。 */
  activateUser(actor: Actor): Promise<{ user: UserRecord }>
  /** 有効な（取り消されていない）接続トークンの一覧。人の Web だけ。 */
  listTokens(): Promise<ListApiTokensResponse>
  /** エージェントトークンの所有者（issued_by）を設定・変更する（オーナーの Web だけ）。 */
  updateTokenOwner(id: string, owner: Actor): Promise<UpdateTokenOwnerResponse>
  /** OAuth で接続を許可したアプリ（Claude のカスタムコネクタなど）。人の Web だけ。 */
  listOAuthGrants(): Promise<ListOAuthGrantsResponse>
  /** 接続を取り消す。そのアプリのトークンはすぐ使えなくなる。 */
  revokeOAuthGrant(id: string): Promise<void>
  /** 認証の記録（新しい順）。before は前のページの next_before。 */
  listAuthEvents(before?: number): Promise<ListAuthEventsResponse>

  /** パスキーでログインするためのチャレンジ（未ログインで呼ぶ。このブラウザに縛る Cookie を受け取る）。 */
  passkeyLoginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON>
  /** 認証器の応答を送ってログインする。成功するとセッションの Cookie を受け取る。 */
  passkeyLoginVerify(response: AuthenticationResponseJSON): Promise<void>
  /** パスキーを登録するためのチャレンジ（ログイン中のセッションに縛る）。 */
  passkeyRegisterOptions(): Promise<PublicKeyCredentialCreationOptionsJSON>
  passkeyRegisterVerify(response: RegistrationResponseJSON, name?: string): Promise<PasskeyRegisteredResponse>
  listPasskeys(): Promise<ListPasskeysResponse>
  renamePasskey(id: string, name: string): Promise<PasskeySummary>
  /** 取り消す。最後の 1 つは、serve を動かしている端末からでないと取り消せない。 */
  revokePasskey(id: string): Promise<void>
  /** ほかの端末の Web のログインを終える（今の端末は残す）。接続トークン・OAuth の許可は消さない。 */
  revokeOtherSessions(): Promise<RevokeOtherSessionsResponse>

  listNodes(params?: ListNodesParams): Promise<ListNodesResponse>
  /** 木の 1 段（parent を省くと最上段）。保管済みは出ない。status を省くと draft / active / deprecated 全部。 */
  tree(parent?: string, status?: readonly TreeStatus[]): Promise<TreeResponse>
  /** パス・id からノードの 1 行を引く（それぞれ LIMITS.lookupMax 件まで）。 */
  lookupNodes(params: { paths?: string[]; ids?: string[] }): Promise<LookupNodesResponse>
  /** `/p/<パス>` の解決。保管済み・移動の行き先も返す（decisions §35）。 */
  resolveNode(path: string): Promise<ResolveNodeResponse>
  getNode(id: string, rev?: number): Promise<GetNodeResponse>
  createNode(body: CreateNodeRequest): Promise<MutationResult>
  createQuickTodo(body: CreateQuickTodoInput): Promise<MutationResult>
  mutateNode(id: string, body: MutateNodeRequest): Promise<MutationResult>
  /**
   * 移す（人の Cookie だけ、decisions §31）。下のノードもまとめて移し、指しているリンクを書き換える。
   * dry_run で計画だけを返す。1 トランザクションなので、止まったときは何も書かれていない。
   */
  moveNode(id: string, body: MoveNodeRequest): Promise<MoveNodeResponse>
  /** 削除（保管）。版と「誰が・いつ・なぜ」は残る。 */
  archiveNode(id: string, body: ArchiveNodeRequest): Promise<MutationResult>
  /** 削除の取り消し（人の Cookie だけ）。保管の直前の状態に戻す。 */
  restoreNode(id: string, body: RestoreNodeRequest): Promise<MutationResult>
  /** 保護を立てる・外す（人の Cookie だけ）。版が 1 つ進み、それより前の変更提案は承認しても衝突になる。 */
  setProtected(id: string, body: SetProtectedRequest): Promise<MutationResult>
  /** 削除と取り消しの記録を新しい順に。 */
  listArchiveLog(params?: { limit?: number; cursor?: string }): Promise<ListArchiveLogResponse>
  /** 完全に消す（オーナーの人だけ、decisions §35）。dry_run で影響だけを返す。 */
  purgeNode(id: string, body: PurgeNodeRequest): Promise<PurgeNodeResponse>
  listPurgeLog(params?: { limit?: number; before?: number }): Promise<ListPurgeLogResponse>
  /** 最近の更新。view=node はノードごとに最新の 1 件、all は操作を 1 件ずつ（decisions §34）。 */
  listActivity(params?: { view?: 'node' | 'all'; limit?: number; cursor?: string; groups?: ActivityGroup[]; member?: string }): Promise<ListActivityResponse>
  /** タスクの担当を外す（人は誰の担当でも外せる）。 */
  releaseTask(id: string, reason?: string): Promise<ReleaseTaskResult>
  /** つながり（起点の周辺、または全体の概観）。 */
  graph(params?: GraphParams): Promise<GraphResponse>
  /**
   * デザインの一覧（decisions §42）。`/ops/design/` 直下の active で検査に通るものだけ（default が先頭）。
   * 書き込みはふつうのノードの作成・更新で行うので、ここは読むだけ。
   */
  listDesigns(): Promise<DesignsResponse>
  /** 整理の点検（decisions §50）。読むだけ。直すのは各ノードのふつうの書き込み。 */
  healthReport(params?: { project?: string; rules?: HealthRule[]; severity?: HealthSeverity[]; limit?: number }): Promise<HealthResponse>

  /** 内容の近さ（decisions §27）。何で測れるか（字面・意味）と、計算済みの件数。 */
  similarStatus(): Promise<SimilarityStatus>
  /** そのノードに内容の近いノード。 */
  similar(node: string, params?: { measure?: SimilarityMeasure; limit?: number }): Promise<SimilarResponse>
  /** 重複の候補の組。 */
  similarPairs(params?: { measure?: SimilarityMeasure; include_dismissed?: boolean; limit?: number }): Promise<SimilarPairsResponse>
  /** 内容の近さの地図（座標は目安）。 */
  similarMap(params?: { measure?: SimilarityMeasure; dims?: 2 | 3; kind?: string; member?: string }): Promise<SimilarMapResponse>
  /** 「別物として扱う」（undo で取り消し）。人の Cookie だけ。 */
  dismissSimilar(body: DismissPairRequest): Promise<void>
  /** 2 つを 1 つにまとめる（残す側に追記して supersedes、相手を保管）。人の Cookie だけ。 */
  mergeNodes(body: MergeNodesRequest): Promise<{ keep: SimilarMutationResult; drop: SimilarMutationResult }>

  listRevisions(nodeId: string, params?: ListRevisionsParams): Promise<ListRevisionsResponse>
  getRevision(revisionId: string): Promise<GetRevisionResponse>
  diff(nodeId: string, from: number, to?: number): Promise<DiffResponse>

  listProposals(params?: ListProposalsParams): Promise<ListProposalsResponse>
  /** 承認したら head がどうなるか（decisions §33）。承認は head_rev を添えて送る。 */
  mergePreview(revisionId: string): Promise<MergePreviewResponse>
  approveProposal(revisionId: string, body: ReviewRequest): Promise<ReviewResult>
  rejectProposal(revisionId: string, body: ReviewRequest): Promise<ReviewResult>

  listSessions(params?: ListSessionsParams): Promise<ListSessionsResponse>
  dashboard(): Promise<DashboardSummary>
  /** 自分のピン（decisions §45）。置く・外すは人の Cookie だけ。版は作らない。 */
  listPins(): Promise<PinsResponse>
  pinNode(nodeId: string): Promise<PinsResponse>
  unpinNode(nodeId: string): Promise<PinsResponse>
  /** 読まれ方（decisions §57）。人だけ。読んだことの記録はナレッジ画面でノードを開いたときだけ送る。 */
  usage(params?: UsageQuery): Promise<UsageResponse>
  nodeUsage(nodeId: string, params?: UsageQuery): Promise<NodeUsageResponse>
  recordRead(nodeId: string): Promise<{ counted: true }>
  /** リンクカードの控え（decisions §48）。リンク先へは行かない。人だけ。 */
  listLinkCards(urls: string[]): Promise<LinkCardsResponse>
  /** そのノードのリンクカードを取り直す（人の Cookie だけ、1 分に 1 回）。 */
  refreshLinkCards(nodeId: string): Promise<LinkCardsRefreshResponse>
  /** 作業コピーをリポジトリごとに（decisions §29）。 */
  listWorktrees(params?: { host?: string; include_gone?: 'true' }): Promise<ListWorktreesResponse>
  /** 作業コピーを片付け済みにする（人の Cookie だけ）。また報告が来たら戻る。 */
  markWorktreeGone(id: string): Promise<{ worktree: Worktree }>
  /** フォージの PR をいま読み直す（人の Cookie だけ、1 分に 1 回まで）。 */
  refreshForge(): Promise<{ repos: number; failed: number }>
  /** 端末をつなぐ 1 回限りのコード（人だけ）。端末で `synapstor connect` に渡す。 */
  createConnectCode(host?: string): Promise<ConnectCodeResponse>

  /** アップロードの上限（decisions §62）。人の Cookie だけ。変えるのはオーナーだけ。 */
  uploadSettings(): Promise<UploadSettingsResponse>
  updateUploadSettings(body: UpdateUploadSettingsRequest): Promise<UploadSettingsResponse>

  /**
   * 添付を上げる（POST /api/files）。name は元の名前（表示とダウンロードの名前にだけ使われる）。
   * 大きすぎ（413）・受けない種類（415、hint に理由）・容量不足（507）は ApiError。
   */
  uploadFile(file: Blob, name: string): Promise<UploadFileResponse>
  /** 添付のメタデータをまとめて引く（最大 FILE_META_BATCH 件）。無い id は items に入らない。 */
  listFiles(ids: string[]): Promise<ListFilesResponse>
  /** そのノードの head の本文が指している添付。 */
  nodeFiles(nodeId: string): Promise<ListFilesResponse>
  archiveFile(id: string): Promise<{ file: FileRecord }>
  /** どのノードの head の本文からも指されていない添付（保管済みも含む）。完全に消す候補（decisions §38）。 */
  listUnusedFiles(): Promise<ListUnusedFilesResponse>
  /** 添付を完全に消す（オーナーの Web だけ）。dry_run で断る理由と影響を先に見る。 */
  purgeFile(id: string, body: PurgeFileRequest): Promise<PurgeFileResponse>
  /**
   * 添付の中身の URL（img の src・リンクの href に使う）。id とメタの name から組み直す。
   * download なら常にダウンロードで配らせる（?download=1）。見本では手もとの blob: URL を返す。
   */
  fileHref(file: Pick<FileRecord, 'id' | 'name'>, options?: { download?: boolean }): string

  /**
   * 変更の通知を受け取る。返り値は購読をやめる関数。
   * SSE が使えないとき（まだサーバーに無い・プロキシが切る）は poll ミリ秒ごとの
   * 再取得に落ちる。どちらで届いているかは onMode で知らせる（画面の小さな表示用）。
   */
  subscribe(onChange: (signal: ChangeSignal) => void, options: { pollMs: number; onMode?: (mode: 'sse' | 'poll') => void }): () => void

  /** 書き出す範囲の下見（POST /api/export、preview: true）。0 件は VALIDATION_FAILED、上限超えは 413。 */
  exportPreview(body: Omit<ExportRequest, 'preview'>): Promise<ExportPreview>
  /** 書き出しの本体（.md か .synapstor.zip）。人の Cookie だけ。 */
  exportDownload(body: Omit<ExportRequest, 'preview'>): Promise<ExportDownload>
  /**
   * 取り込み（POST /api/import、multipart）。dryRun で計画、expect 付きで実行。
   * zip の検査で断ったら BUNDLE_INVALID（400）、計画と違うアップロードなら IMPORT_PLAN_STALE（409）。
   */
  importFiles(files: File[], options: ImportOptions): Promise<ImportPlan>
}

// --- 共有（書き出し・取り込み。docs/design/sharing.md §7） ------------------------------------
// 形の正本は shared（sharing.ts）。画面だけが使う形（ダウンロードの結果・multipart のフィールドの組み立て前）をここに置く。

/** 書き出しの本体。名前は Content-Disposition（filename*）から読む。 */
export interface ExportDownload {
  blob: Blob
  filename: string
}

/** POST /api/import の multipart のフィールド（file 以外）。画面が組み立てやすい形にしたもの（http.ts が文字列にする）。 */
export interface ImportOptions {
  /** true なら計画だけ（dry_run=1）。 */
  dryRun: boolean
  prefix?: string
  conflict?: ImportConflictMode
  status?: ImportStatus
  /** 実行時: 計画で返った sha256。アップロードか選択が計画と違えば 409 IMPORT_PLAN_STALE。 */
  expect?: string
}
