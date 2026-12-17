// 本文の中の添付（/files/<id>/…）を差し替える・外す（decisions §38）。Web の画面と core の両方が同じ結果を出すよう
// ここに置く。原文の他の文字は動かさない（rewrite.ts と同じ考え）。コードの中は例として書かれたものなので触らない。
import { splitCode } from './rewrite.js'

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/

export interface FileReplacement {
  /** 新しい宛先（`/files/<新しい id>/<名前>`）。呼び手が fileUrl() で組む（ここは shared に依存しない）。 */
  url: string
  /**
   * 説明（`![説明]` / `[名前]`）の付け替え。説明が古いファイル名そのままのとき（上げたときに自動で入ったもの）だけ
   * 新しい名前にする。人が書き直した説明は残す（「構成図」と書いた説明が「diagram-v2.png」に化けないように）。
   */
  label?: { from: string; to: string }
  /**
   * 新しい添付を画像の記法（`![]`）で書くか、リンク（`[]`）で書くか。種類が変わる置き換え（画像 → PDF・ダウンロード専用）で
   * `!` を付け外しする。省けば元のまま。
   */
  image?: boolean
}

export interface FileRefResult {
  body: string
  /** 書き換えた（外した）参照の数。 */
  changed: number
  /** 書き換えた後も本文に残る `/files/<id>` の数（コードの中・裸の URL など）。0 でなければ索引にも残る。 */
  remaining: number
}

/** 宛先として書かれた添付の URL。同じ origin を絶対 URL で書いたもの（https://<自分>/files/…）も画面は添付として描くので拾う。 */
function urlPattern(id: string): string {
  return String.raw`(?:https?://[^/\s"'<>()]+)?/files/${id}(?:/[^\s?#)"'<>\]]*)?`
}

/**
 * `/files/<id>` が本文のどこかに出てくる数。shared の extractFileIds（node_files の索引）と同じ区切りで数える
 * （コードの中も数える）。ずれると「外したのに索引に残る」「残っているのに 0 と出る」が起きるため。
 */
export function countFileReferences(body: string, id: string): number {
  assertId(id)
  return [...body.matchAll(new RegExp(String.raw`/files/${id}(?=[/)\s"'>\]]|$)`, 'g'))].length
}

/**
 * 古い添付への参照を新しい添付に付け替える。画像・リンク・参照定義・HTML の img・裸の URL のどれでも、
 * 宛先の `/files/<古い id>/<名前>` を丸ごと新しい URL にする（`?`・`#` の後ろは残す）。
 */
export function replaceFileReferences(body: string, oldId: string, next: FileReplacement): FileRefResult {
  assertId(oldId)
  let changed = 0
  // 1: 直前の `![説明](` / `[説明](`（あれば）、2: 説明、3: `](` と空白と `<`、4: 絶対 URL の origin 部分
  const pattern = new RegExp(String.raw`(?:(!?\[)((?:[^\[\]\\\n]|\\.)*)(\]\(\s*<?))?((?:https?://[^/\s"'<>()]+)?)/files/${oldId}(?:/[^\s?#)"'<>\]]*)?`, 'g')
  const out = splitCode(body).map((segment) => {
    if (segment.code) return segment.text
    return segment.text.replace(pattern, (_m, open?: string, label?: string, mid?: string) => {
      changed++
      const bang = next.image === undefined ? open : next.image ? '![' : '['
      const head = open !== undefined ? `${bang}${next.label && label === next.label.from ? next.label.to : label}${mid}` : ''
      // origin 付きで書かれていても、新しい URL は origin を付けない形にそろえる（別のサーバーに写しても読めるように）
      return `${head}${next.url}`
    })
  })
  const result = out.join('')
  return { body: result, changed, remaining: countFileReferences(result, oldId) }
}

/** 消した場所の印。後で「印だけの行」を行ごと落とすのに使う。本文に NUL が入っていれば別の私用文字にする。 */
function markerFor(body: string): string {
  for (const candidate of ['\u0000', '', '', '']) if (!body.includes(candidate)) return candidate
  return ''
}

