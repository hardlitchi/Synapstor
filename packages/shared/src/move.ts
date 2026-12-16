import { z } from 'zod'

import { NodePathSchema } from './node.js'

/**
 * POST /api/nodes/:id/move — 人が Web でノードを移す（パスを変える、decisions §31）。
 * エージェントは従来どおり propose_mutation の move（1 件ずつ、ガバナンスを通る）を使い、これは MCP に出さない。
 *
 * 1 件の move と違うのは、(1) 下のノードもまとめて移せる、(2) 移したノードを指すリンクを書き換えられる、
 * (3) dry_run で計画を見てから実行できる、の 3 つ。どれも 1 トランザクションで、途中で止まって半分だけ移った木を残さない。
 */
export const MoveNodeRequest = z.object({
  base_rev: z.number().int().min(1),
  new_path: NodePathSchema,
  /** prefix の下のノード（`<path>/…`）も同じだけ移す。既定 true（木の見た目どおりに動かす）。 */
  with_children: z.boolean().optional(),
  /** 移したノードを指すリンク（ほかのノード・移したノード自身の本文）を新しいパスに書き換える。既定 true。 */
  rewrite_links: z.boolean().optional(),
  /** 版に残す理由。省けば「移動: <from> → <to>」。 */
  reason: z.string().max(500).optional(),
  /** true なら書かずに計画だけ返す。 */
  dry_run: z.boolean().optional(),
  /**
   * 確かめが要る警告（confirm: true のもの。担当中のタスク・入口のパス）を承知で実行する。
   * 無いまま実行すると MOVE_NEEDS_CONFIRM ではなく VALIDATION_FAILED で止める（画面は計画を見せてからチェックさせる）。
   */
  confirm: z.boolean().optional(),
})

/**
 * 1 回の移動で書く版の数の上限（移すノード + リンクだけ書き換えるノード）。書き手は 1 プロセスで、
 * 移動は 1 トランザクション（BEGIN IMMEDIATE）なので、その間は MCP も Web も待たされる。
 * 取り込み（§26）のように途中でイベントループへ返すと「半分だけ移った木」が残るので、件数のほうを絞る。
 */
export const MOVE_MAX_WRITES = 100
export type MoveNodeRequest = z.infer<typeof MoveNodeRequest>

export interface MovePlanItem {
  id: string
  from: string
  to: string
  rev: number
  /** この移動と一緒に書き換えるリンクの数（このノード自身の本文の中）。 */
  links: number
}

export interface MovePlanRewrite {
  id: string
  path: string
  rev: number
  /** 書き換えるリンクの数。 */
  links: number
}

export type MoveWarningCode =
  /** 承認待ちの変更提案がある（版が進むので、承認しても衝突になる）。 */
  | 'pending_proposals'
  /** エージェントが担当中のタスク（担当は外れないが、エージェントの次の書き込みは衝突する）。 */
  | 'live_lease'
  /** 入口のパス（RL-1）。リポジトリの AGENTS.md などが古いパスを指している可能性がある。 */
  | 'entry_path'
  /** 保護されたノード。 */
  | 'protected'

export interface MoveWarning {
  code: MoveWarningCode
  id: string
  path: string
  message: string
  /** true なら、実行に confirm: true が要る。 */
  confirm: boolean
}

export interface MovePlan {
  from: string
  to: string
  /** 移すノード（先頭が指定したノード、続いて下のノードを path 順）。 */
  moves: MovePlanItem[]
  /** リンクだけを書き換えるほかのノード。 */
  rewrites: MovePlanRewrite[]
  /** 移した先のパスが既に使われているもの。1 件でもあれば実行できない。 */
  blocked: Array<{ from: string; to: string; existing_id: string }>
  warnings: MoveWarning[]
  /** 書く版の数（moves + rewrites）が MOVE_MAX_WRITES を超えている。 */
  too_many: boolean
  /** with_children=false のとき、下に残るノードの数（木の中で親が無くなるだけで、壊れはしない）。 */
  children_left: number
}

export interface MoveNodeResponse {
  plan: MovePlan
  /** dry_run なら false。 */
  applied: boolean
  /** 移したあとの指定ノードの rev（dry_run なら今の rev）。 */
  rev: number
}
