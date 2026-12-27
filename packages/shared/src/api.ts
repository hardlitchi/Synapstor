import { z } from 'zod'
import { HumanActorSchema, UserRoleSchema, type Actor, type Role, type UserRecord, type UserRole } from './actor.js'
import type { SynapstorErrorShape } from './errors.js'
import { LIMITS } from './limits.js'
import { EDGE_TYPES, NODE_STATUSES, TREE_STATUSES, type EdgeType, type Lifecycle, type NodeMeta, type NodeStatus } from './node.js'
import { REVISION_STATES, type Revision, type RevisionState, type RevisionSummary } from './revision.js'
import { HOST_NAME_PATTERN, SESSION_STATES, type Session, type SessionEvent, type SessionLiveness } from './session.js'
import type { FileRecord } from './files.js'
import type { TaskLease } from './lease.js'
import { DECISION_OVERDUE_DAYS, type TodoState, type TodoSummary } from './todo.js'
import type { Worktree } from './worktree.js'
import type { ForgeType, PullView } from './forge.js'
import type { DesignView, InvalidDesignView } from './design.js'
import { ArchiveNodeInput, CreateNodeInput, GRAPH_DIRECTIONS, ProposeMutationInput } from './tools/schemas.js'

/**
 * REST API（/api）の入出力。一覧は docs/design/api.md。
 *
 * 書き込みの本文は MCP ツールと同じ形にしている。Web とエージェントの書き込みが
 * 同じ検証・同じガバナンスを通ることを、型の段階で揃えておくため。
 * 違いは ref が URL に入ることと、Web では reason を省略できることだけ。
 *
 * リクエストは zod（サーバーで検証する）、レスポンスは型だけ（サーバーが組み立てる）。
 */

// --- 共通 -----------------------------------------------------------------------

export interface ApiErrorResponse {
  error: SynapstorErrorShape
}

// --- 認証 -----------------------------------------------------------------------

/** GET /api/auth/me。画面は起動時にこれを呼び、401 ならログインの案内を出す。 */
export interface AuthMeResponse {
  actor: Actor
  role: Role
  via: 'cookie' | 'bearer'
  /** 表示名（users.display_name、0017_multi_user.sql）。 */
  display_name?: string
  /** チーム内での役割（'owner' | 'member'）。人のログイン時のみ。 */
  user_role?: UserRole
  /** メンバー管理（招待・停止・再開）ができるオーナーか。 */
  is_owner?: boolean
  /** 責任主体（人間は自分自身、エージェントはスポンサーの human:<name>）。 */
  sponsor?: Actor | null
  /**
   * Cookie のセッションの用途（Cookie のときだけ）。enroll は外からチケットで入った直後で、
   * パスキーを登録するまでほかの操作はできない。画面はこれを見て「パスキーを登録」に固定する。
   */
  scope?: 'full' | 'enroll'
  /**
   * enroll のセッションだけ。このセッションから別の端末（スマホ）へ渡すログイン URL を出せるか。
   * 出せるのはパスキーがまだ 1 つも無い初期設定のときだけで、復旧（パスキーがあるのに --recover で入った）では false。
   */
  handoff_available?: boolean
}

// --- チームメンバー管理（decisions §30、0017_multi_user.sql） ----------------------------

/** POST /api/users（オーナーだけ）。新しい人間メンバーを台帳に登録し、招待用のログイン URL を発行する。 */
export const CreateUserRequest = z.object({
  /** `human:<name>` または `<name>`（小文字英数と . _ -）。 */
  actor: z.string().trim().min(1).max(70),
  display_name: z.string().trim().min(1).max(64).optional(),
  role: UserRoleSchema.optional(),
})
export type CreateUserRequest = z.infer<typeof CreateUserRequest>

/** POST /api/auth/tickets の本文。オーナーは actor を指定して他メンバー宛ての招待・復旧 URL を出せる。 */
export const IssueTicketRequest = z.object({
  actor: z.string().trim().min(1).max(70).optional(),
  recover: z.boolean().optional(),
})
export type IssueTicketRequest = z.infer<typeof IssueTicketRequest>

export interface UserSummary extends UserRecord {
  /** 有効なパスキーの数。0 ならまだ初回登録（招待 URL からの enroll）が済んでいない。 */
  passkeys: number
  /** 有効な Web セッションの数。 */
  active_sessions: number
  /** 本人または配下エージェントの有効な静的トークンの数。 */
  active_tokens: number
  /** このメンバーが同意した有効な OAuth 接続の数。 */
  active_grants: number
}

/** GET /api/users（ログイン中の人間全員）。 */
export interface ListUsersResponse {
  items: UserSummary[]
}

/** POST /api/users の応答。登録したメンバーと、そのまま渡せる 1 回限りの招待ログイン URL。 */
export interface CreateUserResponse {
  user: UserRecord
  login_url?: string
  expires_at?: string
  handoff?: LoginHandoffKind
}

/** POST /api/users/:actor/suspend（オーナーだけ）の応答。1 トランザクションで失効させた件数。 */
export interface SuspendUserResponse {
  user: UserRecord
  revoked: {
    passkeys: number
    web_sessions: number
    api_tokens: number
    oauth_grants: number
  }
}

/**
 * 別の端末へ渡すログイン URL の先で、何ができるか。
 * passkey: URL が https（か手元で試すループバック）なので、開いた端末でパスキーを登録・使用できる。
 * login: 閉じたネットワークの http など。ブラウザが WebAuthn を許さないので、ログインの受け渡しだけ。
 */
export type LoginHandoffKind = 'passkey' | 'login'

// --- パスキー -----------------------------------------------------------------------

/** GET /api/auth/passkeys の 1 行。公開鍵や資格情報の ID は返さない（画面では使わないため）。 */
export interface PasskeySummary {
  id: string
  name: string
  created_at: string
  last_used_at: string | null
  /** 同期されるパスキー（iCloud キーチェーンなど）か。 */
  backed_up: boolean
  transports: string[]
}

export interface ListPasskeysResponse {
  items: PasskeySummary[]
  /** パスキーが結びつくドメイン（RP ID）。publicUrl のホスト名か、無ければ localhost。 */
  rp_id: string
  /** この要求がこの端末から直接来たか。最後の 1 つを取り消せるのはこのときだけ。 */
  local: boolean
  /** 「スマホで追加」で出す URL の先でパスキーを登録できるか（http の閉じたネットワークでは login）。 */
  handoff: LoginHandoffKind
}

