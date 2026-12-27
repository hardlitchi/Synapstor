import type {
  Actor,
  PurgeBlocker,
  PurgeRecord,
  ActivityAction,
  FilePurgeRecord,
  FileRecord,
  FileStatus,
  ChangeEntry,
  ChangeKind,
  EdgeType,
  GraphEdge,
  GraphNode,
  NodeMeta,
  NodeStatus,
  TreeStatus,
  NodeWithBody,
  Relations,
  Revision,
  RevisionState,
  RevisionSummary,
  Role,
  SearchLineItem,
  Session,
  SessionEvent,
  SessionState,
  TaskLease,
  UserRecord,
  UserRole,
  UserStatus,
  Worktree,
  ForgePull,
  ForgeRepoStatus,
  HealthEdgeInput,
  HealthNodeInput,
  HealthLinkTargetInput,
} from '@synapstor/shared'

/**
 * =============================================================================
 * repository interface（M1 で SQLite 実装を書く）
 * =============================================================================
 * SQL はこの裏（core/src/db/）にだけ書く。サービス層・ガバナンス・MCP・server は
 * ここの interface しか知らない。Phase 2 の Postgres はこの実装を差し替えるだけで済ませる
 * （decisions §5）。
 *
 * 方針:
 *   - repository は「行の読み書き」まで。楽観ロックの判定・ガバナンス・tldr の鮮度検査は
 *     サービス層が行う。ただし「0 行更新なら衝突」のように SQL の結果でしか分からないことは
 *     戻り値で知らせる。
 *   - 物理削除のメソッドは作らない（decisions §6）。消してよいのは head から導く索引
 *     （relations / node_tags）と期限切れの認証情報だけで、それも replace / purgeExpired の形にする。
 *   - 作者（actor）は呼び出し側が接続トークンから決めて渡す。引数に来た値をそのまま信じない
 *     のはサービス層の責任（decisions §8）。
 */

// --- 共通 -----------------------------------------------------------------------

export interface Page<T> {
  items: T[]
  next_cursor: string | null
}

// --- ノード -----------------------------------------------------------------------

/** nodes（head の投影）に書く値。revisions への INSERT と同じトランザクションで呼ぶ。 */
export type NodeHeadWrite = Omit<NodeWithBody, 'created_at'> & { created_at?: string }

/** listOpenTasks の絞り込み。under はパスの接頭辞（その下だけ、自身は含まない）、tag は `project:<slug>` など。 */
export interface OpenTaskScope {
  under: string
  tag?: string
}

export interface NodeRepository {
  findById(id: string): NodeWithBody | null
  /** 生きている（archived でない）ノードをパスで引く。 */
  findByPath(path: string): NodeWithBody | null
  /** id かパスのどちらでも引く（ツールの ref 引数用）。 */
  findByRef(ref: string): NodeWithBody | null
  /**
   * そのパスで最後に保管されたノード。パスで引いて見つからなかったときに「消された」のか
   * 「初めから無い」のかを見分けて、誰がいつ消したかを伝えるため。
   */
  findArchivedByPath(path: string): NodeWithBody | null
  /** NOT_FOUND の did_you_mean 用。近いパスを返す。 */
  suggestPaths(ref: string, limit: number): string[]
  insertHead(node: NodeHeadWrite): void
  /**
   * head を差し替える。`WHERE id = ? AND rev = expectedRev` で更新し、
   * 0 行なら false（誰かが先に書いた = REVISION_CONFLICT）。
   */
  updateHead(node: NodeHeadWrite, expectedRev: number): boolean
  /** node_tags を作り直す。 */
  replaceTags(nodeId: string, tags: string[]): void
  /** relations を作り直す。link は本文から抽出した分。 */
  replaceRelations(nodeId: string, relations: Relations, links: string[]): void
  /**
   * node_repos（repos から導く索引）を作り直す。生きていないノードには空を渡す。
   * 別のノードが同じキーを持っていれば DB の主キー違反で投げる。
   */
  replaceRepos(nodeId: string, repoKeys: string[]): void
  /** そのリポジトリ（正規化したキー）を repos に持つ、生きているノード。 */
  findByRepoKey(repoKey: string): NodeWithBody | null
  /** 生きているノードの repos に入っているリポジトリのキー全部（フォージの取り込みの対象）。 */
  listRepoKeys(): string[]
  /** 本文のリンクがパスで指している先（解決できたかどうかに関わらず）を作り直す。 */
  replaceLinkTargets(nodeId: string, paths: string[]): void
  /**
   * path を本文で指しているノードから nodeId へ relations の link を張る（後から作られた・移動してきた
   * ノードへのリンクの解決）。張った（既にあったものを含む）書き手の数を返す。
   */
  linkReferrers(path: string, nodeId: string): number
  /**
   * prefix の下（prefix 自身は含まない）の生きているノードを path 順に。人の移動（子もまとめて移す）の対象を集めるため。
   * 上限を超えるかどうかを呼び手が判断できるよう、limit + 1 件まで読む。
   */
  listLiveUnder(prefix: string, limit: number): NodeWithBody[]
  /**
   * ids のどれかを本文のリンクで指している（relations の link）か、paths のどれかを本文で指している
   * （link_targets）生きているノードの id。移動に合わせてリンクを書き換える相手を集めるため。
   */
  listLinkSources(ids: string[], paths: string[]): string[]
  /** 被リンク（このノードを指している側）。 */
  listBacklinks(nodeId: string): Array<{ node_id: string; path: string; type: EdgeType }>
  /**
   * その人のノード（保管済みを除く）の id。持ち主は sponsor 列を正とし、記録の無い古いノードだけ
   * created_by が creators（本人とその人のエージェント）に入るかで見る。
   */
  listOwnedIds(member: Actor, creators: readonly Actor[]): string[]
  /**
   * つながりの全体（get_graph 用）。archived でないノード（本文なし）と、両端が archived でない辺。
   * 切り出しは shared の selectGraph が行う。
   */
  loadLiveGraph(): { nodes: GraphNode[]; edges: GraphEdge[] }
  /** ダッシュボード用。kind で引く（project / app）。 */
  listByKind(kind: string, statuses: NodeStatus[]): NodeMeta[]
  /**
   * 終わっていないタスク（state:done でないもの）を引く。scope を渡すと、そのパスの下にあるか
   * `project:<slug>` タグが付いたものだけ（開始時のブリーフィング、decisions §51）。
   */
  listOpenTasks(limit: number, scope?: OpenTaskScope): NodeMeta[]
  /** 終わっていないタスクの総数（listOpenTasks の LIMIT に依らない）。 */
  countOpenTasks(scope?: OpenTaskScope): number
  /** since 以降に更新された完了タスクを新しい順に引く。 */
  listRecentDoneTasks(limit: number, since: string): NodeMeta[]
  /** ミラーの全量書き出し用。archived を除く head を path 順に流す。 */
  iterateLive(): Iterable<NodeWithBody>
  /**
   * 本文にリンクらしきものを持つ生きたノードがあるのに link_targets が空か。
   * 0002 より前に書かれた DB を開いたとき（索引がまだ無い）を見分けるため。
   */
  linkIndexMissing(): boolean
  /**
   * 整理の点検（decisions §50）用のつながりの全体。src が生きている辺（dst は保管済みでもよい。切れたリンクを見るため）と、
   * src が生きている link_targets。本文は読まない。
   */
  loadHealthLinks(): { edges: HealthEdgeInput[]; linkTargets: HealthLinkTargetInput[] }
  /** 整理の点検用の生きているノード（本文なし）。rev は秘密の形の判定をノードごとに使い回す鍵。 */
  listHealthNodes(): Array<HealthNodeInput & { rev: number }>
}

