import { SynapstorError } from '@synapstor/shared'
import { sha256Hex, stableStringify } from './text.js'

/**
 * 一覧のカーソル（不透明な base64url）。
 *
 * 中身はクエリのハッシュと位置。ハッシュを入れるのは、エージェントが別の検索の
 * next_cursor を使い回したとき、黙って無関係な位置から返すのではなく
 * VALIDATION_FAILED で気づかせるため。
 */
export interface CursorPayload {
  /** クエリのハッシュ（先頭 16 桁）。 */
  h: string
  /** 位置（offset か、キーセットの最後の値）。 */
  p: string | number
}

export function queryHash(filter: unknown): string {
  return sha256Hex(stableStringify(filter)).slice(0, 16)
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeCursor(cursor: string, expectedHash: string): CursorPayload['p'] {
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw invalidCursor('カーソルを読めません')
  }
  if (
    payload === null ||
    typeof payload !== 'object' ||
    typeof (payload as CursorPayload).h !== 'string' ||
    !['string', 'number'].includes(typeof (payload as CursorPayload).p)
  ) {
    throw invalidCursor('カーソルの形が違います')
  }
  if ((payload as CursorPayload).h !== expectedHash) {
    throw invalidCursor('カーソルは別の検索条件のものです')
  }
  return (payload as CursorPayload).p
}

function invalidCursor(message: string): SynapstorError {
  return new SynapstorError(
    'VALIDATION_FAILED',
    message,
    'Use next_cursor only with the same query and filters that produced it, or omit cursor to start over.',
    { issues: [{ path: 'cursor', message }] },
  )
}
