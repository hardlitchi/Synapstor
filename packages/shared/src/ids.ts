import { z } from 'zod'

/**
 * ULID（Crockford Base32、26 文字）。
 * 時刻順に並ぶので、revisions や change_log を id 順に読めば作成順になる。
 * 先頭文字が 0–7 に限られるのは、48 bit の時刻部が 26 文字に収まる範囲だから。
 */
export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/

export const UlidSchema = z.string().regex(ULID_PATTERN, 'ULID（26 文字の Crockford Base32）ではありません')
export type Ulid = z.infer<typeof UlidSchema>

export function isUlid(value: string): boolean {
  return ULID_PATTERN.test(value)
}

/**
 * 日時は UTC の ISO 8601 文字列で持つ。
 * SQLite に日付型が無く、文字列のまま比較しても順序が崩れない形に揃えるため。
 */
export const TimestampSchema = z.string().datetime({ offset: false })
export type Timestamp = z.infer<typeof TimestampSchema>