/** POST /api/auth/sessions/revoke-others の応答。今の端末のほかに終えた Web のログインの数。 */
export interface RevokeOtherSessionsResponse {
  ended: number
}

/** POST /api/auth/passkeys/register/verify の応答。 */
export interface PasskeyRegisteredResponse {
  passkey: PasskeySummary
  /**
   * この端末から Web 画面を続けて使えるか。外からの要求で SYNAPSTOR_EXPOSE=connector のときは false
   * （登録はできたが、Web は外に出していない）。画面は完了の案内だけを出す。
   */
  web_available: boolean
}

/** GET /api/oauth/grants の 1 行（Web の「接続中のアプリ」）。OAuth で許可した接続。 */
export interface OAuthGrantSummary {
  id: string
  client_id: string
  /** クライアントの自己申告の名前。 */
  client_name: string | null
  /** 戻り先のホスト（claude.ai など）。 */
  redirect_hosts: string[]
  actor: Actor
  scopes: string[]
  approved_by: Actor
  created_at: string
  last_used_at: string | null
  expires_at: string
}

export interface ListOAuthGrantsResponse {
  /** OAuth が有効か（publicUrl が無いと無効）。 */
  enabled: boolean
  items: OAuthGrantSummary[]
}

// --- 接続トークン（api_tokens） ------------------------------------------------------

/**
 * GET /api/tokens の 1 行（Web の「接続トークン」）。
 * 平文や SHA-256 ハッシュは含めない。
 */
export interface ApiTokenSummary {
  id: string
  actor: Actor
  role: Role
  label: string | null
  host: string | null
  /** トークンの所有者（発行・管理する人間の actor `human:<name>`）。0017 より前のエージェントトークンは null。 */
  issued_by: Actor | null
  created_at: string
  last_used_at: string | null
}

/** GET /api/tokens（人の Cookie だけ）。有効な（取り消されていない）接続トークン一覧。 */
export interface ListApiTokensResponse {
  items: ApiTokenSummary[]
}

/** POST /api/tokens/:id/owner（オーナーの Cookie だけ）。エージェントトークンの所有者を設定・変更する。 */
export const UpdateTokenOwnerRequest = z.object({
  /** 所有者にするアクティブなメンバー（`human:<name>` または `<name>`）。 */
  owner: z.string().trim().min(1).max(70),
})
export type UpdateTokenOwnerRequest = z.infer<typeof UpdateTokenOwnerRequest>

/** POST /api/tokens/:id/owner の応答。 */
export interface UpdateTokenOwnerResponse {
  token: ApiTokenSummary
}

/** GET /api/auth/events の 1 行。秘密は入らない。 */
export interface AuthEventItem {
  seq: number
  at: string
  kind: string
  outcome: 'ok' | 'fail' | 'warn'
  actor: string | null
  client_id: string | null
  ip: string | null
  user_agent: string | null
  detail: string | null
}

export interface ListAuthEventsResponse {
  items: AuthEventItem[]
  /** 続きがあるときの before に渡す seq。 */
  next_before: number | null
}

/** POST /api/auth/tickets（人だけ）。別の端末でログインするための 1 回限りの URL。 */
export interface LoginTicketResponse {
  login_url: string
  expires_at: string
  /** login_url を開いた端末でパスキーを登録できるか（ListPasskeysResponse.handoff と同じ決め方）。 */
  handoff: LoginHandoffKind
}

// --- 端末をつなぐ（synapstor connect） ------------------------------------------------

/**
 * `synapstor connect` が設定を書けるクライアント。トークンはクライアントごとに 1 本発行する
 * （どの製品が書いたかが版とダッシュボードに残るように。AGENTS.md の約束と同じ）。
 */
export const CONNECT_CLIENTS = ['claude-code', 'gemini-cli', 'copilot-cli', 'antigravity', 'codex'] as const
export type ConnectClient = (typeof CONNECT_CLIENTS)[number]

/** POST /api/connect-codes（人だけ）。端末をつなぐための 1 回限りのコード。 */
export const CreateConnectCodeRequest = z.object({
  /** 決めておくなら端末名。省けば端末側（hostname）で決める。 */
  host: z.string().max(253).optional(),
})
export type CreateConnectCodeRequest = z.infer<typeof CreateConnectCodeRequest>

export interface ConnectCodeResponse {
  code: string
  expires_at: string
  /** 端末で打つコマンド（URL とコードが入っている）。 */
  command: string
  /**
   * synapstor コマンドを入れない端末で打つコマンド（sh・git・curl だけで動く軽量フックを落として connect する。decisions §29）。
   * 古いサーバーには無い。
   */
  script_command?: string
  /** 軽量フック（/oauth/connect/hook.sh）の sha256。落としたものと照らせるように画面に出す。 */
  script_sha256?: string
  host: string | null
}

/** POST /oauth/connect（コードを持つ端末の CLI から。Cookie もトークンも要らない）。 */
export const ExchangeConnectCodeRequest = z.object({
  code: z.string().min(1).max(40),
  host: z.string().max(253).optional(),
  clients: z.array(z.enum(CONNECT_CLIENTS)).min(1).max(CONNECT_CLIENTS.length),
})
export type ExchangeConnectCodeRequest = z.infer<typeof ExchangeConnectCodeRequest>

export interface ExchangeConnectCodeResponse {
  mcp_url: string
  host: string
  tokens: Array<{ client: ConnectClient; actor: Actor; token: string; id: string }>
  /** つなぎ直しで取り消した、同じ actor・端末名の前のトークンの数。 */
  revoked: number
}

/** クエリ文字列の `a,b,c` を配列に。空要素は捨てる。 */
// 要素のスキーマは文字列を受け取るものに限る（split の結果を pipe で渡すので、zod 4 は入力の型まで照合する）
const csv = <T extends z.ZodType<unknown, string>>(item: T) =>
  z
    .string()
    .transform((value) => value.split(',').map((part) => part.trim()).filter(Boolean))
    .pipe(z.array(item))

const limit = (max: number) => z.coerce.number().int().min(1).max(max)

// --- ノード -----------------------------------------------------------------------

/** GET /api/nodes */
export const ListNodesQuery = z.object({
  query: z.string().max(200).optional(),
  kind: z.string().max(32).optional(),
  tags: csv(z.string().max(LIMITS.tagMaxChars)).optional(),
  status: csv(z.enum(NODE_STATUSES)).optional(),
  path_prefix: z.string().max(LIMITS.pathMaxChars).optional(),
  limit: limit(100).optional(),
  cursor: z.string().max(200).optional(),
})
export type ListNodesQuery = z.infer<typeof ListNodesQuery>

