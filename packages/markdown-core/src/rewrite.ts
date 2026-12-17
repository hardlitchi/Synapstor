/**
 * =============================================================================
 * リンクの書き換え（共有の取り込み、decisions §26）
 * =============================================================================
 * 取り込みでは送り手の id とパスを受け手のものに付け替える。本文を段に分けて組み直すと
 * 書き手の改行や記号の選びかたが変わってしまうので、ここでは原文の文字列の中で宛先の部分だけを置き換え、
 * それ以外の 1 文字も動かさない。
 *
 * 書き換えないところ:
 * - フェンスのコードブロック（``` / ~~~）とコードスパン（`…`）の中。例として書いた URL を変えないため
 * - 外部の URL、相対パスのリンク（同じ prefix の下へまとめて移るなら、相対のままで辿れる。呼び手が relative を渡したときだけ触る）
 *
 * 書き換えるもの（どれも呼び手の関数が null を返したら触らない）:
 * - `synapstor://node/<id>`（リンクの宛先でも、裸で書かれていても）→ node
 * - `/files/<id>/<名前>`（リンク・画像の宛先）→ file（名前の部分は残す）
 * - `/` 始まりのリンクの宛先と wikilink（`[[a/b]]` はルートからのパス）→ path
 * 参照定義（`[x]: /a/b`）も同じ宛先として扱う。
 */

export type LinkRewriter = ReadonlyMap<string, string> | ((value: string) => string | null | undefined)

export interface LinkRewriteMap {
  /** `synapstor://node/<id>` の id を付け替える。 */
  node?: LinkRewriter
  /** `/files/<id>/…` の id を付け替える。 */
  file?: LinkRewriter
  /**
   * ノードのパス（`/` 始まり、`.md` と `#…` を外したもの）を付け替える。wikilink と `/` 始まりのリンクで呼ぶ。
   * 返したパスに、元の `.md` や `#見出し` を付け直して書く。
   */
  path?: LinkRewriter
  /**
   * 相対パスのリンクの宛先（`../a/b.md#節` のように書かれたまま。スキーム付き・`#` だけ・`//` 始まりは渡さない）。
   * 返した文字列で宛先をまるごと置き換える。取り込みは使わない（同じ prefix の下へまとめて移るので相対のままで辿れる）。
   * 人の移動（decisions §31）は、書き手のパスが変わると相対の宛先がずれるので、ずれるものだけを絶対パスに直すのに使う。
   */
  relative?: LinkRewriter
}

export interface RewriteResult {
  body: string
  /** 書き換えた宛先の数。 */
  rewritten: number
  /** 見つけたが呼び手が null を返した（書き換えなかった）宛先の数。範囲の外を指すリンクの警告に使う。 */
  untouched: number
}

const ULID = '[0-7][0-9A-HJKMNP-TV-Z]{25}'
const NODE_REF = new RegExp(`^synapstor://node/(${ULID})`)
const FILE_REF = new RegExp(`^/files/(${ULID})(?=[/?#]|$)`)
/**
 * 宛先を拾う 1 本の正規表現。左から順に重ならずに当てるので、同じ宛先を 2 度書き換えない。
 * 1: wikilink の中身 / 2: インラインリンクの `](` の後の宛先 / 3: 参照定義の宛先 / 4: 裸の synapstor://
 * wikilink の中身と別名は `[` で打ち切る。打ち切らないと `[[[[…` の 1 行で開始位置ごとに行末まで読み直し、
 * 長さの 2 乗の時間がかかる（取り込みは他人の本文なので、細工された 1 行で serve を止められてしまう）。
 * `<…>` の宛先も同じ理由で `<` を含めない（CommonMark でも `<…>` の宛先は `<` を含まない）。
 */
