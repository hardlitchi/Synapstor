import { z } from 'zod'
import { ActorSchema } from './actor.js'
import { TimestampSchema, UlidSchema } from './ids.js'
import { LIMITS } from './limits.js'
import {
  NodeKindSchema,
  NodePathSchema,
  NodeStatusSchema,
  RelationsSchema,
  ReposSchema,
  TagsSchema,
  TitleSchema,
  TldrSchema,
} from './node.js'

/**
 * 版の状態。
 * applied 以外から applied へは戻らない。DB のトリガが許すのは
 * proposed → applied / rejected / conflicted / merged の遷移だけ（decisions §6, §7, §33）。
 * merged は「承認時に head へ 3 方向マージされた提案」で、中身は別の applied の版に入る。
 * 提案そのものを applied にしないのは、applied の版がどれも一度は head だったことを保つため。
 */
export const REVISION_STATES = ['applied', 'proposed', 'rejected', 'conflicted', 'merged'] as const
export const RevisionStateSchema = z.enum(REVISION_STATES)
export type RevisionState = z.infer<typeof RevisionStateSchema>

/**
 * MCP の list_revisions の state で絞れる値。merged を足すとツールの入力スキーマが変わり、
 * 各ベンダーの互換確認（decisions §11）をやり直すことになるので、ツールの enum は 4 値のまま固定する。
 * merged の版も絞り込みなしの一覧には出る（state の列で読める）。
 */
export const REVISION_FILTER_STATES = ['applied', 'proposed', 'rejected', 'conflicted'] as const

/** 書き込みがどの面から来たか。ミラーの取り込み（Phase 2）と監査のために残す。 */
export const REVISION_SOURCES = ['mcp', 'web', 'mirror', 'cli'] as const
export const RevisionSourceSchema = z.enum(REVISION_SOURCES)
export type RevisionSource = z.infer<typeof RevisionSourceSchema>

/**
 * 版 = その時点のノードの全文スナップショット。
 * 差分ではなく全文を持つのは、任意の版を単独で読め、ロールバックが
 * 「その版の内容で新しい版を積む」だけで済むようにするため。
 */
export const RevisionSnapshotSchema = z.object({
  path: NodePathSchema,
  kind: NodeKindSchema,
  title: TitleSchema.optional(),
  tldr: TldrSchema,
  tags: TagsSchema,
  status: NodeStatusSchema,
  relations: RelationsSchema,
  /** project / app のリポジトリ。空なら省略（0007 より前の版も省略になる）。 */
  repos: ReposSchema.optional(),
  protected: z.boolean(),
  body: z.string(),
})
export type RevisionSnapshot = z.infer<typeof RevisionSnapshotSchema>

export const RevisionSchema = RevisionSnapshotSchema.extend({
  id: UlidSchema,
  node_id: UlidSchema,
  /** 提案の版も番号を取る。承認は state を変えるだけで済み、トリガの「state 以外は不変」と両立する。 */
  rev: z.number().int().positive(),
  /** 最初の版だけ null。提案の承認時、これが head でなければ conflicted にする。 */
  parent_revision_id: UlidSchema.nullable(),
  state: RevisionStateSchema,
  author: ActorSchema,
  /** この版を書いた操作者のスポンサー（`human:<name>`、0017_multi_user.sql）。旧データや未指定時は null / 省略。 */
  sponsor: ActorSchema.nullable().optional(),
  source: RevisionSourceSchema,
  /** 変更の理由。エージェントには必須（propose_mutation.reason）、Web では任意。 */
  message: z.string().max(LIMITS.reasonMaxChars).nullable(),
  idempotency_key: z.string().max(LIMITS.idempotencyKeyMaxChars).nullable(),
  created_at: TimestampSchema,
})
export type Revision = z.infer<typeof RevisionSchema>

/** 一覧用。本文を除く。 */
export type RevisionSummary = Omit<Revision, 'body'>