/** 一覧の 1 件。search_index の 1 行と同じ欄に、画面用の数個を足したもの。 */
export type NodeSummary = Pick<NodeMeta, 'id' | 'kind' | 'path' | 'status' | 'rev' | 'tags' | 'tldr' | 'title' | 'author' | 'updated_at'>

export interface ListNodesResponse {
  items: NodeSummary[]
  /** 不透明な文字列。null なら終わり。 */
  next_cursor: string | null
  /** 概数。FTS の件数を正確に数えると遅いため。 */
  total_est: number
}

/**
 * GET /api/tree。木の 1 段だけを返す（parent を省くと最上段）。
 *
 * 一覧（/api/nodes）を全部読んで画面で木に組むと、ノードが増えるほど最初の表示が重くなり、
 * 上限（limit ≤ 100）で切ると木から消えたノードを開けなくなる。そこで木は段ごとに、
 * 開いたときに読む。保管済みは木に出さない（同じパスに新しいノードがあり得て、段が二重になるため）。
 */
export const TreeQuery = z.object({
  parent: z.string().max(LIMITS.pathMaxChars).optional(),
  /**
   * 見せる status（`draft,deprecated`）。省くと draft / active / deprecated 全部。空は不可（何も出ない木は
   * 絞り込みでなく誤りなので）、archived は指定できない。段の子・descendants・total もこの絞り込みで数える。
   */
  status: csv(z.enum(TREE_STATUSES))
    .refine((items) => items.length > 0, 'status は 1 つ以上指定します')
    .optional(),
})
export type TreeQuery = z.infer<typeof TreeQuery>

export interface TreeChild {
  /** 段の名前（`auth-flow`）。 */
  name: string
  /** `/architecture/auth-flow` */
  path: string
  /** その段に置かれたノード。段だけでノードが無いこともある（`/a/b` だけがあるときの `/a`）。 */
  node: NodeSummary | null
  /** この段より下にあるノードの数。0 なら開く印を出さない。 */
  descendants: number
}

export interface TreeResponse {
  /** 正規化した parent（最上段は ''）。 */
  parent: string
  /** 段（子を持つもの）が先、葉が後。中はそれぞれ名前順。 */
  children: TreeChild[]
  /** 木に出るノードの総数（保管済みを除く）。見出しの件数に使う。 */
  total: number
}

/**
 * GET /api/nodes/lookup。パスか id から、保管済みでないノードの 1 行を引く。
 * 本文のリンク（パスで書かれる）と関係（id で持つ）を、一覧を全部読まずに名前へ直すため。
 */
export const LookupNodesQuery = z.object({
  paths: csv(z.string().max(LIMITS.pathMaxChars))
    .refine((items) => items.length <= LIMITS.lookupMax, `${LIMITS.lookupMax} 件までです`)
    .optional(),
  ids: csv(z.string().max(26))
    .refine((items) => items.length <= LIMITS.lookupMax, `${LIMITS.lookupMax} 件までです`)
    .optional(),
})
export type LookupNodesQuery = z.infer<typeof LookupNodesQuery>

export interface LookupNodesResponse {
  /** 見つかったものだけ。並びは問わない（呼び手が path / id で引き直す）。 */
  items: NodeSummary[]
}

/**
 * GET /api/nodes/resolve?path=。画面の `/p/<パス>`（パスで開くリンク）の解決（decisions §35）。
 *
 * lookup と違い、保管済み（削除）のノードと移動の行き先も返す。パスのリンクは人どうしで共有するので、
 * 黙って「見つかりません」にすると、移動・削除された先を受け手が探し回ることになるため。
 * 生きたノードがそのパスにあればそれを、無ければ最後に保管されたもの、それも無ければ最後の移動の行き先。
 */
export const ResolveNodeQuery = z.object({ path: z.string().min(1).max(LIMITS.pathMaxChars) })
export type ResolveNodeQuery = z.infer<typeof ResolveNodeQuery>

export interface ResolveNodeResponse {
  node: NodeSummary
  /** そのパスから移動して来たとき。画面は新しいパスへ置き換え、移動したことを知らせる。 */
  moved?: { from: string; at: string; by: string }
}

/** GET /api/nodes/:id */
export const GetNodeQuery = z.object({
  rev: z.coerce.number().int().min(1).optional(),
})
export type GetNodeQuery = z.infer<typeof GetNodeQuery>

export interface OutlineEntry {
  depth: number
  text: string
  anchor: string
  /** 節（見出しの行から次の同格以上の見出しの手前まで）の文字数。fetch_node の outline で読む節を選ぶ目安。 */
  chars?: number
}

export interface BacklinkEntry {
  node_id: string
  path: string
  type: EdgeType
}

export interface GetNodeResponse {
  node: NodeMeta
  body: string
  outline: OutlineEntry[]
  backlinks: BacklinkEntry[]
  /** このノードに積まれている未処理の提案の数。画面で「承認待ち」を出すため。 */
  pending_proposals: number
  /** task の担当（claim_task）。一度も取られていなければ null。task 以外では null。 */
  lease: TaskLease | null
  /** 保管済みのノードだけに付く。誰が・いつ・なぜ保管（削除）したか。 */
  archived?: ArchiveRecord
  /** 引退（deprecated）したノードだけに付く。誰が・いつ・なぜ引退にしたか、後継。 */
  deprecated?: RetireRecord
}

// --- つながり（グラフ） -------------------------------------------------------------

/** GET /api/graph。get_graph と同じ引数を、クエリ文字列で受ける形にしたもの。 */
export const GraphQuery = z.object({
  ref: z.string().min(1).max(LIMITS.pathMaxChars).optional(),
  depth: z.coerce.number().int().min(1).max(LIMITS.graphDepthMax).optional(),
  direction: z.enum(GRAPH_DIRECTIONS).optional(),
  types: csv(z.enum(EDGE_TYPES)).optional(),
  kind: z.string().max(32).optional(),
  tags: csv(z.string().max(LIMITS.tagMaxChars)).optional(),
  path_prefix: z.string().max(LIMITS.pathMaxChars).optional(),
  /** その人（human:<name>）か、その人のエージェントが作ったノードだけ（decisions §61）。起点は条件に合わなくても残る。 */
  member: HumanActorSchema.optional(),
  limit: limit(LIMITS.graphNodesWebMax).optional(),
})
export type GraphQuery = z.infer<typeof GraphQuery>

