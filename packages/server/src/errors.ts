import { ERROR_HTTP_STATUS, SynapstorError, type ApiErrorResponse, type ValidationIssue } from '@synapstor/shared'

/**
 * HTTP のエラー応答。どれも `{ error: SynapstorErrorShape }` の形で、hint を必ず付ける（api.md）。
 * 画面もエージェントも、メッセージではなく code と hint で次の手を決めるため。
 */

export function errorBody(error: SynapstorError): ApiErrorResponse {
  return { error: error.toJSON() }
}

/**
 * 未認証（401）。クライアントは code の UNAUTHENTICATED で「ログインし直す」、FORBIDDEN（403）で
 * 「権限が無い」を見分ける。HTTP の状態だけに頼らないのは、MCP の中継など状態が届かない経路があるため。
 */
export function unauthenticated(): SynapstorError {
  return new SynapstorError(
    'UNAUTHENTICATED',
    '認証が必要です',
    'Send "Authorization: Bearer <token>" (create one with `synapstor token create`), or open the one-time login URL printed by `synapstor serve` (or `synapstor login-url`).',
  )
}

export function httpStatusOf(error: SynapstorError): number {
  return ERROR_HTTP_STATUS[error.code]
}

/** 想定外の失敗。中身（スタックや SQL）は外に出さず、serve のログにだけ残す。 */
export function internalError(): SynapstorError {
  return new SynapstorError('INTERNAL', 'サーバー内部でエラーが起きました', 'This is a bug or an environment problem on the server. Check the `synapstor serve` logs.')
}

export function notFoundRoute(path: string): SynapstorError {
  return new SynapstorError('NOT_FOUND', `${path} はありません`, 'See docs/design/api.md for the list of endpoints.', { did_you_mean: [] })
}

export function invalidRequest(message: string, issues: ValidationIssue[]): SynapstorError {
  return new SynapstorError('VALIDATION_FAILED', message, 'Fix the listed fields and retry.', { issues })
}

/**
 * zod の safeParse の失敗を ValidationIssue に。server は zod を直接 import しない（shared の schema 経由）。
 * path が PropertyKey なのは zod 4 の型に合わせるため（symbol のキーは使っていないが、String() で文字にできる）。
 */
export function issuesOf(error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }): ValidationIssue[] {
  return error.issues.map((issue) => ({ path: issue.path.map(String).join('.') || '(root)', message: issue.message }))
}
