import { z } from 'zod'
import { ActorSchema } from './actor.js'
import { TimestampSchema, UlidSchema } from './ids.js'
import { LIMITS } from './limits.js'

// --- path ---------------------------------------------------------------------

/**
 * 論理パス。`/architecture/auth-flow` のように `/` 始まり、末尾 `/` なし。
 *
 * 各段は小文字・数字・かな漢字など（大文字の英字は不可）と `.` `_` `-`。
 * 大文字を禁じるのは、ミラー（mirror/<path>.md）を macOS / Windows の
 * 大文字小文字を区別しないファイルシステムに書き出したとき、`/Auth` と `/auth` が
 * 同じファイルになって片方が消えるのを防ぐため。`.` で始まる段を禁じるのは
 * `..` による木の外への脱出と、隠しファイル扱いを避けるため。
 */
// 2 文字目以降に \p{Lm}（修飾文字）を許すのは、長音符「ー」（U+30FC）や踊り字「々」が Lm で、
// これが無いと「トークン」「人々」のようなごく普通の語が段に使えないため。先頭には置けない。
const PATH_SEGMENT = /^[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lm}\p{Lo}\p{N}\p{M}._-]*$/u

export function validateNodePath(path: string): string | null {
  if (!path.startsWith('/')) return '`/` で始めてください'
  if (path.length > LIMITS.pathMaxChars) return `${LIMITS.pathMaxChars} 文字以内にしてください`
  const segments = path.slice(1).split('/')
  if (segments.length > LIMITS.pathMaxDepth) return `階層は ${LIMITS.pathMaxDepth} 段までです`
  for (const segment of segments) {
    if (segment === '') return '空の段（`//` や末尾の `/`）は使えません'
    if (!PATH_SEGMENT.test(segment)) {
      return `段「${segment}」に使えない文字があります（小文字・数字・かな漢字と . _ -、先頭は . 以外）`
    }
  }
  return null
}

export const NodePathSchema = z.string().superRefine((value, ctx) => {
  const problem = validateNodePath(value)
  if (problem) ctx.addIssue({ code: 'custom', message: problem })
})

// --- kind ---------------------------------------------------------------------

/**
 * 組込みの kind。project / app は状況ダッシュボードのため（decisions §13）。
 * kind はプラグインで増やせる（decisions §15）ので、型は列挙に閉じず文字列にする。
 * 実在するかの検査は core の kind レジストリが行う。
 */
export const BUILTIN_KINDS = ['spec', 'adr', 'task', 'memory', 'scratchpad', 'project', 'app'] as const
export type BuiltinKind = (typeof BUILTIN_KINDS)[number]

/**
 * 引退した組込みの kind（decisions §46）。kind は版に残り後から変えられないので、既にあるノードを読む・直す・
 * 保管するために登録は残し、新しく作るのだけを断る。architecture は構成図（旧 §36）。図は ```mermaid で書く。
 */
export const RETIRED_KINDS = ['architecture'] as const

export const KIND_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/
export const NodeKindSchema = z.string().regex(KIND_PATTERN, 'kind は小文字英数と _ - の 32 文字以内です')
export type NodeKind = BuiltinKind | (string & {})

// --- tags ---------------------------------------------------------------------

/**
 * タグ。`domain:auth` のような名前空間つきを推奨する。
 * `|` `,` と空白を禁じるのは、search_index の 1 行出力の区切りに使っているため。
 * `assignee:human:<name>` だけは Actor（`human:<name>`）をそのまま値に取るため 2 段の `:` を許す（decisions §30）。
 */
// 2 文字目以降の \p{Lm} は PATH_SEGMENT と同じ理由（長音符「ー」）
export const TAG_PATTERN = /^(assignee:human:[a-z0-9][a-z0-9._-]{0,63}|[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lm}\p{Lo}\p{N}\p{M}._/-]*(:[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lm}\p{Lo}\p{N}\p{M}._/-]*)?)$/u
export const TagSchema = z
  .string()
  .max(LIMITS.tagMaxChars)
  .regex(TAG_PATTERN, 'タグは小文字・数字・かな漢字と . _ / -、名前空間は `ns:value` の 1 段までです（`assignee:human:<name>` を除く）')
export const TagsSchema = z.array(TagSchema).max(LIMITS.tagsMax)

// --- status / relations ---------------------------------------------------------

export const NODE_STATUSES = ['draft', 'active', 'deprecated', 'archived'] as const
export const NodeStatusSchema = z.enum(NODE_STATUSES)
export type NodeStatus = z.infer<typeof NodeStatusSchema>

/**
 * 木（GET /api/tree）に出せる status。archived を入れないのは、同じパスに新しいノードがあり得て
 * 段が二重になるため（木は保管済みを出さない）。画面の「表示」メニューもこの 3 つだけを扱う。
 */
export const TREE_STATUSES = ['draft', 'active', 'deprecated'] as const
export type TreeStatus = (typeof TREE_STATUSES)[number]