/** グラフの頂点。一覧の 1 行と同じ欄に、起点からの段数を足したもの。 */
export type GraphNode = Pick<NodeMeta, 'id' | 'kind' | 'path' | 'status' | 'rev' | 'tags' | 'tldr' | 'title'> & {
  /** 起点からの段数（起点は 0）。全体表示では付かない。 */
  depth?: number
}

/** 辺。向きは relations 索引のまま（src が dst を指している）。 */
export interface GraphEdge {
  src: string
  dst: string
  type: EdgeType
}

export interface GraphResponse {
  /** 起点のノード id。全体表示では null。 */
  root: string | null
  nodes: GraphNode[]
  /** nodes に含まれるノードどうしの辺だけ。 */
  edges: GraphEdge[]
  /** 条件に合うノードの数（limit で切る前）。 */
  total_nodes: number
  /** limit で切ったか。 */
  truncated: boolean
}

/** POST /api/nodes */
export const CreateNodeRequest = CreateNodeInput
export type CreateNodeRequest = z.infer<typeof CreateNodeRequest>

/** POST /api/nodes/:id/mutations */
export const MutateNodeRequest = ProposeMutationInput.omit({ ref: true }).extend({
  reason: z.string().max(LIMITS.reasonMaxChars).optional(),
})
export type MutateNodeRequest = z.infer<typeof MutateNodeRequest>

/** POST /api/nodes/:id/archive */
export const ArchiveNodeRequest = ArchiveNodeInput.omit({ ref: true })
export type ArchiveNodeRequest = z.infer<typeof ArchiveNodeRequest>

/**
 * 引退（status deprecated、decisions §28）の記録。rev は deprecated になった版（それ以降ずっと deprecated）。
 * 後継（successors）は、このノードを supersedes に入れている生きたノード。
 */
export interface RetireRecord {
  rev: number
  revision_id: string
  at: string
  by: string
  reason: string | null
  lifecycle: Lifecycle | null
  successors: Array<{ node_id: string; path: string }>
}

/**
 * 保管（削除）の記録。保管済みのノードでは head の版がそのまま保管の版なので、別の表を持たずに
 * その版の作者・日時・理由（message）を読む。版は追記のみ（decisions §6）なので、書き換えられない記録になる。
 */
export interface ArchiveRecord {
  rev: number
  revision_id: string
  at: string
  /** 版の author と同じ書きかた（human:<名前> / agent:<名前>）。 */
  by: string
  reason: string | null
}

/**
 * POST /api/nodes/:id/restore（人だけ）。保管済みのノードを保管の直前の状態に戻す。
 * 理由を必須にするのは、保管と同じく「なぜ戻したか」を版に残して後から追えるようにするため。
 */
export const RestoreNodeRequest = z.object({
  base_rev: z.number().int().min(1),
  reason: z.string().trim().min(1).max(LIMITS.reasonMaxChars),
})
export type RestoreNodeRequest = z.infer<typeof RestoreNodeRequest>

/**
 * POST /api/nodes/:id/protect（人だけ、Web の Cookie だけ）。既にあるノードの protected を立てる・外す。
 * protected は作成時にしか立てられなかったため、エージェントが作った共有の規則（/ops 配下の memory など）を
 * あとから人の承認の下に置く手段が無かった。理由は任意にする: 立てる・外すは中身を変えない操作で、
 * 版の作者と日時が残れば後から追えるため（保管の取り消しのように「なぜ戻したか」が判断材料になる操作ではない）。
 */
export const SetProtectedRequest = z.object({
  protected: z.boolean(),
  base_rev: z.number().int().min(1),
  reason: z.string().trim().min(1).max(LIMITS.reasonMaxChars).optional(),
})
export type SetProtectedRequest = z.infer<typeof SetProtectedRequest>

/** GET /api/archive-log。保管（削除）と復元の記録を新しい順に。 */
export const ListArchiveLogQuery = z.object({
  limit: limit(100).optional(),
  cursor: z.string().max(200).optional(),
})
export type ListArchiveLogQuery = z.infer<typeof ListArchiveLogQuery>

export interface ArchiveLogEntry {
  action: 'archived' | 'restored'
  /** 保管・復元の版（本文なし）。author が誰、created_at がいつ、message が理由。 */
  revision: RevisionSummary
  /** ノードの今の head（復元後にまた保管されていれば status は archived）。 */
  node: Pick<NodeMeta, 'id' | 'path' | 'kind' | 'title' | 'rev' | 'status'>
}

/**
 * POST /api/nodes/:id/purge。引退・保管済みのノードを完全に消す（decisions §35、0020_purge.sql）。
 * 人の Web（Cookie）とチームのオーナーだけ。dry_run で影響を先に見せ、確かめてから消す。
 * confirm_path はノードのパスの打ち込み（消す相手を取り違えないため）。base_rev は見た版（見てから変わっていれば断る）。
 */
export const PurgeNodeRequest = z.object({
  // dry_run では省いてよい（影響を見てから打ち込む）。本番では両方が要る（core が確かめる）
  confirm_path: z.string().max(LIMITS.pathMaxChars).optional(),
  reason: z.string().trim().max(500).optional(),
  base_rev: z.number().int().min(1),
  dry_run: z.boolean().optional(),
})
export type PurgeNodeRequest = z.infer<typeof PurgeNodeRequest>

/** 消すのを断る理由。1 つでもあれば消さない（警告で通さない。消したあとでは戻せないため）。 */
export interface PurgeBlocker {
  kind: 'status' | 'relation' | 'link' | 'session'
  /** 断る理由になった相手のノード（relation / link のとき）。 */
  node_id?: string
  path?: string
  message: string
}

export interface PurgePlan {
  node: { id: string; path: string; title?: string; kind: string; status: NodeStatus; rev: number }
  /** 消える版の数（提案を含む）。 */
  revisions: number
  /** そのうち承認待ちの提案。 */
  proposals: number
  /** 本文が指していた添付の数。添付そのもの（files）は消さない（ほかのノードも指しうるため）。 */
  attachments: number
  blockers: PurgeBlocker[]
}