// --- 版 -----------------------------------------------------------------------

export interface ListRevisionsOptions {
  state?: RevisionState
  beforeRev?: number
  limit: number
}

export interface ListProposalsOptions {
  state?: RevisionState
  nodeId?: string
  author?: Actor
  limit: number
  cursor?: string
}

export interface ReviewWrite {
  id: string
  revision_id: string
  decision: 'approve' | 'reject'
  outcome: Extract<RevisionState, 'applied' | 'rejected' | 'conflicted' | 'merged'>
  reviewer: Actor
  comment: string | null
  created_at: string
  /** merged のときだけ。マージの結果として head になった版（decisions §33）。 */
  result_revision_id?: string | null
}

export interface RevisionRepository {
  /** 次の rev（そのノードの最大 rev + 1、提案も含む）。トランザクション内で呼ぶ。 */
  nextRev(nodeId: string): number
  insert(revision: Revision): void
  findById(id: string): Revision | null
  findByRev(nodeId: string, rev: number): Revision | null
  list(nodeId: string, options: ListRevisionsOptions): { items: RevisionSummary[]; next_before_rev: number | null }
  listProposals(options: ListProposalsOptions): Page<RevisionSummary>
  countPending(filter: { author?: Actor; nodeId?: string }): number
  /** ノードごとの承認待ちの提案の数（点検の PENDING_PROPOSALS_HIGH、decisions §56）。0 のノードは返さない。 */
  countPendingByNode(): Array<{ node_id: string; count: number }>
  /**
   * その版に人の判断（承認・却下）が関わったか。承認されて head になった版は、作者がエージェントでも人が決めたもの。
   * 承認時の自動マージで積んだ版（reviews.result_revision_id が指す版）も、人が承認して積んだものとして数える
   * （引退の判定で「人が関わったか」を見るため）。中身がレビュー済みかどうかは hasDirectReview と isMergeResult で分けて見る。
   */
  hasReview(revisionId: string): boolean
  /** その版そのものに reviews がある（提案として人が見て判断した）か。 */
  hasDirectReview(revisionId: string): boolean
  /** その版が自動マージで積んだ版 M か。M は提案の中身に加えて、土台の後の head 側の変更も含む。 */
  isMergeResult(revisionId: string): boolean
  /** merged の提案について、マージで積んだ版の id。版を積まなかった（中身が head と同じ）ときと、merged でないときは null。 */
  mergedResultOf(proposalId: string): string | null
  /**
   * proposed からの遷移だけを行う。`WHERE id = ? AND state = 'proposed'` で更新し、
   * 0 行なら false（既に決着済み）。DB のトリガもそれ以外の UPDATE を止める。
   */
  transitionFromProposed(id: string, to: Extract<RevisionState, 'applied' | 'rejected' | 'conflicted' | 'merged'>): boolean
  recordReview(review: ReviewWrite): void
  /**
   * 保管（削除）と復元の記録を新しい順に。保管 = status が archived になった反映済みの版、
   * 復元 = 保管済みの版を親に持つ反映済みの版（保管済みは読み取り専用なので、それ以外の書き込みは無い）。
   */
  listArchiveLog(options: { limit: number; cursor?: string }): Page<{ action: 'archived' | 'restored'; revision: RevisionSummary }>
}

// --- 検索 -----------------------------------------------------------------------