/**
 * 引退（status deprecated）の理由（decisions §28）。予約タグ `lifecycle:<値>` で持つ。
 * 新しい status を足さないのは、CHECK を変えるには nodes と追記専用の revisions を作り直す移行が要るため。
 * 理由をタグにするのは、タグが版に残り（誰がいつ引退にしたかが履歴になる）、検索でも絞れるため。
 * done は task の完了（state:done）とは別物: 完了した task は既定では active のまま並びで後ろに回すだけで、
 * 経緯としても参照しなくてよくなったときに初めて引退（lifecycle:done）にする。
 */
export const LIFECYCLES = ['done', 'withdrawn', 'obsolete', 'superseded'] as const
export type Lifecycle = (typeof LIFECYCLES)[number]
export const LIFECYCLE_TAG_PREFIX = 'lifecycle:'

/** タグから引退の理由を読む。予約外の値や複数あるときは最初の予約値（検証は書き込み時に warning で知らせる）。 */
export function lifecycleOf(tags: readonly string[]): Lifecycle | null {
  for (const tag of tags) {
    if (!tag.startsWith(LIFECYCLE_TAG_PREFIX)) continue
    const value = tag.slice(LIFECYCLE_TAG_PREFIX.length)
    if ((LIFECYCLES as readonly string[]).includes(value)) return value as Lifecycle
  }
  return null
}

/**
 * 既定の並びでの段（0 = 現役、1 = 完了した task、2 = 引退）。数値の重みにしないのは、bm25・RRF・cosine で
 * 目盛りが違い、係数では方式をまたいで同じ意味にならないため。段の中の順はそれぞれの方式のまま。
 */
export function retirementTier(node: { status: string; tags: readonly string[]; kind: string }): 0 | 1 | 2 {
  if (node.status === 'deprecated') return 2
  if (node.kind === 'task' && node.tags.includes('state:done')) return 1
  return 0
}

export const RELATION_TYPES = ['depends_on', 'supersedes', 'refs'] as const
export type RelationType = (typeof RELATION_TYPES)[number]

/**
 * relations 索引の辺の種類。RELATION_TYPES（書き手が明示するもの）に、本文のリンクから拾う link を足したもの。
 * link を RELATION_TYPES に入れないのは、link は版の relations に書かず head の本文から毎回導くため。
 */
export const EDGE_TYPES = [...RELATION_TYPES, 'link'] as const
export type EdgeType = (typeof EDGE_TYPES)[number]

const NodeIdListSchema = z.array(UlidSchema).max(LIMITS.relationsMax)
export const RelationsSchema = z.object({
  depends_on: NodeIdListSchema.optional(),
  supersedes: NodeIdListSchema.optional(),
  refs: NodeIdListSchema.optional(),
})
export type Relations = z.infer<typeof RelationsSchema>

// --- repos ---------------------------------------------------------------------

/**
 * project / app が持つリポジトリ。値は session.ts の normalizeRepoKey で揃えたキー（`github.com/owner/repo`）。
 * report_status の project（git の remote）をこれと照合して、既存の project に寄せる。
 * 入力では URL のままでも受け、core が正規化してから保存する。空なら省略する（title と同じく、
 * 持たないノードの出力と版を今までと変えないため）。
 */
export const REPO_KINDS = ['project', 'app'] as const
export const ReposSchema = z.array(z.string().min(1).max(LIMITS.repoKeyMaxChars)).max(LIMITS.reposMax)

// --- tldr / title ---------------------------------------------------------------

export const TldrSchema = z.string().trim().min(1, 'tldr は必須です').max(LIMITS.tldrMaxChars)
export const TitleSchema = z.string().trim().min(1).max(LIMITS.titleMaxChars)

// --- node ---------------------------------------------------------------------

/**
 * ノードのメタデータ（head の投影）。本文は含めない。
 *
 * `author` は head の版を書いた人、`created_by` は最初の版を書いた人。
 * created_by を別に持つのは、ガバナンス（人が作った spec / adr への
 * エージェントの変更は提案になる、decisions §7）の判定に毎回最古の版を
 * 引きに行かずに済ませるため。
 */
export const NodeMetaSchema = z.object({
  id: UlidSchema,
  path: NodePathSchema,
  kind: NodeKindSchema,
  title: TitleSchema.optional(),
  tldr: TldrSchema,
  tags: TagsSchema,
  status: NodeStatusSchema,
  author: ActorSchema,
  created_by: ActorSchema,
  /** ノード作成者のスポンサー（`human:<name>`、0017_multi_user.sql）。旧データや未指定時は null / 省略。 */
  sponsor: ActorSchema.nullable().optional(),
  relations: RelationsSchema,
  /** project / app のリポジトリ（正規化したキー）。空なら省略。 */
  repos: ReposSchema.optional(),
  /** 楽観ロックの番号。ノードごとに 1 から単調に増える（提案の版も番号を消費するので飛ぶことがある）。 */
  rev: z.number().int().positive(),
  head_revision_id: UlidSchema,
  protected: z.boolean(),
  created_at: TimestampSchema,
  updated_at: TimestampSchema,
})
export type NodeMeta = z.infer<typeof NodeMetaSchema>

export const NodeWithBodySchema = NodeMetaSchema.extend({ body: z.string() })
export type NodeWithBody = z.infer<typeof NodeWithBodySchema>