/** 墓標（purge_log の 1 行）。中身は持たない。 */
export interface PurgeRecord {
  seq: number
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

export interface PurgeNodeResponse {
  dry_run: boolean
  plan: PurgePlan
  /** 消したとき（dry_run でないとき）。 */
  record?: PurgeRecord
}

export const ListPurgeLogQuery = z.object({
  limit: limit(100).optional(),
  /** この seq より前（古いほう）から。 */
  before: z.coerce.number().int().min(1).optional(),
})
export type ListPurgeLogQuery = z.infer<typeof ListPurgeLogQuery>

export interface ListPurgeLogResponse {
  items: PurgeRecord[]
  /** 続きがあれば次に送る before。 */
  next_before: number | null
}

// --- 添付を完全に消す（decisions §38、0022_file_purge_log.sql） --------------------------------

/**
 * POST /api/files/:id/purge。どこからも使われていない添付の実体を消す。人の Web（Cookie）とチームのオーナーだけ。
 * dry_run で、断る理由（まだ指しているノード・提案）と、同じ中身の別の行があって実体が残るかを先に見せる。
 * confirm_name はファイル名の打ち込み（消す相手を取り違えないため）。
 */
export const PurgeFileRequest = z.object({
  confirm_name: z.string().max(LIMITS.fileNameMaxChars).optional(),
  reason: z.string().trim().max(500).optional(),
  dry_run: z.boolean().optional(),
})
export type PurgeFileRequest = z.infer<typeof PurgeFileRequest>

/** 消すのを断る理由。head の本文（保管済みのノードも、戻せば見えるので数える）か、承認待ちの提案がまだ指している。 */
export interface FilePurgeBlocker {
  kind: 'node' | 'proposal' | 'status'
  node_id?: string
  path?: string
  message: string
}

export interface FilePurgePlan {
  file: FileRecord
  blockers: FilePurgeBlocker[]
  /** 同じ中身を使う別の生きた行の数。1 以上なら実体（/data のファイル）は残り、この行だけが purged になる。 */
  same_content: number
  /** 前の版の本文でこの添付を指している版の数。消すと、その版を開いたときに「見つかりません」になる。 */
  old_revisions: number
}

/** 墓標（file_purge_log の 1 行）。中身は持たない。 */
export interface FilePurgeRecord {
  seq: number
  file_id: string
  name: string
  sha256: string
  size: number
  kind: string
  created_by: string
  removed_content: boolean
  purged_by: Actor
  reason: string
  purged_at: string
}

export interface PurgeFileResponse {
  dry_run: boolean
  plan: FilePurgePlan
  record?: FilePurgeRecord
}

/** GET /api/files/unused。どのノードの head の本文からも指されていない添付（保管済みも含む。purged は除く）。新しい順。 */
export interface ListUnusedFilesResponse {
  items: FileRecord[]
}

export interface ListArchiveLogResponse {
  items: ArchiveLogEntry[]
  next_cursor: string | null
}

/**
 * 「最近の更新」での操作の呼びわけ。change_log の kind（8 値、CHECK 制約）を、版の status と親の版の status の比較、
 * および payload の lease 印で細かくしたもの。
 * kind を増やさないのは、CHECK を変えるには change_log の作り直しが要るのと、SSE・ミラーの読み手を巻き込まないため。
 */
export const ACTIVITY_ACTIONS = [
  'created',
  'updated',
  'moved',
  'retired',
  'archived',
  'restored',
  'lease',
  'proposed',
  'approved',
  'rejected',
  'conflicted',
] as const
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number]

/** 絞り込みの単位。操作の呼びわけ（11）をそのまま並べると選びにくいので束ねる。 */
export const ACTIVITY_GROUPS = ['edit', 'review', 'retire', 'lease'] as const
export type ActivityGroup = (typeof ACTIVITY_GROUPS)[number]

/** GET /api/activity。最近の操作を新しい順に（decisions §34）。 */
export const ListActivityQuery = z.object({
  limit: limit(100).optional(),
  /** view=all のときだけ使う。ノードごとは上位 limit 件で打ち切る（集約したうえでの続き読みは、読む間の書き込みで重複・欠落するため）。 */
  cursor: z.string().max(200).optional(),
  /** node（既定）= ノードごとに最新の 1 件。all = 操作を 1 件ずつ。 */
  view: z.enum(['node', 'all']).optional(),
  /** 束ねた操作の種類（カンマ区切り）。既定は担当（lease）以外すべて。 */
  groups: csv(z.enum(ACTIVITY_GROUPS)).optional(),
  /** その人（human:<name>）か、その人のエージェントの操作だけ（decisions §61）。view=node ではその人の最新の 1 件になる。 */
  member: HumanActorSchema.optional(),
})
export type ListActivityQuery = z.infer<typeof ListActivityQuery>

export interface ActivityItem {
  /** change_log の通し番号。 */
  seq: number
  at: string
  action: ActivityAction
  /** 操作した人・エージェント。承認・却下なら判断した人。 */
  actor: Actor
  /** 操作した版の sponsor（エージェントの持ち主）。 */
  sponsor: Actor | null
  /** 承認・却下・衝突のときの提案者（版の author）。 */
  proposer?: Actor
  /** 操作した時点のパス。移動なら移動先。 */
  path: string
  /** 移動の元のパス（moved と、移動を含む承認）。 */
  from_path?: string
  /** 操作が指す版（本文なし）。提案・却下・衝突なら提案の版、それ以外は反映された版。版が無い記録では null。 */
  revision: Pick<RevisionSummary, 'id' | 'rev' | 'state' | 'title' | 'tldr' | 'message'> | null
  /** ノードの今の head。リンク先と表題はこちらを使う（移動・改題の後でも今の名前で出す）。 */
  node: Pick<NodeMeta, 'id' | 'path' | 'kind' | 'title' | 'tldr' | 'rev' | 'status'>
}

export interface ListActivityResponse {
  items: ActivityItem[]
  next_cursor: string | null
}

/**
 * 書き込みの結果。proposed のとき node は変わっていない（head のまま）。
 * 提案になったことは失敗ではないので 200 で返し、PROPOSAL_REQUIRED は MCP の text でだけ伝える。
 */
export interface MutationResult {
  outcome: 'applied' | 'proposed'
  node: NodeMeta
  revision: RevisionSummary
  /** create_node の claim: true で、作成と同時に取った担当。 */
  lease?: TaskLease
}

// --- 版 -----------------------------------------------------------------------

