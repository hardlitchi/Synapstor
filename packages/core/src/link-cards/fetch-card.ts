// 1 つの URL のカードの中身を取りに行く。外への通信は net/safe-fetch.ts だけを通す。
import { LINK_CARD_IMAGES_MAX, LINK_CARD_TEXT_MAX, type LinkCardProvider, type LinkCardState } from '@synapstor/shared'

import { SafeFetchError, safeFetch, type SafeFetchOptions, type SafeFetchResult } from '../net/safe-fetch.js'
import { cleanText, decodeEntities } from './clean.js'
import { decodeHtml, parseHead } from './parse.js'
import { PROVIDER_IMAGE_HOSTS, X_VIDEO_HOSTS, providerFor, tweetText } from './providers.js'

export type Fetcher = (url: string, options: SafeFetchOptions) => Promise<SafeFetchResult>

export interface FetchedCard {
  state: LinkCardState
  provider: LinkCardProvider
  site_name: string | null
  title: string | null
  description: string | null
  author: string | null
  error_code: string | null
  /** 取りに行く画像の URL（最大 4 つ、https だけ）。取って確かめるのは service（images.ts）。 */
  image_urls: string[]
  /** image_urls と同じ並びで、その画像が表紙の動画の候補（良い順、X だけ）。動画でなければ null。 */
  video_urls: Array<VideoCandidates | null>
  media: 'photo' | 'video' | null
}

export interface VideoCandidates {
  urls: string[]
  /** GIF（音が無く、繰り返して流す）。 */
  loop: boolean
}

const failed = (provider: LinkCardProvider, state: LinkCardState, code: string): FetchedCard => ({
  state,
  provider,
  site_name: null,
  title: null,
  description: null,
  author: null,
  error_code: code,
  image_urls: [],
  video_urls: [],
  media: null,
})

function readJson(result: SafeFetchResult): Record<string, unknown> | null {
  try {
    const value = JSON.parse(result.body.toString('utf8')) as unknown
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** 画像の URL を確かめる（https・相対は base で解決・サイト別のホストの許可）。だめなら null。 */
export function imageUrl(raw: string | null, base: string, provider: LinkCardProvider): string | null {
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw.trim(), base)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  const hosts = PROVIDER_IMAGE_HOSTS[provider]
  if (hosts && !hosts.includes(url.hostname.toLowerCase())) return null
  return url.toString()
}

interface XMedia {
  text: string | null
  author: string | null
  image_urls: string[]
  video_urls: Array<VideoCandidates | null>
  media: 'photo' | 'video' | null
}

/**
 * 1 本の動画の取りに行く候補。mp4 だけ・video.twimg.com だけ。画質は 720p 前後（2.2Mbps）までを高い順に、
 * 25MB を超えて捨てたときのために、もう 1 段低いものを後ろに置く（2 本まで。長い動画で 25MB を 2 回読む無駄を抑える）。
 */
export function videoCandidates(variants: unknown): string[] {
  if (!Array.isArray(variants)) return []
  const mp4: Array<{ url: string; bitrate: number }> = []
  for (const item of variants) {
    if (item === null || typeof item !== 'object') continue
    const v = item as Record<string, unknown>
    if (str(v.content_type) !== 'video/mp4') continue
    const raw = str(v.url)
    if (!raw) continue
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.protocol !== 'https:' || !X_VIDEO_HOSTS.includes(url.hostname.toLowerCase())) continue
    mp4.push({ url: url.toString(), bitrate: typeof v.bitrate === 'number' && Number.isFinite(v.bitrate) ? v.bitrate : 0 })
  }
  const capped = mp4.filter((v) => v.bitrate <= 2_200_000).sort((a, b) => b.bitrate - a.bitrate)
  return capped.slice(0, 2).map((v) => v.url)
}

/** X の窓口（syndication）の応答から本文・投稿者・写真と動画の表紙を取り出す。形が違えば null。 */
export function parseSyndication(json: Record<string, unknown>): XMedia | null {
  const user = json.user !== null && typeof json.user === 'object' ? (json.user as Record<string, unknown>) : null
  const details = Array.isArray(json.mediaDetails) ? (json.mediaDetails as unknown[]) : []
  const urls: string[] = []
  const videos: Array<VideoCandidates | null> = []
  let video = false
  for (const item of details) {
    if (item === null || typeof item !== 'object') continue
    const d = item as Record<string, unknown>
    const type = str(d.type)
    const isVideo = type === 'video' || type === 'animated_gif'
    if (isVideo) video = true
    const image = imageUrl(str(d.media_url_https), 'https://pbs.twimg.com/', 'x')
    if (!image || urls.length >= LINK_CARD_IMAGES_MAX) continue
    urls.push(image)
    const info = d.video_info !== null && typeof d.video_info === 'object' ? (d.video_info as Record<string, unknown>) : null
    const candidates = isVideo ? videoCandidates(info?.variants) : []
    videos.push(candidates.length > 0 ? { urls: candidates, loop: type === 'animated_gif' } : null)
  }
  const text = str(json.text)
  if (text === null && urls.length === 0) return null
  return {
    // 本文の末尾の t.co（写真・リンクの短縮 URL）は、写真を出すので要らない
    text: text === null ? null : text.replace(/\s*https:\/\/t\.co\/\w+/g, ''),
    author: str(user?.screen_name),
    image_urls: urls,
    video_urls: videos,
    media: urls.length === 0 ? null : video ? 'video' : 'photo',
  }
}

