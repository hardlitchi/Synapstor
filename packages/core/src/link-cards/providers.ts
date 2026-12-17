// ページの OGP が取れないサイトの扱い（X・YouTube）。宛先の oEmbed はコードに固定する。
// ページの <link rel="alternate" type="application/json+oembed"> を辿る自動発見はしない（取りに行く先を外のページが決められてしまうため）。
// widgets.js は使わず、oEmbed の html は描かず、文字だけを取り出す。YouTube の埋め込みプレーヤーは画面が押されてから組む（web の render/linkCards.ts、§48 の 2026-12-08 の追記）。
import type { LinkCardProvider } from '@synapstor/shared'

export interface ProviderTarget {
  provider: LinkCardProvider
  /** 取りに行く URL（og ならページそのもの）。 */
  fetchUrl: string
  /** X だけ: 写真・動画の表紙を取る窓口（取れなければ fetchUrl の oEmbed に戻る）。 */
  mediaUrl?: string
}

/** 画像を取りに行ってよいホスト（サイト別の分）。og のページの画像は safe-fetch の規則だけで決める。 */
export const PROVIDER_IMAGE_HOSTS: Partial<Record<LinkCardProvider, readonly string[]>> = {
  x: ['pbs.twimg.com'],
  youtube: ['i.ytimg.com'],
}

/** X の動画（mp4）を取りに行ってよいホスト。 */
export const X_VIDEO_HOSTS: readonly string[] = ['video.twimg.com']

/**
 * X 自身の埋め込み（react-tweet など）が使う窓口の token。公式の文書は無く、仕様が変われば取れなくなる
 * （2026-12-07 に利用者へ伝えて採った。取れなければ oEmbed の文字だけに戻る）。
 */
export function syndicationToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '')
}

const X_HOSTS = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'])
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'])

export function providerFor(raw: string): ProviderTarget {
  const url = new URL(raw)
  const host = url.hostname.toLowerCase()
  // X はページがログイン壁で OGP がほぼ取れない。認証なしの oEmbed（docs.x.com、2026-12 確認）から投稿者と本文の文字を取る
  if (X_HOSTS.has(host) && /^\/[A-Za-z0-9_]{1,15}\/status(?:es)?\/\d{1,25}\/?$/.test(url.pathname)) {
    const tweet = `https://x.com${url.pathname}`
    const id = /\/(\d{1,25})\/?$/.exec(url.pathname)![1]!
    return {
      provider: 'x',
      fetchUrl: `https://publish.x.com/oembed?url=${encodeURIComponent(tweet)}&omit_script=1&dnt=true`,
      mediaUrl: `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=ja&token=${syndicationToken(id)}`,
    }
  }
  if (YOUTUBE_HOSTS.has(host) && (host === 'youtu.be' || url.pathname === '/watch' || url.pathname.startsWith('/shorts/'))) {
    return { provider: 'youtube', fetchUrl: `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url.toString())}` }
  }
  return { provider: 'og', fetchUrl: url.toString() }
}

/** X の oEmbed の html（<blockquote><p>本文</p>— 名前 (@user) 日付</blockquote>）から本文の文字だけを取り出す。 */
export function tweetText(html: string): string | null {
  const p = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html)?.[1]
  if (p === undefined) return null
  return stripHtmlTags(p.replace(/<br\s*\/?>/gi, ' '))
}

/**
 * 文字列から `<…>` のタグ区間を 1 パスで外す（プレーンテキスト抽出用）。
 * 正規表現の 1 回置換だと `<scr<script>ipt>` のような入れ子や閉じない `<` が残りうるため、
 * 文字走査で `<` から `>` までを飛ばす。
 */
function stripHtmlTags(text: string): string {
  let out = ''
  let inTag = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '<') {
      inTag = true
    } else if (ch === '>') {
      if (inTag) inTag = false
    } else if (!inTag) {
      out += ch
    }
  }
  return out
}
