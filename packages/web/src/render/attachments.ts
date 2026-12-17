import { embedPath } from '@synapstor/markdown-core'
import { parseFileUrl } from '@synapstor/shared'

/**
 * =============================================================================
 * 本文の中の添付（画像・リンク）の扱いを決める（DOM を使わない部分）
 * =============================================================================
 * 添付の種類はサーバーが中身から決めたもの（FileRecord の kind・mime）だけを信じる（decisions §22）。
 * ここは「本文の URL がどこを指しているか」を分けるだけで、URL をそのまま画面に使う判断はしない。
 * 添付の URL は id とメタの name から fileUrl() で組み直す（書き手の URL を src に使わない）。
 */

/** GET /api/files?ids= に一度に渡せる数（サーバーの上限と同じ）。 */
export const FILE_META_BATCH = 40

/** 遅らせた画像の URL を持たせる属性。src のままだと v-html した瞬間にブラウザが読み込みを始めてしまう。 */
export const DEFERRED_SRC_ATTR = 'data-synapstor-src'

/**
 * DOMPurify を通した HTML の `<img src>` を、読み込まれない属性に付け替える。
 *
 * 本文の `/api/...` を指す画像は、Cookie 付きの GET を勝手に飛ばせてしまう。差し込み口で src を外すのでは
 * 遅い（v-html した時点でもう読み込みが始まっている）ので、流し込む前の文字列で付け替え、
 * RenderedMarkdown が添付か外部かを見分けてから描く。
 *
 * 入力は DOMPurify が直列化したもの（属性は必ず `name="value"`、値の中の `"` は &quot;、文字の `<` は &lt;）
 * という前提で、属性を 1 つずつ読む。`alt="a>b"` のように値の中に `>` があっても img の終わりと取り違えない。
 */
export function deferImageSources(html: string): string {
  return html.replace(/<img((?:\s+[^\s"'=<>/]+(?:="[^"]*")?)*)\s*\/?>/gi, (_tag, attrs: string) => {
    const next = attrs.replace(/(\s)src="/i, `$1${DEFERRED_SRC_ATTR}="`)
    return `<img${next}>`
  })
}

export type ImageSource =
  /** 添付（/files/<id>/…）。描くのは id とサーバーのメタだけ。 */
  | { type: 'file'; id: string }
  /** ルートからのパスを画像の記法で書いたもの（`![説明](/パス)`）。画像としては読みに行かず、呼び手がノードへのリンクにする（decisions §46）。 */
  | { type: 'node'; path: string }
  /** 別の origin の画像。CSP で読み込まれないので、その旨だけを出す。 */
  | { type: 'external'; url: string }
  /** 同じ origin の添付でないもの（/api/... など）や data: など。描かない。 */
  | { type: 'blocked' }

/**
 * 本文の画像・リンクの URL がどこを指しているか。origin は画面の origin（location.origin）。
 * 同じ origin を絶対 URL で書いた添付（`https://<自分>/files/<id>/x`）も添付として扱う。
 * 本文を別のサーバーから写してきても、id さえ合っていれば読めるように。
 */
export function classifyImageSource(src: string, origin: string): ImageSource {
  const raw = src.trim()
  const direct = parseFileUrl(raw)
  if (direct) return { type: 'file', id: direct }
  // ルートからのパス（`/shop/overview`）はノードを指している。画像としては読みに行かない
  const node = embedPath(raw)
  if (node) return { type: 'node', path: node }

  let url: URL
  try {
    url = new URL(raw, `${origin}/`)
  } catch {
    return { type: 'blocked' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { type: 'blocked' }
  if (url.origin === origin) {
    // 相対の書きかた（`files/<id>`・`./x.png`）は認めない。読む画面の場所で指す先が変わるため
    const absolute = /^[a-z][a-z0-9+.-]*:/i.test(raw)
    const id = absolute ? parseFileUrl(url.pathname) : null
    return id ? { type: 'file', id } : { type: 'blocked' }
  }
  return { type: 'external', url: url.href }
}

/** 大きさを人の読む形に（1024 区切り。OS のファイル一覧と同じ見え方にするため）。 */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '—'
  if (size < 1024) return `${size} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = size / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = value < 10 ? 1 : 0
  return `${value.toFixed(digits)} ${units[unit]}`
}

/** 重なりを除いて、n 件ずつに分ける（GET /api/files?ids= の上限に合わせる）。 */
export function chunkIds(ids: Iterable<string>, size: number = FILE_META_BATCH): string[][] {
  const unique = [...new Set(ids)]
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += size) chunks.push(unique.slice(i, i + size))
  return chunks
}

/**
 * 差し込む記法をまとめる。複数なら 1 つずつ改行で区切り、行の途中に差し込むときは前後に改行を足す
 * （`![…](…)` を文の途中に入れると、画像が段落の中に埋もれて図として並ばないため）。
 */
export function joinInsertion(before: string, after: string, snippets: string[]): string {
  if (snippets.length === 0) return ''
  const lead = before === '' || before.endsWith('\n') ? '' : '\n'
  const tail = after === '' || after.startsWith('\n') ? '' : '\n'
  return `${lead}${snippets.join('\n')}${tail}`
}
