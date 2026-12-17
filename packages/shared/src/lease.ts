import { z } from 'zod'
import { ActorSchema } from './actor.js'
import { TimestampSchema, UlidSchema } from './ids.js'

/**
 * タスクのリース（担当）。0007_repos_and_leases.sql の task_leases の 1 行を、いま生きているかと一緒に見せる形。
 *
 * 「生きている」は、解放されておらず、期限内で、担当セッションが作業中であること。
 * 生きているあいだは担当の作業者だけが task を直接書け、他の作業者の claim_task は TASK_CLAIMED になる。
 * 期限切れ・セッションの終了（end と、無報告での自動終了）・解放のどれかで空き、誰でも claim_task で取れる。
 */
export const TaskLeaseSchema = z.object({
  node_id: UlidSchema,
  session_id: UlidSchema,
  actor: ActorSchema,
  claimed_at: TimestampSchema,
  renewed_at: TimestampSchema,
  expires_at: TimestampSchema,
  released_at: TimestampSchema.nullable(),
  released_by: ActorSchema.nullable(),
  /** いま担当として効いているか（下の理由がどれも当たらない）。 */
  live: z.boolean(),
  /** live でないときの理由。live なら null。 */
  free_reason: z.enum(['released', 'expired', 'session_ended']).nullable(),
})
export type TaskLease = z.infer<typeof TaskLeaseSchema>
export type TaskLeaseFreeReason = NonNullable<TaskLease['free_reason']>

/** claim_task / release_task の結果。担当が替わったときだけ版が積まれる（revision）。 */
export interface ClaimTaskResult {
  outcome: 'claimed' | 'renewed' | 'taken_over'
  node: { id: string; path: string; rev: number }
  lease: TaskLease
  /** 引き継いだとき、前の担当と、空いていた理由。 */
  previous: { actor: string; session_id: string; reason: TaskLeaseFreeReason } | null
  /** 担当が替わったときに積んだ版の rev。延長だけなら null（版は作らない）。 */
  revision_rev: number | null
}

export interface ReleaseTaskResult {
  outcome: 'released' | 'already_free'
  node: { id: string; path: string; rev: number }
  lease: TaskLease | null
  /** 人が他の作業者の担当を外したか。 */
  forced: boolean
  revision_rev: number | null
  /**
   * 外した後も task が終わっていない（`state:done` が無く、引退もしていない）。状況画面の ToDo に残り続ける。
   * 完了は「state:done を付ける」と「release」の 2 手で、1 手目を忘れても release は黙って通るため、応答で知らせる。
   */
  still_open?: boolean
}