export interface SearchQuery {
  /** 3 文字以上は FTS5 trigram、2 文字以下は LIKE（decisions §17）。 */
  query?: string
  kind?: string
  /** すべて含む（AND）。 */
  tags?: string[]
  /** 省略時は draft と active。 */
  status?: NodeStatus[]
  pathPrefix?: string
  /** 正規化した ISO 日時（UTC）。これ以降に更新されたものだけ。 */
  updatedSince?: string
  /** `ns:` なら名前空間のタグが 1 つも無いもの、それ以外はそのタグが無いもの。 */
  missingTag?: string
  limit: number
  cursor?: string
}

export interface SearchHit extends SearchLineItem {
  title?: string
  author: Actor
  updated_at: string
}

/** 木の 1 段。path は `/` 始まり、parent が最上段なら `/<name>`。 */
export interface TreeChildRow {
  name: string
  path: string
  /** その段に置かれた保管済みでないノード。無ければ null。 */
  node: SearchHit | null
  /** この段より下にある保管済みでないノードの数。 */
  descendants: number
}

export interface SearchRepository {
  /** retired_hidden: 既定の status で外れた引退（deprecated）の件数。先頭ページでだけ数え、続きでは 0。 */
  /** term_hits: 複数の語を AND で結んで 0 件だった先頭ページでだけ、同じ絞り込みでの語ごとの件数。 */
  search(query: SearchQuery): Page<SearchHit> & { total_est: number; retired_hidden: number; term_hits?: Array<{ term: string; hits: number }> }
  /**
   * parent（'' は最上段）の直下の段。保管済みは数えない。statuses を渡すと、段の子・その下の件数・
   * 段に置かれたノードのどれもその status のものだけで数える（省くと draft / active / deprecated 全部）。並びは問わない（サービスが並べる）。
   * 子孫を全部返さず段ごとに集めるのは、ノードが数万あっても画面が開いた段の分しか読まないようにするため。
   */
  treeChildren(parent: string, statuses?: readonly TreeStatus[]): TreeChildRow[]
  /** 保管済みでないノードの総数。 */
  countLive(statuses?: readonly TreeStatus[]): number
  /** パスか id で、保管済みでないノードを引く。見つからないものは返さない。 */
  lookup(paths: string[], ids: string[]): SearchHit[]
}

// --- セッション -----------------------------------------------------------------------

export interface SessionRepository {
  start(session: Session, firstEvent: SessionEvent): void
  findById(id: string): Session | null
  /** last_seen_at を進め、イベントを 1 つ足す。一時停止中なら解除する。 */
  touch(id: string, event: SessionEvent): void
  /** last_seen_at だけを進める（イベントは足さない）。ツール呼び出しからの自動の生存確認用。一時停止中なら解除する。 */
  seen(id: string, at: string): void
  /** セッションを一時停止（レート制限等）にする。 */
  pause(id: string, pausedUntil: string, pauseReason: string, event: SessionEvent): void
  /** その作業者のその端末（undefined なら端末を問わず）で、いちばん最近動いた作業中のセッション。 */
  findActive(actor: string, host: string | null | undefined): Session | null
  /** report_status の start が引き継げる、startedSince 以降に auto / hook で始まった作業中のセッション（新しいもの）。 */
  /** そのクラウドのセッション id（Claude Code on the web）を持つ、その作業者の作業中のセッション。 */
  findActiveByRemote(actor: string, remoteSessionId: string): Session | null
  findAdoptable(actor: string, host: string | null, startedSince: string): Session | null
  /** auto / hook のセッションを report にし、題名とプロジェクト（と、無ければ端末名）を入れる。 */
  adopt(id: string, fields: { title: string; projectRef: string | null; host: string | null }, event: SessionEvent): void
  /** before より前から報告の無い作業中のセッション（古い順）。 */
  listIdle(before: string, limit: number): Session[]
  end(id: string, endedAt: string, summary: string | null, event: SessionEvent): void
  list(options: { state?: SessionState; projectRef?: string; host?: string; limit: number }): Session[]
  /** 端末ごとの最後の報告。host が NULL のセッションは数えない。 */
  lastSeenByHost(): Array<{ host: string; last_seen_at: string }>
  listEvents(sessionId: string, limit: number): SessionEvent[]
  lastEvent(sessionId: string): SessionEvent | null
  /** セッションの作業コピーを入れる（同じなら書かない）。 */
  setWorktree(id: string, worktreeId: string): void
  /** これらの作業コピーで作業中（state active）のセッション。新しい順。 */
  listActiveByWorktrees(worktreeIds: string[]): Session[]
}

// --- 作業コピー（0014_worktrees.sql） ----------------------------------------------------

export interface WorktreeUpsert {
  id: string
  host: string | null
  /** null なら今の値を残す（update の報告は remote を送らないため）。 */
  repoKey: string | null
  /** null なら今の値を残す（新しい行なら 'repo'）。 */
  label: string | null
  /**
   * 一部の項目だけの報告か（git_head が無い）。true なら送られなかった項目は今の値を残す。
   * フックやスクリプトは毎回すべて送り、ブランチが無いこと（detached HEAD）も「送らない」で表すので、
   * HEAD を含む報告は全体の写しとして上書きする。エージェントが手で送る update（git_ahead だけ等）で
   * ブランチ名やフォルダ名を消さないため。
   */
  partial: boolean
  branch: string | null
  head: string | null
  upstream: string | null
  ahead: number | null
  behind: number | null
  dirty: number | null
  actor: Actor
  at: string
}

// --- フォージの写し（0015_forge.sql） ----------------------------------------------------

