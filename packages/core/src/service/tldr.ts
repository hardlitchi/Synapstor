import { SynapstorError } from '@synapstor/shared'
import type { MarkdownAnalyzer } from '../markdown/analyzer.js'
import { changeRatio } from './ops.js'

/**
 * tldr の鮮度検査（TLDR_STALE）。
 *
 * エージェントは検索結果の tldr だけで「読むべきか」を決める（decisions §12）。本文だけ
 * 書き換えて tldr が古いままだと、以後のエージェントが誤った要約で判断し続ける。
 * そこで本文を変えたら tldr を出し直させ、据え置くなら `tldr_unchanged_ack` で明示させる。
 *
 * 前と同じ tldr を「出し直した」ことにして素通りするのも塞ぐ: 変更が大きい
 * （15% を超える書き換え、または見出しの構成が変わった）のに tldr が同じなら止める。
 * 小さな修正（誤字・数行の追記）で毎回 tldr を書き換えさせるのは過剰なので、そこは通す。
 */
export const TLDR_LARGE_CHANGE_RATIO = 0.15

export interface TldrCheckInput {
  previousTldr: string
  previousBody: string
  nextBody: string
  /** 入力された tldr（未指定なら undefined）。 */
  tldr: string | undefined
  ack: boolean
  analyzer: MarkdownAnalyzer
}

/** 書き込みに使う tldr を返す。古いままなら TLDR_STALE を投げる。 */
export function resolveTldr(input: TldrCheckInput): string {
  const { previousTldr, previousBody, nextBody, tldr, ack, analyzer } = input
  const next = tldr?.trim()
  if (previousBody === nextBody) return next ?? previousTldr
  if (ack) return next ?? previousTldr

  if (next === undefined) {
    throw new SynapstorError(
      'TLDR_STALE',
      '本文を変えたのに tldr がありません',
      'Send an updated tldr that reflects the new body, or set tldr_unchanged_ack: true if the summary is still accurate.',
    )
  }
  if (next === previousTldr.trim() && isLargeChange(previousBody, nextBody, analyzer)) {
    throw new SynapstorError(
      'TLDR_STALE',
      '本文を大きく変えたのに tldr が前と同じです',
      `The body changed substantially (>${Math.round(TLDR_LARGE_CHANGE_RATIO * 100)}% or headings changed). Rewrite the tldr, or set tldr_unchanged_ack: true if it is still accurate.`,
    )
  }
  return next
}

export function isLargeChange(before: string, after: string, analyzer: MarkdownAnalyzer): boolean {
  if (changeRatio(before, after) > TLDR_LARGE_CHANGE_RATIO) return true
  const shape = (body: string) => analyzer.outline(body).map((entry) => `${entry.depth}:${entry.text}`).join('\n')
  return shape(before) !== shape(after)
}