export async function fetchCard(url: string, options: SafeFetchOptions, fetcher: Fetcher = safeFetch): Promise<FetchedCard> {
  let target: ReturnType<typeof providerFor>
  try {
    target = providerFor(url)
  } catch {
    return failed('og', 'failed', 'bad_url')
  }
  const { provider } = target
  try {
    if (provider === 'og') {
      const result = await fetcher(target.fetchUrl, { ...options, stopAt: /<\/head\s*>/i })
      if (result.status < 200 || result.status >= 300) return failed(provider, 'failed', `http_${result.status}`)
      if (!/^(?:text\/html|application\/xhtml\+xml)\b/i.test(result.contentType.trim())) return failed(provider, 'failed', 'not_html')
      const meta = parseHead(decodeHtml(result.body, result.contentType))
      const image = imageUrl(meta.image, result.url, provider)
      return {
        state: 'ok',
        provider,
        site_name: cleanText(meta.site_name, LINK_CARD_TEXT_MAX.site_name),
        title: cleanText(meta.title, LINK_CARD_TEXT_MAX.title),
        description: cleanText(meta.description, LINK_CARD_TEXT_MAX.description),
        author: null,
        error_code: null,
        image_urls: image ? [image] : [],
        video_urls: [],
        media: image ? (meta.video ? 'video' : 'photo') : null,
      }
    }
    // X は先に写真・動画の表紙の取れる窓口を試し、だめなら公式の oEmbed（文字だけ）に戻る
    if (provider === 'x' && target.mediaUrl) {
      try {
        const media = await fetcher(target.mediaUrl, { ...options, accept: 'application/json', maxBytes: 256 * 1024 })
        const parsed = media.status >= 200 && media.status < 300 ? readJson(media) : null
        const x = parsed ? parseSyndication(parsed) : null
        if (x) {
          return {
            state: 'ok',
            provider,
            site_name: 'X',
            title: null,
            description: cleanText(x.text === null ? null : decodeEntities(x.text), LINK_CARD_TEXT_MAX.description),
            author: cleanText(x.author, LINK_CARD_TEXT_MAX.author),
            error_code: null,
            image_urls: x.image_urls,
            video_urls: x.video_urls,
            media: x.media,
          }
        }
      } catch {
        // 窓口が変わった・止まった。oEmbed へ
      }
    }
    // oEmbed（宛先はコードに固定）。リダイレクトの検査は同じく効く
    const result = await fetcher(target.fetchUrl, { ...options, accept: 'application/json', maxBytes: 64 * 1024 })
    if (result.status < 200 || result.status >= 300) return failed(provider, 'failed', `http_${result.status}`)
    const json = readJson(result)
    if (!json) return failed(provider, 'failed', 'bad_json')
    if (provider === 'x') {
      const text = tweetText(str(json.html) ?? '')
      return {
        state: 'ok',
        provider,
        site_name: 'X',
        title: null,
        description: cleanText(text === null ? null : decodeEntities(text), LINK_CARD_TEXT_MAX.description),
        author: cleanText(str(json.author_name), LINK_CARD_TEXT_MAX.author),
        error_code: null,
        image_urls: [],
        video_urls: [],
        media: null,
      }
    }
    const thumbnail = imageUrl(str(json.thumbnail_url), 'https://i.ytimg.com/', provider)
    return {
      state: 'ok',
      provider,
      site_name: 'YouTube',
      title: cleanText(str(json.title), LINK_CARD_TEXT_MAX.title),
      description: null,
      author: cleanText(str(json.author_name), LINK_CARD_TEXT_MAX.author),
      error_code: null,
      image_urls: thumbnail ? [thumbnail] : [],
      video_urls: [],
      media: 'video',
    }
  } catch (error) {
    if (error instanceof SafeFetchError) return failed(provider, error.code === 'blocked' ? 'blocked' : 'failed', error.code)
    return failed(provider, 'failed', 'error')
  }
}
