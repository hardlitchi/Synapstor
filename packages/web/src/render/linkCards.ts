// リンクカード（decisions §48）を DOM に組む。画面（RenderedMarkdown）と書き出し（share/exportHtml.ts）が同じ関数を使う。
// 外のページの文字は textContent だけで入れる（innerHTML を使わない）。行き先は本文の href だけで、控えの URL では置き換えない
// （カードの見た目と飛ぶ先がずれないように）。ホスト名は href から導いて必ず出す（題名だけ偽装されても行き先が分かる）。
import { LINK_CARD_CLASS } from '@synapstor/markdown-core'
import { LINK_CARD_IMAGES_MAX, type LinkCardImage, type LinkCardView } from '@synapstor/shared'

export interface LinkCardTarget {
  /** markdown-core が出した <p class="md-card">。 */
  paragraph: HTMLElement
  /** 本文の href（safeUrl と DOMPurify を通ったもの）。 */
  url: string
}

export interface LinkCardText {
  site: string
  title: string
  description: string | null
  host: string
  /** 中身が無い理由など、小さく添える一言。 */
  note: string | null
}

/** カードにする段落を集める。リンクが 1 つだけで http(s) のものに限る（本文の生の HTML が同じ class を書いても形が違えば触らない）。 */
export function linkCardTargets(root: HTMLElement): LinkCardTarget[] {
  const out: LinkCardTarget[] = []
  for (const paragraph of Array.from(root.querySelectorAll<HTMLElement>(`p.${LINK_CARD_CLASS}`))) {
    const anchors = paragraph.querySelectorAll('a')
    if (anchors.length !== 1 || paragraph.children.length !== 1) continue
    const url = anchors[0]!.getAttribute('href') ?? ''
    if (!/^https?:\/\//i.test(url)) continue
    out.push({ paragraph, url })
  }
  return out
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** 見せる文字を決める。控えが無い・取れなかった・止めてあるときはドメインと URL だけ。 */
export function linkCardText(url: string, view: LinkCardView | null | undefined, enabled = true): LinkCardText {
  const host = hostOf(url)
  if (!view || view.state !== 'ok') {
    const note = !enabled ? null : view?.state === 'blocked' ? 'LAN などの宛先なので内容は取得しません' : view?.state === 'failed' ? '内容を取得できませんでした' : null
    return { site: host, title: url, description: null, host, note }
  }
  if (view.provider === 'x') {
    return { site: 'X', title: view.author ? `@${view.author} のポスト` : 'X のポスト', description: view.description, host, note: null }
  }
  return {
    site: view.site_name ?? host,
    title: view.title ?? url,
    description: view.description,
    host,
    note: view.provider === 'youtube' && view.author ? view.author : null,
  }
}

/**
 * 画像の並び。src はサーバーの置き場（/api/link-cards/images/<sha256>）だけで、外の URL は使わない。
 * ここでの動画は表紙に ▶ を重ねるだけで、押すとカード全体のリンクで元のサイトへ行く（書き出し・動画を取り込めなかったもの）。
 */
function mediaBlock(doc: Document, images: LinkCardImage[], media: 'photo' | 'video' | null, post: boolean): HTMLElement {
  const box = doc.createElement('span')
  const shown = post ? images.slice(0, LINK_CARD_IMAGES_MAX) : images.slice(0, 1)
  box.className = `link-card-media${post ? ` link-card-media-grid link-card-media-${shown.length}` : ''}`
  for (const image of shown) {
    if (!image.url.startsWith('/api/link-cards/images/')) continue
    const img = doc.createElement('img')
    img.setAttribute('src', image.url)
    img.setAttribute('alt', '')
    img.setAttribute('loading', 'lazy')
    img.setAttribute('decoding', 'async')
    if (image.width > 0 && image.height > 0) {
      img.setAttribute('width', String(image.width))
      img.setAttribute('height', String(image.height))
    }
    box.append(img)
  }
  if (media === 'video') {
    const play = span(doc, 'link-card-play', '▶')
    play.setAttribute('aria-label', '動画（元のサイトで再生）')
    box.append(play)
  }
  return box
}

function span(doc: Document, className: string, text: string): HTMLElement {
  const el = doc.createElement('span')
  el.className = className
  el.textContent = text
  return el
}

/** YouTube の URL から動画の ID を取り出す（watch?v=・youtu.be・shorts）。形が違えば null（プレーヤーを組まない）。 */
export function youtubeId(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  const host = u.hostname.toLowerCase()
  let id: string | null = null
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0] ?? null
  else if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(host)) {
    if (u.pathname === '/watch') id = u.searchParams.get('v')
    else if (u.pathname.startsWith('/shorts/')) id = u.pathname.split('/')[2] ?? null
  }
  return id !== null && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null
}

const reducedMotion = (doc: Document): boolean => doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false

/**
 * X の投稿の写真と動画をその場で見せる並び（カードのリンクの外に置く。<a> の中に操作できる部品は入れられないため）。
 * 動画の src はサーバーの置き場（/api/link-cards/videos/<sha256>）だけ。最初は表紙だけで、押されるまで読まない（preload none）。
 */
