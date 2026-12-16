// HTML の head から OGP・title・description を読む。DOM を作らない小さな読み取りで、外の HTML を実行しない。
import { decodeEntities } from './clean.js'

export interface PageMeta {
  site_name: string | null
  title: string | null
  description: string | null
  /** og:image（無ければ twitter:image）。書かれたまま（相対のこともある）。 */
  image: string | null
  /** og:video があるか、og:type が video.* か（画像を動画の表紙として出す）。 */
  video: boolean
}

/** タグの属性を読む（name="…" / name='…' / name=…）。 */
function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>()
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  let m: RegExpExecArray | null
  while ((m = re.exec(tag)) !== null) {
    const key = m[1]!.toLowerCase()
    if (!out.has(key)) out.set(key, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''))
  }
  return out
}

/** 文字コードを決める（Content-Type → meta charset → UTF-8）。日本のニュースサイトには Shift_JIS・EUC-JP が残っている。 */
export function decodeHtml(body: Buffer, contentType: string): string {
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
  const head = body.subarray(0, 2048).toString('latin1')
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1]
  for (const label of [fromHeader, fromMeta, 'utf-8']) {
    if (!label) continue
    try {
      return new TextDecoder(label).decode(body)
    } catch {
      // 知らない文字コード名は次へ
    }
  }
  return body.toString('utf8')
}

export function parseHead(html: string): PageMeta {
  // head の外（本文）は見ない。</head> が無いページは読めた範囲で
  const end = html.search(/<\/head\s*>|<body[\s>]/i)
  const head = end >= 0 ? html.slice(0, end) : html
  const meta = new Map<string, string>()
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attributes(m[0])
    const key = (a.get('property') ?? a.get('name') ?? '').toLowerCase()
    const content = a.get('content')
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content)
  }
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1]
  return {
    site_name: meta.get('og:site_name') ?? null,
    title: meta.get('og:title') ?? meta.get('twitter:title') ?? (titleTag === undefined ? null : decodeEntities(titleTag)),
    description: meta.get('og:description') ?? meta.get('twitter:description') ?? meta.get('description') ?? null,
    image: meta.get('og:image:secure_url') ?? meta.get('og:image') ?? meta.get('og:image:url') ?? meta.get('twitter:image') ?? meta.get('twitter:image:src') ?? null,
    video: meta.has('og:video') || meta.has('og:video:url') || meta.has('og:video:secure_url') || /^video\./i.test(meta.get('og:type') ?? ''),
  }
}