const LINKS = new RegExp(
  [
    String.raw`\[\[([^\[\]|\n]+)(?=(?:\|[^\[\]\n]+)?\]\])`,
    String.raw`\]\(\s*(<[^<>\n]*>|[^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)`,
    String.raw`(?:^|(?<=\n))[ ]{0,3}\[[^\]\n]+\]:[ \t]*(<[^<>\n]*>|\S+)`,
    `(synapstor://node/${ULID})`,
  ].join('|'),
  'g',
)

export function rewriteLinks(body: string, map: LinkRewriteMap): RewriteResult {
  const result: RewriteResult = { body: '', rewritten: 0, untouched: 0 }
  const out: string[] = []
  for (const segment of splitCode(body)) {
    if (segment.code) {
      out.push(segment.text)
      continue
    }
    out.push(
      segment.text.replace(LINKS, (match: string, wiki?: string, inline?: string, def?: string, bare?: string) => {
        const raw = wiki ?? inline ?? def ?? bare
        if (raw === undefined) return match
        const next = wiki !== undefined ? rewriteWiki(raw, map) : rewriteDestination(raw, map)
        if (next === undefined) return match
        if (next === null) {
          result.untouched++
          return match
        }
        result.rewritten++
        // 宛先は一致の末尾にある（wikilink は先頭の `[[` の後ろ）。前の部分（`](` や参照名）はそのまま残す
        const at = match.lastIndexOf(raw)
        return match.slice(0, at) + next + match.slice(at + raw.length)
      }),
    )
  }
  result.body = out.join('')
  return result
}

/** 書き換えた宛先、呼び手が拒んだら null、内部のリンクでなければ undefined。 */
function rewriteDestination(raw: string, map: LinkRewriteMap): string | null | undefined {
  const bracketed = raw.startsWith('<') && raw.endsWith('>')
  const dest = bracketed ? raw.slice(1, -1) : raw
  const wrap = (value: string) => (bracketed ? `<${value}>` : value)

  const node = NODE_REF.exec(dest)
  if (node) {
    const next = apply(map.node, node[1]!)
    return next === undefined ? undefined : next === null ? null : wrap(`synapstor://node/${next}${dest.slice(node[0].length)}`)
  }
  const file = FILE_REF.exec(dest)
  if (file) {
    const next = apply(map.file, file[1]!)
    return next === undefined ? undefined : next === null ? null : wrap(`/files/${next}${dest.slice(file[0].length)}`)
  }
  if (dest.startsWith('//')) return undefined
  if (!dest.startsWith('/')) {
    if (dest === '' || dest.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(dest)) return undefined
    const next = apply(map.relative, dest)
    return next === undefined || next === null ? next : wrap(next)
  }
  const next = rewritePathText(dest, map, true)
  return next === undefined || next === null ? next : wrap(next)
}

/** wikilink の中身（`a/b#節`）。ルートからのパスなので、先頭の `/` の有無は元に合わせて書き戻す。 */
function rewriteWiki(raw: string, map: LinkRewriteMap): string | null | undefined {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return undefined
  const lead = raw.slice(0, raw.indexOf(trimmed))
  const trail = raw.slice(lead.length + trimmed.length)
  const slash = trimmed.startsWith('/')
  const next = rewritePathText(slash ? trimmed : `/${trimmed}`, map, false)
  if (next === undefined || next === null) return next
  return lead + (slash ? next : next.slice(1)) + trail
}

/**
 * `/a/b.md#節?x` のうちパスの部分だけを付け替える。%xx で書かれたパスは、呼び手が照合できる形（復号したもの）で渡し、
 * 書き戻すときも符号化しない（取り込んだ prefix は規則上 URL に書ける文字だけとは限らないが、
 * 画面の解決（internalLinkTarget）は復号してから照合するので、どちらで書いても同じノードに届く）。
 */