export interface ForgeRepository {
  upsertPull(pull: ForgePull): void
  /** そのリポジトリで open のまま、openNumbers に無い PR を closed にする。変えた数。 */
  closeMissingOpen(repoKey: string, openNumbers: number[], at: string): number
  /** これらのリポジトリの、開いている PR と closedSince 以降に更新された閉じた PR。開いている → 新しい順。 */
  listPulls(repoKeys: string[], closedSince: string): ForgePull[]
  /** CI が失敗している開いた PR の数。 */
  countFailingOpen(): number
  setRepoStatus(status: ForgeRepoStatus): void
  listRepoStatus(repoKeys: string[]): ForgeRepoStatus[]
}

export interface WorktreeRepository {
  /** 届いた git の状態で上書きする（無ければ作る）。片付け済みなら戻す。 */
  upsert(worktree: WorktreeUpsert): void
  findById(id: string): Worktree | null
  /** 新しく報告があった順。 */
  list(options: { host?: string; includeGone: boolean; limit: number }): Worktree[]
  /** 未コミットか、まだ push していないコミットがある作業コピー（片付け済みを除く）。新しい順。 */
  listWithLocalChanges(limit: number): Worktree[]
  /** 片付け済みにする。もう片付け済みなら false。 */
  markGone(id: string, at: string): boolean
}

// --- タスクのリース -----------------------------------------------------------------------

export interface LeaseClaim {
  nodeId: string
  sessionId: string
  actor: Actor
  leaseMs: number
  now: string
  expiresAt: string
}

export interface TaskLeaseRepository {
  /** いまのリース（解放済み・期限切れを含む）。live / free_reason は now と担当セッションの状態から決める。 */
  find(nodeId: string, now: string): TaskLease | null
  /**
   * 空いていれば（解放済み・期限切れ・担当セッションが ended、または同じセッションの取り直し）取得して true。
   * 他の生きた担当がいれば何も書かずに false。判定と書き込みは 1 文で行う（同時に来ても片方だけが通る）。
   */
  claim(claim: LeaseClaim): boolean
  /** そのセッションが持っている（解放していない）リースを、それぞれの長さだけ now から（until があればその時刻まで）延ばす。延ばした数。 */
  renewBySession(sessionId: string, now: string, until?: string): number
  /** 解放する。sessionId が null なら担当を問わず（人の強制解放）。解放したら true。 */
  release(nodeId: string, sessionId: string | null, at: string, by: Actor): boolean
  /** これらのセッションが生きたリースで持っているタスク（node_id）。作業コピーからタスクを引くため。 */
  listLiveBySessions(sessionIds: string[], now: string): Array<{ node_id: string; session_id: string }>
}

// --- チームメンバー台帳（0017_multi_user.sql、decisions §30） -----------------------------

export interface UserRepository {
  findByActor(actor: Actor): UserRecord | null
  list(options?: { status?: UserStatus }): UserRecord[]
  insert(user: UserRecord): void
  /** 設定の初期オーナー（humanName）を active な owner として確実に登録する（既存環境の自動引き継ぎ用）。 */
  ensureOwner(actor: Actor, displayName: string, now: string): UserRecord
  setStatus(actor: Actor, status: UserStatus, at: string): boolean
  setRole(actor: Actor, role: UserRole): boolean
  rename(actor: Actor, displayName: string): boolean
  countActiveOwners(): number
  isOwner(actor: Actor): boolean
}

// --- トークン・Web セッション -------------------------------------------------------------

export interface ApiTokenRecord {
  id: string
  token_sha256: string
  actor: Actor
  role: Role
  label: string | null
  /** 結び付いた端末名（0005_hosts.sql）。report_status で host を省いたときの既定値。 */
  host: string | null
  /** トークンを発行した人間の actor（`human:<name>`、0017_multi_user.sql）。 */
  issued_by?: Actor | null
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

/**
 * full はふつうのセッション。enroll は外からチケットで入った直後のもので、パスキーの登録しかできない
 * （0004_webauthn.sql）。チケットの URL が経路に漏れても、それだけではナレッジに届かないようにするため。
 */
export type WebSessionScope = 'full' | 'enroll'

export interface WebSessionRecord {
  id_sha256: string
  actor: Actor
  created_at: string
  last_seen_at: string
  expires_at: string
  scope: WebSessionScope
  /** パスキーで入ったときの、そのパスキー（webauthn_credentials.id）。取り消したら一緒に終わらせる。 */
  credential_id: string | null
}

/**
 * 平文のトークンはここに来ない。ハッシュ化と timing-safe 比較は auth 層の責任で、
 * repository はハッシュで行を引くだけ。
 */
export interface TokenRepository {
  insert(token: ApiTokenRecord): void
  /** ID でトークンを引く（取り消し済みも含む）。無ければ null。 */
  findById(id: string): ApiTokenRecord | null
  /** revoked_at が NULL のものだけ返す。 */
  findActiveBySha256(tokenSha256: string): ApiTokenRecord | null
  list(): ApiTokenRecord[]
  /** 有効なトークンの所有者（issued_by）を更新する。更新できたら true。 */
  updateIssuedBy(id: string, issuedBy: Actor): boolean
  revoke(id: string, at: string): boolean
  /** その人間本人、またはその人間が発行した（issued_by = actor）有効なトークンをすべて取り消す。取り消した数。 */
  revokeAllForUser(actor: Actor, at: string): number
  /** その人間本人、またはその人間が発行した有効なトークンの数。 */
  countActiveForUser(actor: Actor): number
  touch(id: string, at: string): void
  /** 取り消していない、端末名付きのトークンを端末ごとに数える。 */
  activeByHost(): Array<{ host: string; tokens: number; last_used_at: string | null }>