/** GET /api/nodes/:id/revisions */
export const ListRevisionsQuery = z.object({
  state: z.enum(REVISION_STATES).optional(),
  before_rev: z.coerce.number().int().min(1).optional(),
  // MCP の list_revisions と同じ 50 まで。REST だけ多く取れると、同じ一覧の 1 ページの意味が経路で変わるため
  limit: limit(50).optional(),
})
export type ListRevisionsQuery = z.infer<typeof ListRevisionsQuery>

export interface ListRevisionsResponse {
  items: RevisionSummary[]
  /** 次のページを取るときの before_rev。null なら終わり。 */
  next_before_rev: number | null
}

/** GET /api/revisions/:id */
export interface GetRevisionResponse {
  revision: Revision
}

/** GET /api/nodes/:id/diff?from=&to= */
export const DiffQuery = z.object({
  from: z.coerce.number().int().min(1),
  to: z.coerce.number().int().min(1).optional(),
})
export type DiffQuery = z.infer<typeof DiffQuery>

export interface MetaChange {
  field: 'path' | 'kind' | 'title' | 'tldr' | 'tags' | 'status' | 'relations' | 'repos' | 'protected'
  before: unknown
  after: unknown
}

export interface DiffResponse {
  node_id: string
  from_rev: number
  to_rev: number
  /** 本文の unified diff。 */
  diff: string
  meta_changes: MetaChange[]
}

// --- 提案 -----------------------------------------------------------------------

/** GET /api/proposals */
export const ListProposalsQuery = z.object({
  state: z.enum(REVISION_STATES).optional(),
  node_id: z.string().max(26).optional(),
  author: z.string().max(80).optional(),
  limit: limit(100).optional(),
  cursor: z.string().max(200).optional(),
})
export type ListProposalsQuery = z.infer<typeof ListProposalsQuery>

export interface ProposalSummary {
  revision: RevisionSummary
  node: Pick<NodeMeta, 'id' | 'path' | 'kind' | 'title' | 'rev' | 'status'> &
    Partial<Pick<NodeMeta, 'created_by' | 'author' | 'sponsor'>>
  /** 提案の土台になった rev。 */
  base_rev: number
  /** 土台が今の head でない。承認時に head と重ならなければマージ、重なれば conflicted（decisions §33）。 */
  stale: boolean
  /** state が merged のとき、マージの結果として head になった版の rev（中身が head と同じだったときは当時の head）。 */
  merged_rev?: number
}

export interface ListProposalsResponse {
  items: ProposalSummary[]
  next_cursor: string | null
  /**
   * node_id / author の絞り込みに当たる承認待ち（proposed）の総数。state と limit には左右されない。
   * ヘッダーの件数を items.length で数えると、1 ページの上限（100）で頭打ちになるため。
   */
  pending_total: number
}

/** POST /api/proposals/:revisionId/approve と /reject */
export const ReviewRequest = z.object({
  comment: z.string().max(LIMITS.reasonMaxChars).optional(),
  /**
   * 承認の前に見たマージ結果の head の rev（GET /api/proposals/:id/merge-preview の head_rev）。
   * 送られていて今の head と違えば、承認せずに REVISION_CONFLICT（409）を返す。見ていないマージ結果を
   * 黙って反映しないため（decisions §7, §33）。approve のときだけ照合する。REST だけで、MCP には無い。
   */
  head_rev: z.number().int().min(1).optional(),
})
export type ReviewRequest = z.infer<typeof ReviewRequest>

export interface ReviewResult {
  /**
   * 土台が head なら applied。土台が古くても head と重ならなければ merged（中身は merged_revision に入る）。
   * 重なれば conflicted（decisions §7, §33）。
   */
  outcome: Extract<RevisionState, 'applied' | 'rejected' | 'conflicted' | 'merged'>
  revision: RevisionSummary
  node: NodeMeta
  /** merged のとき、マージの結果として head になった版。中身が head と同じなら当時の head の版。 */
  merged_revision?: RevisionSummary
}

/** マージで重なった箇所。field が body のときは base（提案の土台）の行範囲が付く。 */
export interface MergeConflictView {
  field: 'body' | 'path' | 'kind' | 'title' | 'tldr' | 'tags' | 'relations' | 'repos' | 'protected' | 'status' | 'validation'
  reason: 'overlap' | 'same-block' | 'both-changed' | 'path-changed' | 'head-changed' | 'archived' | 'invalid'
  /** base の行（1 始まり）。body のときだけ。 */
  base_from?: number
  base_to?: number
  /** 人に見せる説明（画面の言葉）。 */
  message: string
}

/**
 * GET /api/proposals/:revisionId/merge-preview。承認したら head がどうなるか（decisions §33）。
 * 土台が head の提案では、マージ後 = 提案そのもの。
 */
export interface MergePreviewResponse {
  revision_id: string
  state: RevisionState
  base_rev: number
  /** このプレビューを作ったときの head。承認のとき ReviewRequest.head_rev に送る。 */
  head_rev: number
  stale: boolean
  /** 承認すれば applied か merged になる。false なら承認しても conflicted。 */
  mergeable: boolean
  /** マージの結果が今の head と同じ（承認しても版は増えない）。 */
  unchanged: boolean
  /** 本文の unified diff（head → マージ後）。mergeable でなければ空。 */
  merged_diff: string
  /** 本文以外の変更（head → マージ後）。 */
  meta_changes: MetaChange[]
  conflicts: MergeConflictView[]
  /** 通るが確かめてほしいこと（両側が本文を変えた、記法の注意など）。 */
  warnings: string[]
}

// --- セッション・ダッシュボード ------------------------------------------------------

/** GET /api/sessions */
export const ListSessionsQuery = z.object({
  state: z.enum(SESSION_STATES).optional(),
  host: z.string().regex(HOST_NAME_PATTERN).optional(),
  limit: limit(100).optional(),
})
export type ListSessionsQuery = z.infer<typeof ListSessionsQuery>

export interface SessionView extends Session {
  liveness: SessionLiveness
  last_event: SessionEvent | null
  /** 作業コピー（decisions §29）。フックが git の状態を送っていないセッションは null。 */
  worktree?: WorktreeBrief | null
  /** 操作者のスポンサー（`human:<name>`、decisions §30）。 */
  sponsor?: Actor | null
}

/** セッションの行に添える作業コピーの要約。 */
export type WorktreeBrief = Pick<Worktree, 'id' | 'label' | 'repo_key' | 'branch' | 'upstream' | 'ahead' | 'behind' | 'dirty' | 'last_seen_at'>

