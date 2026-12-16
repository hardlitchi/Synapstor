import type {
  ArchiveRecord,
  RetireRecord,
  BacklinkEntry,
  JsonSchema,
  MutationResult,
  NodeMeta,
  OutlineEntry,
  Relations,
  RevisionSource,
  RevisionSummary,
  SessionView,
  TaskLease,
} from '@synapstor/shared'
import type { VocabularySummary } from '@synapstor/shared'
import type { Diagnostic, KindGovernance } from '../plugins/host.js'
import type { SearchHit } from '../repositories.js'
import type { GovernanceDecision } from './governance.js'

/** サービス層の戻り値。REST の型（shared/api.ts）の上位集合にして、server はそのまま返せるようにする。 */

export interface WriteOptions {
  /** どの面から来たか。省略時は human → web、agent → mcp。 */
  source?: RevisionSource
}

export interface CreateNodeOptions extends WriteOptions {
  /** protected を立てて作る（人だけ）。エージェントの変更が常に提案になる。 */
  protected?: boolean
  /** claim: true のとき、セッションを探す端末名（接続トークンに結び付いたもの）。 */
  host?: string | null
  /** エージェントでも repos を付けて作る（report_status の project の自動作成だけが使う）。 */
  allowAgentRepos?: boolean
  /**
   * 先に振った id で作る（共有の取り込みだけが使う）。取り込むノード同士が本文の synapstor://node/<id> と
   * relations で指し合うので、作る前に全員の新しい id を決めておき、本文を一度で書き換えるため。
   * 入力（MCP / REST の本文）からは渡せない。
   */
  id?: string
  /** 版の message（理由）。取り込みが「どのファイルから入れたか」を残すのに使う。 */
  message?: string
  /**
   * エージェントでも、ふだんは置けないパス（/manual）に作る。製品マニュアルの同期（domains/manual.ts）だけが使う。
   * 入力（MCP / REST の本文）からは渡せない。
   */
  allowReservedPath?: boolean
}

export interface MutationOutcome extends MutationResult {
  /** 反映したか提案にしたかの理由（英語）。MCP の text に出す。 */
  governance: GovernanceDecision
  /** 記法プラグインの warning（書き込みは通っている）。 */
  warnings: Diagnostic[]
  /** 同じ idempotency_key の最初の結果を返し直した（IDEMPOTENT_REPLAY）。 */
  replayed: boolean
}

export interface SearchIndexResult {
  /** formatSearchLine にそのまま渡せる形。 */
  items: SearchHit[]
  next_cursor: string | null
  total_est: number
  /**
   * 既定の status（draft / active）で外れた引退（deprecated）の件数（decisions §28）。0 なら省く。
   * vector / hybrid では候補の上位だけを数えるので下限（retired_hidden_partial）。
   */
  retired_hidden?: number
  retired_hidden_partial?: boolean
  /** keyword で複数の語を AND で結んで 0 件だったときの、語ごとの件数（どの語が効いていないかを示す）。 */
  term_hits?: Array<{ term: string; hits: number }>
}

export interface FetchNodeResult {
  /** head のメタデータ。rev 指定時も head を返し、読んだ版は revision に入れる。 */
  node: NodeMeta
  /** rev を指定したときの版（本文なし）。 */
  revision: RevisionSummary | null
  outline: OutlineEntry[]
  /** outline_only のときは null。sections 指定時は該当節を連結したもの。 */
  body: string | null
  /** sections 指定時に見つかった節。 */
  sections: OutlineEntry[]
  /** sections 指定時に見つからなかったもの。 */
  missing_sections: string[]
  offset: number
  /** 切り詰めたとき、続きを読むための offset。null なら最後まで返した。 */
  next_offset: number | null
  /** 対象（全文か節の連結）の文字数（コードポイント）。 */
  total_chars: number
  pending_proposals: number
  relations?: Relations
  backlinks?: BacklinkEntry[]
  /** collapse_blocks で大きなブロックを畳んだとき true（本文はそのまま書き戻せる原文ではない）。 */
  collapsed?: boolean
  /** task の担当（claim_task）。task 以外と、一度も取られていない task では null。 */
  lease: TaskLease | null
  /** 保管済みのノードだけに付く。誰が・いつ・なぜ保管（削除）したか。 */
  archived?: ArchiveRecord
  /** 引退（deprecated）したノードだけに付く。エージェントが廃止された内容を現役と取り違えないように text の先頭近くに出す。 */
  deprecated?: RetireRecord
  /** 共有のバンドルや .md から取り込んだノード（decisions §26）。MCP は本文を非信頼データとして示す。 */
  imported?: true
  /**
   * チーム内の他メンバーのエージェントが未審査で書いた版、または他メンバーの個人領域（`/users/<other>/`）の
   * ノードをエージェントが読むときに先頭へ添える注意書き（decisions §30）。
   */
  provenance_notice?: string
  /** 活用方法の取り決めのノード（/users/<x>/agents/<y>）なら、承認済みか下書きかの 1 行（decisions §44）。 */
  agreement_notice?: string
}

export interface DescribeSchemaResult {
  kinds: Array<{
    name: string
    description: string
    governance: KindGovernance
    plugin: string
    frontmatter_schema: JsonSchema | null
  }>
  notations: Array<{ fence: string; plugin: string; validates: boolean; summarizes: boolean; hint?: string }>
  plugin_tools: Array<{ name: string; description: string }>
  statuses: readonly string[]
  relation_types: readonly string[]
  mutation_ops: Record<string, string>
  limits: Record<string, number>
  /** /ops/health に設定されたタグ語彙・根（decisions §52）。無ければ省く。 */
  vocabulary?: VocabularySummary
  /** 内容の近さ（search_index mode=vector / hybrid）で何が使えるか（decisions §27）。 */
  similarity: string
  /** 複数のエージェントで作業を分けるための仕組み（repos とタスクのリース）の説明。 */
  coordination: {
    repos: string
    task_leases: string
    /** report_status の project が既存の project に当たらないとき、自動で作るか（設定 projects.autoCreate）。 */
    project_auto_create: boolean
  }
}

export interface ReportStatusResult {
  session: SessionView
  target: 'session' | 'project' | 'app'
  /** project / app の報告のとき、対象のノード。 */
  node: Pick<NodeMeta, 'id' | 'path' | 'kind'> | null
  /** update で延長したタスクのリースの数（claim_task）。延長が無ければ省略。 */
  leases_renewed?: number
}

// 開始時のブリーフィングの形は REST（GET /api/brief、decisions §53）でも返すので、契約として shared に置く
export type { SessionBriefing } from '@synapstor/shared'