/**
 * 添付への参照を本文から外す。画像・リンク（`[![図](…)](…)` のような入れ子も）、参照定義とそれを使う
 * `![説明][名前]`、HTML の `<img>` と `<a>…</a>` を丸ごと消し、消したことで空になった行（リストの印や引用の `>` だけ
 * 残る行を含む）は行ごと落とす。裸の URL・`<URL>` の自動リンク・コードの中は残し、remaining に数える。
 */
export function removeFileReferences(body: string, id: string): FileRefResult {
  assertId(id)
  const url = urlPattern(id)
  const mark = markerFor(body)
  let changed = 0
  const cut = (): string => {
    changed++
    return mark
  }
  const title = String.raw`(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?`
  const inline = new RegExp(String.raw`!?\[(?:[^\[\]\\\n]|\\.)*\]\(\s*(?:<${url}(?:[?#][^\s<>]*)?>|${url}(?:[?#][^\s)<>]*)?)${title}\s*\)`, 'g')
  const img = new RegExp(String.raw`<img\b[^>]*?\bsrc\s*=\s*["']?${url}(?:[?#][^\s"'>]*)?["']?[^>]*>`, 'gi')
  const anchor = new RegExp(String.raw`<a\b[^>]*?\bhref\s*=\s*["']?${url}(?:[?#][^\s"'>]*)?["']?[^>]*>[\s\S]*?</a\s*>`, 'gi')
  const definition = new RegExp(String.raw`(^|\n)[ ]{0,3}\[((?:[^\[\]\\\n]|\\.)+)\]:[ \t]*(?:<${url}(?:[?#][^\s<>]*)?>|${url}(?:[?#]\S*)?)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*(?=\n|$)`, 'g')

  const segments = splitCode(body)
  // 参照定義の名前は本文全体で効くので、先に集める（大文字小文字は区別しない、CommonMark）
  const labels = new Set<string>()
  for (const segment of segments) {
    if (segment.code) continue
    for (const match of segment.text.matchAll(definition)) labels.add(normalizeLabel(match[2]!))
  }
  const pieces = segments.map((segment) => {
    if (segment.code) return segment.text
    let text = segment.text.replace(definition, (_m, lead: string) => `${lead}${cut()}`)
    // `[![図](/files/x)](/files/x)` は内側を消すと `[](/files/x)` が残るので、変わらなくなるまで繰り返す（入れ子は浅いので数回で止まる）
    for (let i = 0; i < 4; i++) {
      const before = changed
      text = text.replace(inline, cut).replace(img, cut).replace(anchor, cut)
      // 画像だけを包んでいたリンク（`[![図](/files/x)](https://…)`）は、中身が消えると押せない空のリンクになるので一緒に消す
      if (mark) text = text.replace(new RegExp(String.raw`\[[ \t]*${mark}[ \t]*\]\([^()\n]*\)`, 'g'), mark)
      if (changed === before) break
    }
    if (labels.size > 0) {
      text = text.replace(/!?\[((?:[^\[\]\\\n]|\\.)*)\]\[((?:[^\[\]\\\n]|\\.)*)\]/g, (match, text1: string, ref: string) =>
        labels.has(normalizeLabel(ref === '' ? text1 : ref)) ? cut() : match,
      )
    }
    return text
  })
  let result = pieces.join('')
  if (mark) {
    result = result
      .split(/(?<=\n)/)
      .filter((line) => {
        if (!line.includes(mark)) return true
        // 印のほかに残るのが空白・リストの印・引用の `>` だけなら、その行は画像のためだけの行だった
        return !/^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]*)?\n?$/.test(line.split(mark).join(''))
      })
      .map((line) => line.split(mark).join(''))
      .join('')
  }
  return { body: result, changed, remaining: countFileReferences(result, id) }
}

function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

function assertId(id: string): void {
  // 正規表現に差し込むので、ULID 以外（`.*` など）を受けない
  if (!ULID.test(id)) throw new Error(`not a file id: ${id}`)
}
