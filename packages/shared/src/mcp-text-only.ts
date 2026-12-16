// MCP の応答から structuredContent を省くかどうか（decisions §53・§54）。インスタンスの既定は環境変数 SYNAPSTOR_MCP_TEXT_ONLY、
// 接続ごとの上書きはこのヘッダー。serve（読む側）と stdio の中継・CLI（付ける側）が同じ名前と値の読み方を使う。

/** 接続ごとの上書き。値は 1 / 0（true / false・on / off も受ける）。 */
export const MCP_TEXT_ONLY_HEADER = 'x-synapstor-text-only'

/**
 * ヘッダーや CLI の値を読む。読めない値・無い値は null（= インスタンスの既定に従う）。
 * 書き損じで接続を断らないのは、応答の形を変えるだけの補助で、権限にも関わらないため。
 */
export function parseTextOnlyFlag(value: string | null | undefined): boolean | null {
  const v = value?.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false
  return null
}
