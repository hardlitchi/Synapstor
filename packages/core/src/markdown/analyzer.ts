import {
  codeBlocks,
  collapseBlocks,
  extractEmbeds,
  extractLinks as extractMarkdownLinks,
  inlineMath,
  locateSection,
  outline as markdownOutline,
  replaceSection as replaceMarkdownSection,
  slugify,
  toPlainText,
} from '@synapstor/markdown-core'
import type { OutlineEntry } from '@synapstor/shared'

/**
 * =============================================================================
 * MarkdownAnalyzer: core が本文について知りたいことの口
 * =============================================================================
 * 解析の本体は @synapstor/markdown-core（vellum 由来、decisions §1）。Web の描画と同じ解析器を使うので、
 * 画面の目次・見出しのアンカーと、fetch_node の outline・replace_section の節が食い違わない。
 *
 * core の他の場所はこの interface しか見ない。M1 では markdown-core が揃う前に ATX 見出しと
 * フェンスだけを見る仮の実装を置いていたが、setext 見出し・引用の中の `#`・字下げコードを
 * 見出しと取り違えるので、markdown-core に置き換えて仮の実装は捨てた。
 *
 * 位置は UTF-16 の文字オフセット（JS の string index）で返す。節の切り出しを
 * `body.slice(start, end)` の形で済ませるため。
 */

export interface SectionRange {
  anchor: string
  /** 見出しの文字列（# と閉じの # を除いたもの）。 */
  text: string
  depth: number
  /** 見出し行の先頭。 */
  start: number
  /** 見出し行の直後（改行を含む）。ここから end までが節の中身。 */
  contentStart: number
  /** 次の同じか浅い見出しの先頭、なければ本文の終わり。 */
  end: number
}

export interface ExtractedLink {
  /** リンクの宛先の原文（`/architecture/auth#節`、`auth-flow`、`synapstor://node/<id>`）。 */
  target: string
  origin: 'wikilink' | 'markdown' | 'node-ref'
}

export interface FenceBlock {
  /** info 文字列の最初の語（```mermaid → mermaid）。数式（`$$` と文中の `$…$`）は 'math'。無ければ空文字。 */
  lang: string
  content: string
  /** 開きフェンスの行番号（0 始まり）。文中の数式はそれを含む段の最初の行。 */
  line: number
  /** 文中の数式（`$…$`）なら true。中身の行は開きの次の行から数えない。 */
  inline?: boolean
}

export interface CollapseRequest {
  /** この行数を超えるブロックを畳む。 */
  maxLines?: number
  /** 畳む言語を絞る。 */
  langs?: string[]
  /** 記法ごとの一言要約（PluginHost の summarize）。 */
  summarize?: (lang: string, code: string) => string | undefined
}

export interface MarkdownAnalyzer {
  outline(body: string): OutlineEntry[]
  /** 見出しの anchor か本文（大文字小文字は区別しない）で節を探す。 */
  section(body: string, anchorOrText: string): SectionRange | null
  /**
   * 節を差し替えた本文。見つからなければ null。text が同じレベルの見出しで始まれば見出しごと、
   * そうでなければ見出しを残して中身（小見出しを含む）を差し替える（replace_section op）。
   */
  replaceSection(body: string, anchorOrText: string, text: string): string | null
  extractLinks(body: string): ExtractedLink[]
  /** 記法プラグイン（decisions §15）の検証に使う。コードブロック・数式ブロック・文中の数式。 */
  fences(body: string): FenceBlock[]
  /** 記法を外した文字列（検索・要約の材料）。 */
  plainText(body: string): string
  /** 大きなコード・図・数式を 1 行に畳む（エージェントに渡すときのトークン節約）。 */
  collapseBlocks(body: string, request?: CollapseRequest): string
}