function postPlayer(doc: Document, images: LinkCardImage[]): HTMLElement {
  const shown = images.slice(0, LINK_CARD_IMAGES_MAX)
  const box = doc.createElement('span')
  box.className = `link-card-media link-card-media-grid link-card-media-${shown.length}`
  for (const image of shown) {
    if (!image.url.startsWith('/api/link-cards/images/')) continue
    if (image.video_url && image.video_url.startsWith('/api/link-cards/videos/')) {
      const video = doc.createElement('video')
      video.setAttribute('src', image.video_url)
      video.setAttribute('poster', image.url)
      video.setAttribute('preload', 'none')
      video.setAttribute('playsinline', '')
      video.setAttribute('controls', '')
      if (image.width > 0 && image.height > 0) {
        video.setAttribute('width', String(image.width))
        video.setAttribute('height', String(image.height))
      }
      // GIF は音が無いので消音・繰り返し。動きを減らす設定の端末では勝手に流さない
      if (image.loop) {
        video.setAttribute('loop', '')
        video.setAttribute('muted', '')
        video.muted = true
        if (!reducedMotion(doc)) video.setAttribute('autoplay', '')
      }
      box.append(video)
      continue
    }
    const img = doc.createElement('img')
    img.setAttribute('src', image.url)
    img.setAttribute('alt', '')
    img.setAttribute('loading', 'lazy')
    img.setAttribute('decoding', 'async')
    if (image.width > 0 && image.height > 0) {
      img.setAttribute('width', String(image.width))
      img.setAttribute('height', String(image.height))
    }
    box.append(img)
  }
  return box
}

/**
 * YouTube のプレーヤー。最初はサーバーが配るサムネイルと ▶ のボタンだけで、押されてから youtube-nocookie.com の iframe を組む
 * （開いただけでは YouTube へ何も送らない。CSP の frame-src はこの宛先だけを許す、decisions §48 の 2026-12-08 の追記）。
 */
function youtubePlayer(doc: Document, id: string, image: LinkCardImage, title: string): HTMLElement {
  const box = doc.createElement('span')
  box.className = 'link-card-media link-card-youtube'
  const button = doc.createElement('button')
  button.type = 'button'
  button.className = 'link-card-youtube-start'
  button.setAttribute('aria-label', `再生: ${title}`)
  const img = doc.createElement('img')
  img.setAttribute('src', image.url)
  img.setAttribute('alt', '')
  img.setAttribute('loading', 'lazy')
  img.setAttribute('decoding', 'async')
  button.append(img, span(doc, 'link-card-play', '▶'))
  button.addEventListener('click', () => {
    const frame = doc.createElement('iframe')
    frame.setAttribute('src', `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1&rel=0`)
    frame.setAttribute('title', title)
    frame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen')
    frame.setAttribute('allowfullscreen', '')
    // YouTube は参照元が無いと再生を断る（エラー 153）。origin だけを渡す
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin')
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-popups')
    box.replaceChildren(frame)
  })
  box.append(button)
  return box
}

/** 画面でその場で再生できる部品。書き出し・取り込めた動画が無いもの・YouTube の ID が読めないものは null（表紙に ▶ のリンク）。 */
function playerFor(doc: Document, target: LinkCardTarget, view: LinkCardView, title: string): { el: HTMLElement; place: 'before' | 'after' } | null {
  const images = view.images ?? []
  if (view.provider === 'x' && images.some((image) => image.video_url)) return { el: postPlayer(doc, images), place: 'after' }
  if (view.provider === 'youtube' && images[0]) {
    const id = youtubeId(target.url)
    if (id) return { el: youtubePlayer(doc, id, images[0], title), place: 'before' }
  }
  return null
}

/**
 * 段落の中身をカードにする。段落（p.md-card）は残し、中のリンクを組み替える。何度呼んでも同じ形になる。
 * forExport なら target・rel を付けない（書き出しの rewriteLinks が外部リンクの扱いを決める）。
 * 動画をその場で再生できるときは、プレーヤーをリンクの外（上か下）に置き、リンクと 1 枚の枠に見せる。
 */
export function fillLinkCard(target: LinkCardTarget, view: LinkCardView | null | undefined, options: { enabled?: boolean; forExport?: boolean } = {}): void {
  const doc = target.paragraph.ownerDocument
  const text = linkCardText(target.url, view, options.enabled ?? true)
  const anchor = doc.createElement('a')
  anchor.className = 'link-card'
  anchor.setAttribute('href', target.url)
  if (!options.forExport) {
    anchor.target = '_blank'
    anchor.rel = 'noopener noreferrer nofollow'
  }
  const images = view && view.state === 'ok' ? (view.images ?? []) : []
  const player = view && view.state === 'ok' && !options.forExport ? playerFor(doc, target, view, text.title) : null
  // ページの画像（og:image）は文字の上に 1 枚、投稿の写真（X）は文字の下に並べる（投稿は本文が主役のため）
  const media = images.length > 0 && !player ? mediaBlock(doc, images, view?.media ?? null, view?.provider === 'x') : null
  if (media && view?.provider !== 'x') anchor.append(media)
  anchor.append(span(doc, 'link-card-site', text.site), span(doc, 'link-card-title', text.title))
  if (text.description) anchor.append(span(doc, 'link-card-desc', text.description))
  if (media && view?.provider === 'x') anchor.append(media)
  const foot = span(doc, 'link-card-host', text.host)
  if (text.note) foot.append(doc.createTextNode(` · ${text.note}`))
  anchor.append(foot)
  // 紙では押せないので URL を文字で残す（@media print でだけ見せる）
  anchor.append(span(doc, 'link-card-url', target.url))
  target.paragraph.classList.toggle('link-card-has-player', player !== null)
  if (!player) {
    target.paragraph.replaceChildren(anchor)
    return
  }
  player.el.classList.add('link-card-player', `link-card-player-${player.place}`)
  anchor.classList.add(player.place === 'before' ? 'link-card-joined-top' : 'link-card-joined-bottom')
  if (player.place === 'before') target.paragraph.replaceChildren(player.el, anchor)
  else target.paragraph.replaceChildren(anchor, player.el)
}
