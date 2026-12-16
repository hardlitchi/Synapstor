// リンクカード（decisions §48）の判定: どの段落をカードにするか。記法は足さず「段落が裸の URL 1 つだけ」で決める。
// Web の描画（html.ts）とサーバーの取得（extractCardUrls）が同じ規則を使うよう、ここに 1 か所だけ置く。
import { parseBody } from './analyze.js'
import type { Block } from './types.js'
import { isLinkPart, isTextPart } from './types.js'

/** 1 本文でカードにする数の上限。超えた分はふつうのリンク（取得の数も同じ上限で抑える）。 */
export const LINK_CARD_MAX_PER_BODY = 20

/** 段落の HTML に付ける class（§43 の型の class と同じく、markdown-core が HTML に足す数少ない印）。 */
export const LINK_CARD_CLASS = 'md-card'

/**
 * この段落がカードなら URL を返す。
 * - 段落の部品が「裸の URL（kind bare）」1 つだけ（前後の空白は除く）で、http(s) のもの。
 * - `<https://…>`（autolink）と `[文字](url)` はカードにしない。これがカードにしたくないときの逃げ道。
 *   HTML の上では bare と autolink は同じ <a> になるので、見分けは parse の結果でしかできない。
 * - `www.` 始まりは宛先が推測なのでカードにしない。
 */
export function cardUrlOfBlock(b: Block): string | null {
  if (b.type !== 'p' || !b.parts) return null
  let url: string | null = null
  for (const p of b.parts) {
    if (isTextPart(p) && !p.code && p.text.trim() === '') continue
    if (url !== null || !isLinkPart(p) || p.kind !== 'bare') return null
    url = p.to
  }
  return url !== null && /^https?:\/\/[^\s/]/i.test(url) ? url : null
}

/**
 * 最上位の段（リスト・引用・脚注の中は除く。URL の箇条書きをカードの縦並びにしないため）のうち、
 * カードにするものを先頭から上限まで。§43 の型の印が真上に付いた段落は段落として扱う（書いた人がそう望んでいる）。
 */
export function cardBlocks(blocks: Block[]): Map<Block, string> {
  const out = new Map<Block, string>()
  for (let k = 0; k < blocks.length && out.size < LINK_CARD_MAX_PER_BODY; k++) {
    const b = blocks[k]!
    const prev = blocks[k - 1]
    if (prev && prev.type === 'style' && b.blank === 0) continue
    const url = cardUrlOfBlock(b)
    if (url !== null) out.set(b, url)
  }
  return out
}

/** 本文のカードの URL（重複を除き、書かれた順）。サーバーが取得の対象を決めるのに使う。 */
export function extractCardUrls(body: string): string[] {
  const { blocks } = parseBody(body)
  return [...new Set(cardBlocks(blocks).values())]
}