  insertWebSession(session: WebSessionRecord): void
  findWebSession(idSha256: string, now: string): WebSessionRecord | null
  touchWebSession(idSha256: string, at: string, expiresAt: string): void
  /**
   * ログアウトした Web セッションを消す。消せたら true。
   * 期限を今にずらすだけだと、時計が戻ったときや purge までの間に同じ Cookie が生き返る余地が残るため、行ごと消す。
   */
  deleteWebSession(idSha256: string): boolean
  /** enroll のセッションを full に上げる（パスキーを登録し終えたとき）。上げられたら true。 */
  upgradeWebSession(idSha256: string, credentialId: string): boolean
  /** そのパスキーで入ったセッションをすべて消す（パスキーを取り消したとき）。消した数。 */
  deleteWebSessionsByCredential(credentialId: string): number
  /**
   * その人の Web セッションを、keepIdSha256（今使っている端末）以外すべて消す（「ほかの端末をログアウト」）。消した数。
   * 接続トークン・OAuth の許可は Web のログインではないので消さない（別の画面で取り消す）。
   */
  deleteOtherWebSessions(actor: Actor, keepIdSha256: string): number
  /** その人の Web セッションをすべて消す（メンバー停止時の一括失効）。消した数。 */
  deleteAllWebSessionsByActor(actor: Actor): number
  /** その人の有効な Web セッションの数。 */
  countActiveWebSessionsByActor(actor: Actor, now: string): number
  /** 期限切れの Web セッションを消す。認証情報は履歴ではないので消してよい。 */
  purgeExpiredWebSessions(now: string): number
}

// --- パスキー（WebAuthn、0004_webauthn.sql） -------------------------------------------------

export type WebAuthnCredentialStatus = 'active' | 'revoked'

export interface WebAuthnCredentialRecord {
  /** ULID。画面と API はこれで指す（credential_id は認証器の値で長く、URL に載せにくい）。 */
  id: string
  actor: Actor
  /** 認証器が決めた ID（base64url）。 */
  credential_id: string
  /** COSE 形式の公開鍵（base64url）。 */
  public_key: string
  counter: number
  transports: string[]
  /** WebAuthn の user.id（base64url）。 */
  user_handle: string
  name: string
  backed_up: boolean
  status: WebAuthnCredentialStatus
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

/**
 * パスキーの行。署名の検証・チャレンジ・回数の判定は server の層が持ち、ここは行の読み書きと、
 * カウンタを「前より大きいときだけ」進める原子的な更新までを持つ。行は消さない（取り消しは status）。
 */
export interface WebAuthnRepository {
  insert(credential: WebAuthnCredentialRecord): void
  findById(id: string): WebAuthnCredentialRecord | null
  /** 状態を問わず引く（取り消し済みのパスキーで来たことを記録に残すため）。 */
  findByCredentialId(credentialId: string): WebAuthnCredentialRecord | null
  /** 生きているものを古い順に。actor を渡せばその人のものだけ。 */
  listActive(actor?: Actor): WebAuthnCredentialRecord[]
  countActive(actor?: Actor): number
  countActiveByActor(actor: Actor): number
  rename(id: string, name: string): boolean
  /** 生きているものだけを取り消す。取り消せたら true。 */
  revoke(id: string, at: string): boolean
  /** その人の有効なパスキーをすべて取り消す（メンバー停止時の一括失効）。取り消した数。 */
  revokeAllByActor(actor: Actor, at: string): number
  /**
   * ログインに使えたことを記録する。カウンタは前より大きいとき（どちらも 0 のままの認証器なら 0 のまま）だけ進め、
   * そうでなければ何も変えずに false を返す（複製された認証器の疑い）。比べて書くのを 1 文で行い、
   * 同じ応答を同時に 2 つ投げられても片方しか通らないようにする。
   */
  recordUse(id: string, newCounter: number, at: string): boolean
}

// --- OAuth（MCP の認可、0003_oauth.sql） -------------------------------------------------

/** 動的登録された公開クライアント（シークレットは持たない）。 */
export interface OAuthClientRecord {
  client_id: string
  /** いまは動的登録（dcr）だけ。CIMD を足すときに増やす。 */
  registration_type: 'dcr'
  client_name: string | null
  redirect_uris: string[]
  created_at: string
  created_ip: string | null
}

export interface OAuthCodeRecord {
  code_sha256: string
  client_id: string
  redirect_uri: string
  code_challenge: string
  resource: string
  scope: string
  actor: Actor
  approved_by: Actor
  created_at: string
  expires_at: string
  used_at: string | null
  grant_id: string | null
}

/** 認可コード 1 つの交換から始まるトークンの系列（family）。 */
export interface OAuthGrantRecord {
  id: string
  client_id: string
  actor: Actor
  scope: string
  resource: string
  approved_by: Actor
  created_at: string
  /** 系列の絶対期限。 */
  expires_at: string
  last_used_at: string | null
  revoked_at: string | null
  revoked_reason: string | null
}

export type OAuthTokenKind = 'access' | 'refresh'

export interface OAuthTokenRecord {
  token_sha256: string
  grant_id: string
  kind: OAuthTokenKind
  created_at: string
  expires_at: string
  used_at: string | null
  revoked_at: string | null
}

/** 一覧（Web の「接続中のアプリ」）の 1 行。grant にクライアントの名前を添える。 */
export interface OAuthGrantListItem extends OAuthGrantRecord {
  client_name: string | null
  redirect_uris: string[]
}

export type AuthEventOutcome = 'ok' | 'fail' | 'warn'

export interface AuthEventWrite {
  at: string
  kind: string
  outcome: AuthEventOutcome
  actor?: string | null
  client_id?: string | null
  ip?: string | null
  user_agent?: string | null
  detail?: string | null
}

export interface AuthEventRecord extends Required<AuthEventWrite> {
  seq: number
}

/**
 * OAuth のクライアント・認可コード・grant・トークンと、認証の記録。平文の秘密はここに来ない
 * （server の oauth 層がハッシュにしてから渡す）。判定（PKCE・期限・再利用の扱い）は oauth 層が行い、
 * ここは行の読み書きと「1 回だけ使う」の原子的な更新（0 行なら既に使われた）までを持つ。
 */
export interface OAuthRepository {
  insertClient(client: OAuthClientRecord): void
  findClient(clientId: string): OAuthClientRecord | null

