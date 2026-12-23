import { z } from 'zod'

import { HumanActorSchema } from './actor.js'
import { LIMITS } from './limits.js'
import type { NodeMeta } from './node.js'

/**
 * =============================================================================
 * 内容の近さ（ベクトル）— decisions §27、adr 0018
 * =============================================================================
 * ノードをベクトルにして、近いノード・重複の候補・地図（2D/3D の座標）を出す。
 *
 * 測り方（measure）は 2 つ:
 *   - lexical: 外へ出ない文字 n-gram の特徴ハッシュ。常に使える。「字面の近さ」で、言い換えや日英の違いは拾えない
 *   - semantic: 任意の埋め込み API（OpenAI 互換 /v1/embeddings）。設定したときだけ
 * 画面では両方を「内容の近さ」と呼び、どちらで測ったかを必ず添える（字面を「意味」と見せないため）。
 *
 * ベクトルそのものは API で返さない。埋め込みから本文をある程度逆に推定できるので、本文と同じ機密度として扱い、
 * 外に出すのは座標・類似度・id だけにする。
 */

export const SIMILARITY_MEASURES = ['lexical', 'semantic'] as const
export type SimilarityMeasure = (typeof SIMILARITY_MEASURES)[number]

/** 近さの段階。閾値は測り方ごとに分布（分位点）から決めるので、数値の目盛りが違っても同じ語で読める。 */
export const SIMILARITY_LEVELS = ['very_close', 'close', 'related'] as const
export type SimilarityLevel = (typeof SIMILARITY_LEVELS)[number]

const measure = z.enum(SIMILARITY_MEASURES)
const csv = <T extends z.ZodTypeAny>(item: T) =>
  z.preprocess((value) => (typeof value === 'string' ? value.split(',').filter((part) => part !== '') : value), z.array(item))

/** 測り方の状態。describe_schema と画面の空状態に使う。 */
export interface MeasureStatus {
  measure: SimilarityMeasure
  /** 使えるか（semantic は設定があり、1 件以上計算済み）。 */
  ready: boolean
  /** 何で測っているか。lexical は `ngram-hash-v1`、semantic はモデル名。 */
  model: string | null
  /** 対象のノード数と、そのうちベクトルがあるもの。 */
  total: number
  covered: number
  /** semantic: 送り先のホスト名（画面で「本文を <ホスト> に送ります」と出す）。キーやパスは含めない。 */
  host?: string | null
  /** semantic: 直近の失敗（キーや URL のクエリは含めない）。 */
  last_error?: string | null
}

export interface SimilarityStatus {
  /** 既定で使う測り方（semantic が使えればそちら）。 */
  default_measure: SimilarityMeasure
  measures: MeasureStatus[]
}

/** 近いノードの 1 件。 */
export interface SimilarItem {
  node: SimilarNode
  /** 全次元のコサイン類似度（小数 3 桁）。 */
  score: number
  level: SimilarityLevel | null
  /** すでにリンク（relations のどれか）でつながっているか。つながっていなければ「つながりの候補」。 */
  linked: boolean
  /** 重複の候補か（相互に上位、かつ「とても近い」）。 */
  duplicate: boolean
}

export type SimilarNode = Pick<NodeMeta, 'id' | 'kind' | 'path' | 'status' | 'rev' | 'tags' | 'tldr' | 'title' | 'author' | 'updated_at'>

/** GET /api/similar?node= */
export const SimilarQuery = z.object({
  node: z.string().min(1).max(LIMITS.pathMaxChars),
  measure: measure.optional(),
  limit: z.coerce.number().int().min(1).max(LIMITS.similarLimitMax).optional(),
})
export type SimilarQuery = z.infer<typeof SimilarQuery>

export interface SimilarResponse {
  node: SimilarNode
  measure: SimilarityMeasure
  model: string
  items: SimilarItem[]
}

/** 重複の候補の組。a.id < b.id の順にそろえる。 */
export interface SimilarPair {
  a: SimilarNode
  b: SimilarNode
  score: number
  level: SimilarityLevel
  linked: boolean
  /** 人が「別物として扱う」とした組（既定の一覧からは外れる）。 */
  dismissed: boolean
}

/** GET /api/similar/pairs */
export const SimilarPairsQuery = z.object({
  measure: measure.optional(),
  /** 別物として扱った組も含める。 */
  include_dismissed: z.enum(['true', 'false']).optional(),
  /** 引退（deprecated）したノードを含む組も含める（decisions §28）。 */
  include_retired: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(LIMITS.similarPairsMax).optional(),
})
export type SimilarPairsQuery = z.infer<typeof SimilarPairsQuery>

export interface SimilarPairsResponse {
  measure: SimilarityMeasure
  model: string
  items: SimilarPair[]
  /** 別物として扱った組の数（include_dismissed でなければ items に入っていない）。 */
  dismissed: number
  /** 引退したノードを含むため外した組の数（include_retired のときは 0）。 */
  retired?: number
}

/** GET /api/similar/map — 地図。 */
export const SimilarMapQuery = z.object({
  measure: measure.optional(),
  dims: z.enum(['2', '3']).optional(),
  kind: z.string().max(32).optional(),
  tags: csv(z.string().max(LIMITS.tagMaxChars)).optional(),
  path_prefix: z.string().max(LIMITS.pathMaxChars).optional(),
  /** その人（human:<name>）か、その人のエージェントが作ったノードだけ（decisions §61）。 */
  member: HumanActorSchema.optional(),
})
export type SimilarMapQuery = z.infer<typeof SimilarMapQuery>

export interface SimilarMapPoint {
  node: SimilarNode
  /** 座標は -1〜1 程度にそろえる。位置は目安で、数値の近さは /api/similar で見る。 */
  x: number
  y: number
  z: number
  /** まとまり（clusters の index）。点が少なすぎて分けないときは null。 */
  cluster: number | null
}

export interface SimilarCluster {
  id: number
  /** 自動で付けた名前（タグの偏り、無ければ共通のパス）。 */
  label: string
  size: number
}

export interface SimilarMapResponse {
  measure: SimilarityMeasure
  model: string
  dims: 2 | 3
  points: SimilarMapPoint[]
  clusters: SimilarCluster[]
  /** 近い組（各点の上位、重複の候補を含む）。点どうしを結ぶ「近さの線」に使う。 */
  links: Array<{ a: string; b: string; score: number; linked: boolean }>
}

/** POST /api/similar/dismiss — 「別物として扱う」（人の判断の記録）。undo で取り消す。 */
export const DismissPairRequest = z.object({
  a: z.string().min(1).max(32),
  b: z.string().min(1).max(32),
  undo: z.boolean().optional(),
})
export type DismissPairRequest = z.infer<typeof DismissPairRequest>

/**
 * POST /api/similar/merge — 人が 2 つのノードを 1 つにまとめる（1 操作で: 残す側に追記し supersedes を付け、もう片方を保管）。
 * 途中で止まって片方だけ残る事故を避けるため、1 トランザクションで行う。
 */
export const MergeNodesRequest = z.object({
  keep: z.string().min(1).max(32),
  keep_base_rev: z.number().int().min(1),
  drop: z.string().min(1).max(32),
  drop_base_rev: z.number().int().min(1),
  /** 残す側の新しい本文（画面で編集したもの）。省けば末尾に「まとめた内容」の節を足す。 */
  body: z.string().max(LIMITS.bodyMaxBytes).optional(),
  tldr: z.string().min(1).max(LIMITS.tldrMaxChars).optional(),
  reason: z.string().max(500).optional(),
})
export type MergeNodesRequest = z.infer<typeof MergeNodesRequest>