/** 見出しの指定のゆれ（`## 認証`、`#認証`、`Auth Flow`）を吸収して節を探す。 */
function findSection(body: string, anchorOrText: string): SectionRange | null {
  const wanted = anchorOrText.trim().replace(/^#+\s*/, '')
  if (wanted === '') return null
  // markdown-core は anchor → 見出しの文字 → 大文字小文字を無視した文字、の順に探す。
  // 「Auth Flow」のように anchor の書きかたで来たものは slug にしてもう一度探す
  const found = locateSection(body, wanted) ?? (slugify(wanted) !== wanted ? locateSection(body, slugify(wanted)) : null)
  if (!found || !body.includes('\r\n')) return found
  // markdown-core は CRLF を LF にそろえた本文での位置を返す。fetch_node は元の本文を切るので読み替える
  const toOriginal = originalOffsets(body)
  return { ...found, start: toOriginal(found.start), contentStart: toOriginal(found.contentStart), end: toOriginal(found.end) }
}

/** LF にそろえた本文の位置 → 元の本文（CRLF を含む）の位置。CRLF 1 つで 1 文字ずれる。 */
function originalOffsets(body: string): (offset: number) => number {
  const crlfAt: number[] = [] // LF にそろえた本文で、元が CRLF だった改行の位置
  let shift = 0
  for (let k = body.indexOf('\r\n'); k !== -1; k = body.indexOf('\r\n', k + 2)) {
    crlfAt.push(k - shift)
    shift++
  }
  return (offset) => offset + crlfAt.filter((at) => at < offset).length
}

export const markdownCoreAnalyzer: MarkdownAnalyzer = {
  outline(body) {
    return markdownOutline(body).map(({ depth, text, anchor, chars }) => ({ depth, text, anchor, chars }))
  },

  section(body, anchorOrText) {
    return findSection(body, anchorOrText)
  },

  replaceSection(body, anchorOrText, text) {
    const range = findSection(body, anchorOrText)
    // markdown-core の照合に任せると slug の別名で見つけた節を引けないので、見つけた anchor で渡し直す
    return range ? replaceMarkdownSection(body, range.anchor, text) : null
  },

  extractLinks(body) {
    const links: ExtractedLink[] = extractMarkdownLinks(body).map((link) => ({
      target: link.href,
      origin: link.kind === 'wikilink' ? 'wikilink' : link.kind === 'node-ref' ? 'node-ref' : 'markdown',
    }))
    // 画像の記法でほかのノードを指したもの（`![説明](/パス)`、旧 decisions §39、§46 からはリンクとして描く）も参照として数える。
    // 被リンク・つながりの図・書き出しの範囲外の数え・移動のリンク書き換えから漏れないように
    for (const embed of extractEmbeds(body)) links.push({ target: embed.path, origin: 'markdown' })
    return links
  },

  fences(body) {
    const blocks: FenceBlock[] = codeBlocks(body).map((block) => ({ lang: block.lang, content: block.code, line: block.line - 1 }))
    for (const math of inlineMath(body)) blocks.push({ lang: 'math', content: math.tex, line: math.line - 1, inline: true })
    return blocks
  },

  plainText(body) {
    return toPlainText(body)
  },

  collapseBlocks(body, request = {}) {
    return collapseBlocks(body, {
      ...(request.maxLines !== undefined ? { maxLines: request.maxLines } : {}),
      ...(request.langs !== undefined ? { langs: request.langs } : {}),
      // 要約は core の PluginHost に聞く。渡されなければ要約なし（markdown-core のプロセス全体の登録は見ない）
      summarize: request.summarize ?? (() => undefined),
    })
  },
}

/** 既定の解析器。 */
export const defaultMarkdownAnalyzer: MarkdownAnalyzer = markdownCoreAnalyzer

/** コードブロックの一覧（M1 の API 名を残す。server / CLI が使っていても壊さないため）。 */
export function scanFences(body: string): FenceBlock[] {
  return markdownCoreAnalyzer.fences(body).filter((block) => !block.inline)
}

export { slugify }
