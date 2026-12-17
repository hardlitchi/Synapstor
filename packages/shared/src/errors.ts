/**
 * エラーコードの正本。MCP（content[0].text と structuredContent）と REST の両方が同じ形を返す。
 *
 * どのエラーにも `hint`（次に何をすればよいか）を必ず付ける。エージェントは
 * メッセージだけでは立ち直れず、同じ呼び出しを繰り返しがちなため。
 */
export const ERROR_CODES = [
  'REVISION_CONFLICT',
  'TLDR_STALE',
  'VALIDATION_FAILED',
  'PROPOSAL_REQUIRED',
  'RATE_LIMITED',
  'NOT_FOUND',
  'FORBIDDEN',
  'IDEMPOTENT_REPLAY',
  'TASK_CLAIMED',
  'UNAUTHENTICATED',
  'FILE_TOO_LARGE',
  'UNSUPPORTED_FILE_TYPE',
  'STORAGE_FULL',
  'IMPORT_PLAN_STALE',
  'BUNDLE_INVALID',
  'PAYLOAD_TOO_LARGE',
  'INTERNAL',
] as const
export type ErrorCode = (typeof ERROR_CODES)[number]

/**
 * info は「失敗ではないが、呼び手が知っておくべきこと」。
 * PROPOSAL_REQUIRED は変更が提案として積まれた（成功している）ことを、
 * IDEMPOTENT_REPLAY は同じ idempotency_key の結果を返し直したことを示す。
 * MCP では isError を立てない。
 */
export type ErrorSeverity = 'error' | 'info'

export const ERROR_SEVERITY: Record<ErrorCode, ErrorSeverity> = {
  REVISION_CONFLICT: 'error',
  TLDR_STALE: 'error',
  VALIDATION_FAILED: 'error',
  PROPOSAL_REQUIRED: 'info',
  RATE_LIMITED: 'error',
  NOT_FOUND: 'error',
  FORBIDDEN: 'error',
  IDEMPOTENT_REPLAY: 'info',
  TASK_CLAIMED: 'error',
  UNAUTHENTICATED: 'error',
  FILE_TOO_LARGE: 'error',
  UNSUPPORTED_FILE_TYPE: 'error',
  STORAGE_FULL: 'error',
  IMPORT_PLAN_STALE: 'error',
  BUNDLE_INVALID: 'error',
  PAYLOAD_TOO_LARGE: 'error',
  INTERNAL: 'error',
}

/** REST で返す HTTP ステータス。 */
export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  REVISION_CONFLICT: 409,
  TLDR_STALE: 422,
  VALIDATION_FAILED: 400,
  PROPOSAL_REQUIRED: 202,
  RATE_LIMITED: 429,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  IDEMPOTENT_REPLAY: 200,
  // 他のセッションが担当中（リースが生きている）。楽観ロックの衝突と同じく「今は取れない」なので 409
  TASK_CLAIMED: 409,
  // 認証情報が無い・無効（ログインし直せば直る）。権限が足りない FORBIDDEN（403）と分けるのは、
  // 画面が「ログイン画面を出す」か「できない操作だと伝える」かを code だけで決められるようにするため
  UNAUTHENTICATED: 401,
  // 添付ファイル（decisions §22）。どれも同じ内容で送り直しても直らないので、VALIDATION_FAILED と分けて
  // 画面が「小さくする」「別の形式にする」「管理者に空きを作ってもらう」を出し分けられるようにする
  FILE_TOO_LARGE: 413,
  UNSUPPORTED_FILE_TYPE: 415,
  STORAGE_FULL: 507,
  // 共有（decisions §26）。計画を見せた後にアップロードや選択が変わった（確かめた内容と違うものを入れないため 409）
  IMPORT_PLAN_STALE: 409,
  // zip の検査で断った。中身を直さない限り何度送っても同じなので 400（hint に理由）
  BUNDLE_INVALID: 400,
  // 書き出し・取り込みの上限（件数・合計の大きさ）を超えた。1 ファイルの上限の FILE_TOO_LARGE と分けるのは、
  // 画面が「範囲を狭める」「分けて送る」を出せるようにするため
  PAYLOAD_TOO_LARGE: 413,
  // サーバー側の想定外の失敗。呼び手には直せないので、hint ではログを見るよう促すだけになる。
  // それでも形を ApiErrorResponse に揃えるのは、クライアントがエラーの読みかたを 1 通りにできるため
  INTERNAL: 500,
}

/** 楽観ロックの衝突で、呼び手がやり直すのに要る材料。 */
export interface RevisionConflictDetails {
  base_rev: number
  head_rev: number
  head_revision_id: string
  /** base → head の unified diff（2,000 字で切る）。読み直しを 1 往復減らすため。 */
  diff_base_to_head?: string
}

export interface ValidationIssue {
  /** `ops.2.section` のような位置。 */
  path: string
  message: string
}

export interface SynapstorErrorShape {
  code: ErrorCode
  severity: ErrorSeverity
  message: string
  hint: string
  /** NOT_FOUND のとき、近いパスや id の候補。 */
  did_you_mean?: string[]
  issues?: ValidationIssue[]
  conflict?: RevisionConflictDetails
  /** RATE_LIMITED のとき、次に試してよいまでの秒数。 */
  retry_after_s?: number
  /** TASK_CLAIMED のとき、いまの担当。いつ空くか（expires_at）で待つか別のタスクへ行くかを決められるように。 */
  lease?: { session_id: string; actor: string; expires_at: string }
  /** NOT_FOUND のとき、そのパスのノードが保管（削除）済みなら、その記録。消えた理由を推測させないため。 */
  archived?: { node_id: string; path: string; rev: number; at: string; by: string; reason: string | null }
  /** NOT_FOUND のとき、そのパスから移動したノードがあれば、その行き先（パスの転送は持たない、decisions §31）。 */
  moved?: { node_id: string; path: string; at: string; by: string }
  /** NOT_FOUND のとき、そのパスのノードを完全に消していれば、その墓標（decisions §35）。戻せないことを伝えるため。 */
  purged?: { path: string; at: string; by: string; reason: string }
}

export class SynapstorError extends Error {
  readonly code: ErrorCode
  readonly hint: string
  readonly extra: Omit<SynapstorErrorShape, 'code' | 'severity' | 'message' | 'hint'>

  constructor(
    code: ErrorCode,
    message: string,
    hint: string,
    extra: Omit<SynapstorErrorShape, 'code' | 'severity' | 'message' | 'hint'> = {},
  ) {
    super(message)
    this.name = 'SynapstorError'
    this.code = code
    this.hint = hint
    this.extra = extra
  }

  get severity(): ErrorSeverity {
    return ERROR_SEVERITY[this.code]
  }

  toJSON(): SynapstorErrorShape {
    return { code: this.code, severity: this.severity, message: this.message, hint: this.hint, ...this.extra }
  }
}

export function isSynapstorError(value: unknown): value is SynapstorError {
  return value instanceof SynapstorError
}