function rewritePathText(text: string, map: LinkRewriteMap, allowQuery: boolean): string | null | undefined {
  if (!map.path) return undefined
  const cut = text.search(allowQuery ? /[?#]/ : /#/)
  const pathPart = cut === -1 ? text : text.slice(0, cut)
  const rest = cut === -1 ? '' : text.slice(cut)
  const md = /\.md$/i.exec(pathPart)
  let bare = (md ? pathPart.slice(0, md.index) : pathPart).replace(/\/+$/, '')
  try {
    bare = decodeURIComponent(bare)
  } catch {
    // 壊れた %xx はそのまま照合する（当たらなければ untouched に数えるだけ）
  }
  if (bare === '' || bare === '/') return undefined
  const next = apply(map.path, bare)
  if (next === undefined || next === null) return next
  return `${next}${md ? md[0] : ''}${rest}`
}

function apply(rewriter: LinkRewriter | undefined, value: string): string | null | undefined {
  if (!rewriter) return undefined
  const next = typeof rewriter === 'function' ? rewriter(value) : rewriter.get(value)
  // 呼び手が「同じ値」を返したら書き換えなかった扱い（数えない）
  if (next === value) return undefined
  return next ?? null
}

// --- コードを避ける -------------------------------------------------------------------

export interface Segment {
  text: string
  code: boolean
}

const FENCE_OPEN = /^[ \t>]*?(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+)?[ ]{0,3}(`{3,}|~{3,})(.*)$/

/**
 * 本文をコード（フェンスとコードスパン）とそれ以外に分ける。つなげると元の文字列にちょうど戻る。
 * 引用やリストの中のフェンスも、同じ記号で閉じるまでをコードにする（厳密な CommonMark の入れ子は追わない。
 * 読み違えても「書き換えない」側に倒れるだけで、原文は壊さない）。
 */
export function splitCode(body: string): Segment[] {
  const segments: Segment[] = []
  const lines = body.split(/(?<=\n)/)
  let prose = ''
  let fence: { char: string; length: number } | null = null
  let code = ''
  for (const line of lines) {
    const content = line.replace(/\n$/, '')
    if (fence) {
      code += line
      const close = new RegExp(`^[ \\t>]*?[ ]{0,3}\\${fence.char}{${fence.length},}[ \\t]*$`)
      if (close.test(content)) {
        segments.push({ text: code, code: true })
        code = ''
        fence = null
      }
      continue
    }
    const open = FENCE_OPEN.exec(content)
    // ``` の後ろの情報文字列に ` があるものはフェンスではない（CommonMark）
    if (open && !(open[1]!.startsWith('`') && open[2]!.includes('`'))) {
      if (prose) segments.push(...splitSpans(prose))
      prose = ''
      fence = { char: open[1]![0]!, length: open[1]!.length }
      code = line
      continue
    }
    prose += line
  }
  if (fence) segments.push({ text: code, code: true })
  if (prose) segments.push(...splitSpans(prose))
  return segments
}

/** コードスパン: 同じ長さの ` の並びで閉じるまで。閉じが無ければただの文字（CommonMark）。空行はまたがない。 */
function splitSpans(text: string): Segment[] {
  const segments: Segment[] = []
  let last = 0
  let i = 0
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] !== '`') {
      i++
      continue
    }
    let run = 1
    while (text[i + run] === '`') run++
    const closer = findCloser(text, i + run, run)
    if (closer === -1) {
      i += run
      continue
    }
    if (i > last) segments.push({ text: text.slice(last, i), code: false })
    segments.push({ text: text.slice(i, closer + run), code: true })
    i = closer + run
    last = i
  }
  if (last < text.length) segments.push({ text: text.slice(last), code: false })
  return segments
}

function findCloser(text: string, from: number, run: number): number {
  let j = from
  while (j < text.length) {
    if (text[j] === '\n' && /^\n[ \t]*\n/.test(text.slice(j))) return -1
    if (text[j] !== '`') {
      j++
      continue
    }
    let k = 1
    while (text[j + k] === '`') k++
    if (k === run) return j
    j += k
  }
  return -1
}