  insertCode(code: OAuthCodeRecord): void
  findCode(codeSha256: string): OAuthCodeRecord | null
  /** 未使用のときだけ used_at と grant_id を入れる。入れられたら true（2 回目は false）。 */
  markCodeUsed(codeSha256: string, at: string, grantId: string): boolean

  insertGrant(grant: OAuthGrantRecord): void
  findGrant(id: string): OAuthGrantRecord | null
  /** 取り消しておらず、期限内の grant を新しい順に。 */
  listActiveGrants(now: string): OAuthGrantListItem[]
  touchGrant(id: string, at: string): void
  /** grant と、ぶら下がる全トークンを取り消す。取り消せたら true。 */
  revokeGrant(id: string, at: string, reason: string): boolean
  /** その人が同意した（approved_by = actor）有効な grant と配下トークンをすべて取り消す。取り消した grant の数。 */
  revokeGrantsByApprover(actor: Actor, at: string, reason: string): number
  /** その人が同意した有効な grant の数。 */
  countActiveGrantsByApprover(actor: Actor, now: string): number

  insertToken(token: OAuthTokenRecord): void
  findToken(tokenSha256: string): OAuthTokenRecord | null
  /** 未使用・未取り消しのときだけ used_at を入れる（refresh のローテーション）。入れられたら true。 */
  markTokenUsed(tokenSha256: string, at: string): boolean
  revokeToken(tokenSha256: string, at: string): boolean
  /** grant は生かしたまま、ぶら下がる生きたトークンをすべて取り消す（リフレッシュの再送の猶予で、先に出した組を無効にする）。 */
  revokeGrantTokens(grantId: string, at: string): number
  /** grant の生きている（未使用・未取り消し・期限内）リフレッシュトークンの数。テストと点検用。 */
  countLiveRefreshTokens(grantId: string, now: string): number

  /**
   * 期限切れの認証情報を消す: 期限を過ぎたコードとトークン、一度も交換されないまま
   * staleClientBefore より前に登録されたクライアント。grant は誰がいつ許可したかの記録なので残す。
   */
  purgeExpired(now: string, staleClientBefore: string): { codes: number; tokens: number; clients: number }