// --- 作業コピー（decisions §29） ----------------------------------------------------------

/** GET /api/worktrees */
export const ListWorktreesQuery = z.object({
  host: z.string().regex(HOST_NAME_PATTERN).optional(),
  /** 片付け済み（gone）も含める。既定は含めない。 */
  include_gone: z.enum(['true', 'false']).optional(),
})
export type ListWorktreesQuery = z.infer<typeof ListWorktreesQuery>

/** 作業コピー 1 つ分。そこで動いているセッションと、そのセッションが担当しているタスクを添える。 */
export interface WorktreeView extends Worktree {
  /** この作業コピーで作業中・停止?・一時停止のセッション（終わったものは含めない）。 */
  sessions: Array<Pick<SessionView, 'id' | 'actor' | 'vendor' | 'title' | 'liveness' | 'last_seen_at' | 'remote_session_id' | 'sponsor'>>
  /** 上のセッションがリースで担当しているタスク。 */
  tasks: Array<{ id: string; path: string; title: string | null; tldr: string }>
  /** このブランチの PR / MR（開いているものを優先、無ければ最近閉じたもの）。フォージを設定していなければ null。 */
  pull?: PullView | null
}

/** リポジトリ 1 つ分。repos で結んだ project / app があれば添える。 */
export interface RepoWorkView {
  /** null は remote の無いリポジトリ（作業コピーを 1 つずつ並べる）。 */
  repo_key: string | null
  /** repos にこのリポジトリを持つ project / app。無ければ null（人が Web で repos に足すと結び付く）。 */
  project: { id: string; path: string; kind: 'project' | 'app'; title: string | null } | null
  worktrees: WorktreeView[]
  /**
   * フォージの写し（第 2 段）。設定したフォージのリポジトリで、repos に入っているものだけ取り込む。
   * 対象外なら null（設定が無い・repos に無い・remote が無い）。
   */
  forge?: { id: string; type: ForgeType; label: string; fetched_at: string | null; error: string | null } | null
  /** 開いている PR / MR と、14 日以内に閉じた・取り込まれたもの。新しい順。 */
  pulls?: PullView[]
}

export interface ListWorktreesResponse {
  generated_at: string
  repos: RepoWorkView[]
  /**
   * repos に入っているのに、まだ作業コピーの報告が無いリポジトリ。開いている PR / MR があるものと、
   * フォージから読めなかったもの（forge.error に理由）だけ。
   * 端末で作業していないリポジトリの PR や、断られた理由も見落とさないように、作業コピーの束とは分けて返す。
   */
  remote_only?: RepoWorkView[]
  /** フォージの取り込みを設定しているか（していなければ画面で案内する）。 */
  forge_configured?: boolean
}

export interface ListSessionsResponse {
  items: SessionView[]
}

/** ダッシュボードに並べる project / app ノード。 */
export interface StatusNodeView {
  id: string
  path: string
  kind: 'project' | 'app'
  title: string | null
  tldr: string
  status: NodeStatus
  updated_at: string
  active_sessions: number
  /** report_status で最後に届いた一言。 */
  last_message: string | null
  /** 引退（deprecated）したものだけ。理由（lifecycle:* タグ、decisions §28）。 */
  lifecycle?: Lifecycle | null
}

/**
 * ダッシュボードに並べる端末。作業の報告があった端末と、端末名付きのトークンがある端末を合わせたもの
 * （つないだがまだ何も報告していない端末も「つながっている」と分かるように）。
 */
export interface StatusHostView {
  host: string
  working_sessions: number
  stalled_sessions: number
  /** 最後に報告があった時刻か、トークンが最後に使われた時刻の新しいほう。 */
  last_seen_at: string | null
  /** この端末の、取り消していない接続トークンの数。0 なら OAuth か共有のトークンで報告している。 */
  tokens: number
  /** 作業中のセッションのベンダー（claude, gemini など）。重複なし。 */
  vendors: string[]
}

export const CHANGE_KINDS = ['created', 'updated', 'moved', 'archived', 'proposed', 'approved', 'rejected', 'conflicted'] as const
export type ChangeKind = (typeof CHANGE_KINDS)[number]

export interface ChangeEntry {
  seq: number
  at: string
  kind: ChangeKind
  node_id: string
  path: string
  actor: Actor
  revision_id: string | null
}

/** GET /api/dashboard（スマホの状況画面 1 枚分。読み取り専用）。 */
export interface DashboardSummary {
  generated_at: string
  projects: StatusNodeView[]
  apps: StatusNodeView[]
  /**
   * 引退（deprecated）した project / app（decisions §28）。一覧に混ぜると現役が埋もれるので分けて返し、画面は畳んで出す。
   * セッションの project_ref の名前引きにも使う（引退した project へ報告が来ることがあるため）。
   */
  retired?: StatusNodeView[]
  sessions: SessionView[]
  hosts: StatusHostView[]
  /** チームメンバー一覧（画面の絞り込みや表示名解決用、decisions §30）。 */
  users?: UserRecord[]
  pending_proposals: number
  /** 終わっていない task（ToDo）。保留 → 作業中 → 未着手の順。 */
  todos: TodoSummary
  /** 見ている人が状況画面に置いたピン（decisions §45）。置いた新しい順。エージェントの接続では常に空。 */
  pins?: PinView[]
  /**
   * 手もとにだけ変更が残っている作業コピー（未コミットか、まだ push していないコミットがある。decisions §29）。
   * 端末を作り直す・消すときに失うものなので、ダッシュボードの「要確認」に出す。報告の古い順ではなく新しい順。
   */
  local_changes?: Worktree[]
  /** CI が失敗している開いた PR / MR の数（フォージを設定していなければ 0）。 */
  failing_pulls?: number
  recent_changes: ChangeEntry[]
}

// --- ピン（decisions §45、0023_node_pins.sql） ------------------------------------------------------

/** 1 人が置けるピンの数。棚が第二の積み上がりにならないよう、スマホの 1 画面に収まる数で止める。 */
export const PIN_LIMIT = 7

/** 状況画面に置いたノード。ノードの中身ではなく人ごとの目印なので、版を作らない。 */
export interface PinView {
  id: string
  path: string
  kind: string
  title: string | null
  tldr: string
  status: NodeStatus
  /** 引退していれば理由。ピンは外さず薄く描く（置いた人が外すまで残す）。 */
  lifecycle: Lifecycle | null
  /** task なら ToDo の状態（state タグ）。それ以外は null。 */
  state: TodoState | null
  updated_at: string
  pinned_at: string
}

