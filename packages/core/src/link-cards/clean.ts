// リンクカードに入れる外の文字の掃除。外のページの文字は信用しないので、保存の前にここを必ず通す。
// 画面は文字だけで描くので HTML の害は無いが、bidi で並びを偽る・制御文字で崩す・長文で画面を埋めるのを防ぐ。

/** 制御文字・bidi の制御・ゼロ幅の文字（題名の偽装に使われる）。 */
const STRIP = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿￹-￻]/g

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

/** HTML の実体参照を 1 回だけ戻す（&amp;lt; を < にまでは戻さない）。 */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,8});/gi, (all, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ''
    }
    return NAMED[name.toLowerCase()] ?? all
  })
}

/** 保存できる文字にする。空になったら null。max は文字（コードポイント）の数で、切ったら … を付ける。 */
export function cleanText(raw: string | null | undefined, max: number): string | null {
  if (raw === null || raw === undefined) return null
  const text = raw.normalize('NFC').replace(STRIP, '').replace(/\s+/g, ' ').trim()
  if (text === '') return null
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text
}

/** URL を控えのキーにする（フラグメントは同じページなので落とす。クエリは別のページになりうるので残す）。 */
export function urlKey(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    url.hash = ''
    return url.toString()
  } catch {
    return null
  }
}