  /** 認証の記録を追記する（UPDATE / DELETE はトリガが止める）。 */
  appendEvent(event: AuthEventWrite): void
  /** 新しい順。before は seq（ページ送り）。 */
  listEvents(options: { limit: number; before?: number }): AuthEventRecord[]
  /** olderThan より古い記録を消す（90 日を過ぎたものだけ。トリガがそれより新しいものを止める）。 */
  purgeEventsOlderThan(olderThan: string): number
}

// --- 変更ログ・冪等性 ---------------------------------------------------------------

export interface ChangeLogWrite {
  at: string
  kind: ChangeKind
  node_id: string
  revision_id: string | null
  path: string
  actor: Actor
  payload?: unknown
}

export interface ActivityListOptions {
  view: 'node' | 'all'
  actions: readonly ActivityAction[]
  limit: number
  /** その人の操作だけ。agents は、版に持ち主の記録が無い古い行を拾うための、その人のエージェント。 */
  member?: { actor: Actor; agents: readonly Actor[] }
  /** view=all の続き。この seq より前を読む。 */
  beforeSeq?: number
}

/** change_log の 1 行に、指す版・親の版・今の head を突き合わせたもの。 */
export interface ActivityRow {
  seq: number
  at: string
  action: ActivityAction
  actor: Actor
  path: string
  payload: Record<string, unknown> | null
  revision: {
    id: string
    rev: number
    state: RevisionState
    title: string | null
    tldr: string
    message: string | null
    author: Actor
    sponsor: Actor | null
  } | null
  node: { id: string; path: string; kind: string; title: string | null; tldr: string; rev: number; status: NodeStatus }
}

export interface ChangeLogRepository {
  /** 追記して seq を返す。 */
  append(entry: ChangeLogWrite): number
  /** seq より後ろを古い順に。SSE とミラーが続きから読むため。 */
  listSince(seq: number, limit: number): ChangeEntry[]
  /** ダッシュボード用。新しい順。 */
  listRecent(limit: number): ChangeEntry[]
  /**
   * 「最近の更新」（GET /api/activity）。操作の呼びわけは SQL の中で導き、絞り込みとページ送りを SQL に任せる
   * （画面側で間引くと 1 ページが空になったり、続きの位置がずれたりするため）。
   */
  listActivity(options: ActivityListOptions): { items: ActivityRow[]; next_seq: number | null }
  latestSeq(): number
  /**
   * そのパスから最後に移動したノード（change_log の moved）。古いパスで引いて見つからないときに、
   * 「どこへ移ったか」を伝えるため（パスの転送は持たないので、エージェントが同じパスに作り直さないように）。
   */
  findLastMoveFrom(path: string): { node_id: string; at: string; actor: string } | null
}

/** 完全に消すときの墓標の中身（0020_purge.sql）。 */
export interface PurgeWrite {
  node_id: string
  path: string
  title?: string
  kind: string
  status_before: 'deprecated' | 'archived'
  revisions: number
  purged_by: Actor
  reason: string
  purged_at: string
}

/** 完全に消す（decisions §35）。消してよいかの判断は core、ここは数えることと消すことだけ。 */
export interface PurgeRepository {
  /** 消すのを断る理由（生きたノードからの関係・リンク、セッションの記録）。 */
  blockers(nodeId: string, path: string): PurgeBlocker[]
  counts(nodeId: string): { revisions: number; proposals: number; attachments: number }
  /** 墓標を書き、許可を入れて消し、許可を外す。transaction の中で呼ぶ。 */
  purge(write: PurgeWrite): PurgeRecord
  list(options: { limit: number; before?: number }): { items: PurgeRecord[]; next_before: number | null }
  /** そのパスで最後に消したもの。消したパスを引かれたときに、誰が・いつ・なぜ消したかを伝えるため。 */
  findLastByPath(path: string): PurgeRecord | null
  /** seq より後ろを古い順に。ミラーが消したノードのファイルを外すため（change_log の行も消えるので）。 */
  listSince(seq: number, limit: number): PurgeRecord[]
}

export interface IdempotencyRecord {
  actor: Actor
  key: string
  tool: string
  request_sha256: string
  response: unknown
  created_at: string
}

export interface IdempotencyRepository {
  find(actor: Actor, key: string): IdempotencyRecord | null
  save(record: IdempotencyRecord): void
  /** 期限より古い key を消す。版ではないので消してよい。 */
  purgeOlderThan(at: string): number
}

// --- まとめ -----------------------------------------------------------------------

// --- 添付ファイル（0008_files、decisions §22） ------------------------------------------

/**
 * files の行と node_files の索引。行は消さない（状態だけを変える）。実体（/data のファイル）は
 * core/src/files/store.ts が持ち、ここは知らない。
 */
export interface FileRepository {
  insert(file: FileRecord): void
  findById(id: string): FileRecord | null
  findByIds(ids: string[]): FileRecord[]
  findBySha(sha256: string): FileRecord[]
  /** 状態を変える。purged からは戻さない（トリガも止める）。変わったら true。 */
  setStatus(id: string, status: FileStatus, at: string): boolean
  /** 同じ中身の行のうち、まだ実体が要る（purged でない）もの。 */
  countLiveBySha(sha256: string): number
  /** 実体が要る中身の合計バイト数（同じ sha256 は 1 回だけ数える）。容量の上限の判定に使う。 */
  storedBytes(): number
  /** その作者が上げた、実体が要る行の合計バイト数（同じ中身でも行ごとに数える）。 */
  bytesBy(actor: string): number
  /** head の本文が指している添付（node_files から）。 */
  listForNode(nodeId: string): FileRecord[]
  /** その添付を head の本文が指している生きたノード（node_files の逆引き。保管済みは node_files が空なので出ない）。 */
  nodesUsing(fileId: string, limit: number): Array<{ node_id: string; path: string }>
  /** node_files を作り直す（head が変わるたび。relations と同じく head から導く索引）。 */
  replaceNodeFiles(nodeId: string, fileIds: string[]): void
  /** どのノードの head からも指されていない、生きている行（新しい順）。includeArchived で保管済みも含める。 */
  listUnreferenced(limit: number, options?: { includeArchived?: boolean }): FileRecord[]
  /**
   * 本文にこの添付の URL（`/files/<id>`）が書かれているもの（完全に消す前の確かめ、decisions §38）。
   * heads は保管済みを含むすべてのノードの head（node_files は保管済みのノードを空にするが、戻せば見えるため）、
   * proposals は承認待ちの提案、oldRevisions はそれ以外の版の数。
   */
  referencesInBodies(id: string, limit: number): {
    heads: Array<{ node_id: string; path: string; status: string }>
    proposals: Array<{ node_id: string; path: string; revision_id: string }>
    oldRevisions: number
  }
  /** 完全に消した記録を足す（追記のみ、0022）。 */
  logPurge(record: Omit<FilePurgeRecord, 'seq'>): FilePurgeRecord
}

// --- 取り込みの出所（0010_import_origins、decisions §26） -----------------------------------

export interface ImportOriginRecord {
  id: string
  node_id: string
  revision_id: string
  origin_id: string | null
  origin_rev: number | null
  origin_path: string | null
  source_name: string
  exported_by: string | null
  upload_sha256: string
  imported_by: Actor
  imported_at: string
  /** 送り手から受け取ったタグ（読み替えた後、source:import を除く。0011）。古い行は null。 */
  origin_tags: string[] | null
}

/** 取り込んだノードの出所。追記のみ（トリガが UPDATE / DELETE を止める）。 */
export interface ImportOriginRepository {
  insert(record: ImportOriginRecord): void
  /**
   * 送り手の id の記録を新しい順に（再取り込みの照合）。照合は送り手の表示名と prefix も見るので、最新の 1 行だけでは
   * 足りない（別の送り手が同じ id を名乗った行が新しく入っていても、元の送り手の行を見つけられるように）。
   */
  listByOrigin(originId: string, limit: number): ImportOriginRecord[]
  /**
   * 同じ送り手の表示名で取り込んだ記録を新しい順に（送り手のバンドルから無くなったノードの報告、decisions §47）。
   * 表示名は本人確認ではないので、報告にだけ使い、ノードを書き換える判断には使わない。
   */
  listBySender(exportedBy: string, limit: number): ImportOriginRecord[]
  /** そのノードに書いた、送り手を問わない最新の記録（受け手が後から編集したかの判定）。 */
  latestForNode(nodeId: string): ImportOriginRecord | null
  /** 取り込んで作った・更新したことのあるノードか（MCP の fetch_node が非信頼として示す）。 */
  isImported(nodeId: string): boolean
}

// --- 内容の近さ（decisions §27） ---------------------------------------------------------

export interface EmbeddingRow {
  node_id: string
  model: string
  dims: number
  content_hash: string
  /** L2 正規化済み。 */
  vector: Float32Array
  updated_at: string
}

export interface EmbeddingRepository {
  /** そのモデルで計算済みのベクトル（生きているノードの分だけ）。 */
  loadVectors(model: string): EmbeddingRow[]
  upsertVector(row: EmbeddingRow): void
  deleteVector(nodeId: string): void
  /** 別のモデルの行と保管済みノードの行を消す。消した行数。 */
  purgeStale(model: string): number
  /** 人が「別物として扱う」とした組（a_id < b_id）。 */
  listDismissals(): Array<{ a_id: string; b_id: string }>
  addDismissal(aId: string, bId: string, actor: string, at: string): void
  removeDismissal(aId: string, bId: string): void
}

/** 人が状況画面に置くピン（decisions §45）。ノードの版の外にある人ごとの目印。 */
export interface PinRepository {
  /** 置いた新しい順。保管（archived）したノードは除く。 */
  list(actor: string): Array<{ node_id: string; created_at: string }>
  /** 保管したノードの分も含めた行数（上限の判定用）。 */
  count(actor: string): number
  has(actor: string, nodeId: string): boolean
  add(actor: string, nodeId: string, at: string): void
  remove(actor: string, nodeId: string): void
}

/** 読まれ方の集計の 1 行（ノード × 読み手 or 書き手）。 */
export interface UsageCountRow {
  node_id: string
  actor: string
  /** 全期間の回数 */
  total: number
  /** 期間内（since 以降）の回数 */
  recent: number
  last_at: string
}

/** 読まれ方の一覧に使う、本文を除いたノード。 */
export interface UsageNodeRow {
  id: string
  path: string
  kind: string
  title: string | null
  tldr: string
  status: NodeStatus
  tags: string[]
  /** head の版の作者（最後に変えた人） */
  author: string
  created_at: string
  updated_at: string
}

/** 読まれ方（decisions §57、0027_node_reads）。読んだ回数は日ごとの集計、変えた回数は版から数える。 */
export interface UsageRepository {
  /** 読んだことを記録する。最後の記録から minGapMs 以内なら数えず false。 */
  recordRead(nodeId: string, actor: string, at: string, minGapMs: number): boolean
  /** 読んだ回数。sinceDay は YYYY-MM-DD。nodeId を渡せばそのノードだけ。 */
  readCounts(sinceDay: string, nodeId?: string): UsageCountRow[]
  /** 反映された版の数（作成を含む）。sinceIso は ISO 時刻。 */
  editCounts(sinceIso: string, nodeId?: string): UsageCountRow[]
  /** 最初に読んだことを記録した時刻（計測の始まり）。まだ無ければ null。 */
  trackingSince(): string | null
  /** 全ノード（保管済みも含む、本文なし）。 */
  listNodes(): UsageNodeRow[]
}

/** リンクカードの控え（0025_link_cards、decisions §48）。外のページの文字で、信用しない。 */
export interface LinkCardRow {
  url_key: string
  url: string
  state: 'ok' | 'failed' | 'blocked'
  provider: 'og' | 'x' | 'youtube'
  site_name: string | null
  title: string | null
  description: string | null
  author: string | null
  error_code: string | null
  fetched_at: string
  expires_at: string
  /** 置き場の画像の JSON 配列（[{sha256, mime, width, height}]、最大 4 枚）。0026。 */
  images: string | null
  /** 投稿の中身の種類。video なら images は表紙。0026。 */
  media: 'photo' | 'video' | null
}

export interface LinkCardRepository {
  getMany(urlKeys: string[]): LinkCardRow[]
  upsert(row: LinkCardRow): void
  /** 期限が before より前に切れた控えを消す。 */
  deleteExpiredBefore(before: string): number
  /** 控えが指している画像の sha256（置き場の掃除用）。 */
  referencedMedia(): { images: Set<string>; videos: Set<string> }
}

/** インスタンスの設定 1 件（0028_instance_settings、decisions §62）。value は JSON の文字列。 */
export interface InstanceSettingRow {
  key: string
  value: string
  updated_by: string
  updated_at: string
}

export interface SettingsRepository {
  get(key: string): InstanceSettingRow | null
  set(row: InstanceSettingRow): void
}

export interface Repositories {
  users: UserRepository
  nodes: NodeRepository
  files: FileRepository
  importOrigins: ImportOriginRepository
  embeddings: EmbeddingRepository
  pins: PinRepository
  usage: UsageRepository
  settings: SettingsRepository
  linkCards: LinkCardRepository
  revisions: RevisionRepository
  search: SearchRepository
  sessions: SessionRepository
  worktrees: WorktreeRepository
  forge: ForgeRepository
  leases: TaskLeaseRepository
  tokens: TokenRepository
  oauth: OAuthRepository
  webauthn: WebAuthnRepository
  changeLog: ChangeLogRepository
  idempotency: IdempotencyRepository
  purges: PurgeRepository
  /**
   * 1 つの書き込み（版の INSERT + head の更新 + 索引 + change_log）を不可分にする。
   * 中で投げれば全部戻る。
   */
  transaction<T>(work: (repos: Repositories) => T): T
}