/** GET /api/pins・PUT / DELETE /api/pins/:id の応答。 */
export interface PinsResponse {
  items: PinView[]
  limit: number
}

/** POST /api/todos/quick（クイックメモ・タスク即時起票）。 */
export const CreateQuickTodoInput = z.object({
  text: z.string().trim().min(1).max(LIMITS.titleMaxChars),
  prio: z.enum(['p0', 'p1', 'p2', 'p3']).optional(),
  for_human: z.boolean().optional(),
  /** 特定の人間（`human:<name>` または `<name>`）や共通（`'human'`）を指定する場合（decisions §30）。 */
  assignee: z.string().trim().min(1).max(70).optional(),
})
export type CreateQuickTodoInput = z.infer<typeof CreateQuickTodoInput>


// --- デザイン（decisions §42） -----------------------------------------------------

/**
 * GET /api/designs。`/ops/design/` 直下の active なノードだけ。検証に通らなかったものは invalid に分けて返す
 * （書き込みで断っているので通常は空。規則より前からあったノードや、検査を通らない古い版が head のときに出る）。
 */
export interface DesignsResponse {
  designs: DesignView[]
  invalid: InvalidDesignView[]
}

// --- アップロードの上限（decisions §62、0028_instance_settings.sql） ----------------------------------

/** DB に置く形。null は「Web では決めていない」= 環境変数・既定に従う。 */
export const StoredUploadSettings = z.object({
  /** 1 ファイルの上限（MB）。どの入口にも掛かる */
  file_max_mb: z.number().int().min(1).max(LIMITS.fileMaxCeilingMb).nullable(),
  /** MCP の attach_file の上限（MB、復号後） */
  tool_max_mb: z.number().int().min(1).max(LIMITS.fileToolUploadCeilingMb).nullable(),
})
export type StoredUploadSettings = z.infer<typeof StoredUploadSettings>

/** POST /api/settings/uploads。両方を毎回送る（片方だけだと、2 つの大小の検査を何と比べたかが曖昧になるため）。 */
export const UpdateUploadSettingsRequest = StoredUploadSettings
export type UpdateUploadSettingsRequest = StoredUploadSettings

/** GET / POST /api/settings/uploads の応答。 */
export interface UploadSettingsResponse extends StoredUploadSettings {
  /** いま効いている値 */
  effective: { file_max_bytes: number; tool_max_bytes: number }
  /** Web で決めていないときの値（file は環境変数 SYNAPSTOR_FILE_MAX_MB を含む） */
  defaults: { file_max_bytes: number; tool_max_bytes: number }
  /** 決められる限り。file は添付全体の上限も超えない */
  ceilings: { file_max_mb: number; tool_max_mb: number }
  updated_by: string | null
  updated_at: string | null
}

// --- 読まれ方（decisions §57、0027_node_reads.sql） ---------------------------------------------------

/** 同じ読み手が同じノードを読み直しても数えない間隔。続きのページ・画面の開き直しで水増ししないため。 */
export const USAGE_READ_GAP_MINUTES = 30
/** 「人の判断待ち」に出す、動いていない日数の目安。ToDo の期限切れの印（§58）と同じ値を使う。 */
export const USAGE_WAITING_DAYS = DECISION_OVERDUE_DAYS
/** 一覧ごとに返す件数の上限。総数は total で別に返す。 */
export const USAGE_LIST_LIMIT = 50

/** GET /api/usage・GET /api/nodes/:id/usage。days = 「最近」の幅、stale_days = 忘れられたとみなす日数。 */
export const UsageQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).optional(),
  stale_days: z.coerce.number().int().min(7).max(730).optional(),
})
export type UsageQuery = z.infer<typeof UsageQuery>

/** 読み手・書き手ごとの回数。recent は days 日以内。 */
export interface UsageActorCount {
  actor: Actor
  reads: number
  reads_recent: number
  edits: number
  edits_recent: number
  last_read_at: string | null
  last_edit_at: string | null
}

/** GET /api/nodes/:id/usage の応答。見ている人とエージェントは個別に、ほかの人はまとめて返す（人どうしの読み方は見せない）。 */
export interface NodeUsageResponse {
  node_id: string
  days: number
  /** 読んだ回数を数え始めた時刻。これより前の読みは数えていない。 */
  tracking_since: string | null
  actors: UsageActorCount[]
  /** 見ている人以外の人の合計。いなければ null。 */
  others: (Omit<UsageActorCount, 'actor'> & { people: number }) | null
}

export const USAGE_LISTS = ['unconfirmed', 'waiting', 'forgotten', 'write_only', 'retired_read', 'top'] as const
/**
 * unconfirmed = エージェントが最後に変えたのに、あなたがその後に読んでいない。
 * waiting = assignee:human の task が USAGE_WAITING_DAYS 日以上動いていない。
 * forgotten = stale_days 日、誰も読まず誰も変えていない。
 * write_only = 最近 2 回以上変えられたのに、書いた人以外が読んでいない。
 * retired_read = 引退・保管したあとも読まれている（後継の案内が足りない・戻すべきかもしれない）。
 * top = 最近よく読まれる。
 */
export type UsageListName = (typeof USAGE_LISTS)[number]

export interface UsageNodeItem {
  id: string
  path: string
  kind: string
  title: string | null
  tldr: string
  status: NodeStatus
  lifecycle: Lifecycle | null
  /** 最後に変えた人（head の作者） */
  author: Actor
  created_at: string
  updated_at: string
  reads: number
  reads_recent: number
  /** 最近、エージェントが読んだ回数 */
  agent_reads_recent: number
  /** 最近、人が読んだ回数（見ている人も含む） */
  human_reads_recent: number
  edits_recent: number
  last_read_at: string | null
  /** 見ている人が最後に読んだ時刻 */
  my_last_read_at: string | null
}

export interface UsageList {
  total: number
  items: UsageNodeItem[]
}

/** GET /api/usage の応答。 */
export interface UsageResponse {
  days: number
  stale_days: number
  tracking_since: string | null
  generated_at: string
  /** 期間内の読み手・書き手ごとの合計（エージェントと見ている人）。 */
  actors: UsageActorCount[]
  others: (Omit<UsageActorCount, 'actor'> & { people: number }) | null
  lists: Record<UsageListName, UsageList>
}
