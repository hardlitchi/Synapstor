/**
 * =============================================================================
 * Block[] → HTML（閲覧用の描画）
 * =============================================================================
 * エージェントが書いた本文を人が見る（decisions §2 のリスク 1）。vellum は生の HTML を効かせてから
 * 拒否リスト方式で掃除していたが、ここでは「組み立てた時点で安全」を原則にする:
 *   ・文字はすべてエスケープしてから出す。タグはこのファイルが決めた固定の文字列だけ
 *   ・属性値もエスケープし、URL はスキームを許可リストで確かめる（javascript: などは捨てる）
 *   ・生の HTML は既定でエスケープして見せる。効かせたいときは使う側が MarkdownHost.renderRawHtml
 *     を渡し、そこで DOMPurify などの許可リストを通す責任を持つ
 *   ・KaTeX と mermaid（と wireframe）は組まない。`<span class="math">` `<pre class="mermaid">` の置き場だけを出し、
 *     Web 側が描く（サーバーで動かす必要がなく、mermaid は securityLevel: 'strict' で描く前提）
 */
import { headingAnchors, walkBlocks } from './analyze.js'
import { normalizeLabel, codeSpanText, decodeEntity, parseInline, partsToText } from './inline.js'
import { escapeHtml } from './path.js'
import { cardBlocks, LINK_CARD_CLASS } from './link-card.js'
import { ALERT_TYPES } from './spec/alerts.js'
import { STYLE_CLASS_PREFIX, STYLE_NAME_PATTERN, STYLED_CLASS } from './spec/style.js'
import type { Block, InlineContext, InlinePart } from './types.js'
import {
  isBadgePart,
  isBreakPart,
  isEmphasisPart,
  isEntityPart,
  isEscapePart,
  isFootnoteRefPart,
  isHtmlPart,
  isImagePart,
  isLinkPart,
  isMathPart,
} from './types.js'

/** 描画時に、使う側（Web・サーバー）へ問い合わせる口。どれも省略でき、省略時は手を加えない。 */
export interface MarkdownHost {
  /** 画像の src（本文に書かれたパス）を実際の URL にする。 */
  resolveMediaUrl?(path: string): string
  /** リンクの宛先を実際の URL にする（wikilink のパスやノード参照を画面の URL へ）。 */
  resolveLink?(href: string, info: { kind: 'md' | 'wikilink' | 'node-ref' }): string
  /**
   * 生の HTML を効かせるときの変換。渡さなければエスケープして見せる。
   * 戻り値はそのまま出力に入るので、許可リスト方式のサニタイズを必ず通すこと。
   */
  renderRawHtml?(html: string, info: { inline: boolean }): string
  /** 見出し・脚注の id の接頭辞（DOM の名前と衝突させないため。GitHub は 'user-content-'）。 */
  idPrefix?: string
  /**
   * GitHub Alert の見出しの文字（type は 'note' 'tip' 'important' 'warning' 'caution'）。
   * 渡さなければ英語（GitHub と同じ 'Note' など）。画面の言語は使う側が決めるため。
   */
  alertTitle?(type: string): string | undefined
}

const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel', 'synapstor'])

/**
 * URL を確かめる。許可していないスキームなら null。
 * ブラウザは URL の中のタブ・改行を無視するので（`java\nscript:`）、それらを除いてからスキームを見る。
 */
export function safeUrl(url: string, kind: 'link' | 'image' = 'link'): string | null {
  const compact = url.replace(/[\u0000- \u007f]/g, '')
  const scheme = compact.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/)
  if (scheme) {
    const s = scheme[1]!.toLowerCase()
    const imageData = kind === 'image' && /^data:image\/(?:png|gif|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(compact)
    if (!imageData && !SAFE_SCHEMES.has(s)) return null
    if (kind === 'image' && (s === 'mailto' || s === 'tel' || s === 'synapstor')) return null
  }
  // 空白・制御文字は落とさずに符号化する（落とすとパスが変わる）
  return url.trim().replace(/[\u0000- \u007f]/g, (c) => encodeURIComponent(c))
}

/** class 名に使ってよい文字だけを残す。 */
const classToken = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_-]/g, '')

const ALERT_TITLE = new Map(ALERT_TYPES.map((a) => [a.id, a.label]))

/**
 * blocks[k] に当たる型の名前（decisions §43）。真上の段が印で、空行を挟まず、表か段落のときだけ。
 * 名前はここでも形を確かめ直す（段を手で組んだ呼び手が規則外の名前を入れても class に混ぜない）。
 * HTML を変えるのはこの class だけ（§41 の「markdown-core の表の HTML を変えない」の例外。renderHtml を使うのは Web だけ）。
 */
function styleOf(blocks: Block[], k: number): string | null {
  const b = blocks[k]!
  const prev = blocks[k - 1]
  if (!prev || prev.type !== 'style' || b.blank !== 0 || (b.type !== 'tbl' && b.type !== 'p')) return null
  const name = prev.styleName ?? ''
  return STYLE_NAME_PATTERN.test(name) ? name : null
}

const styleAttr = (style: string | null): string => (style === null ? '' : ` class="${STYLE_CLASS_PREFIX}${style} ${STYLED_CLASS}"`)

class Renderer {
  private anchors: Map<Block, string>
  private fnDefs = new Map<string, Block>()
  private fnOrder: string[] = []
  private ctx: InlineContext = { refs: new Map(), footnotes: new Set() }
  private prefix: string

  constructor(
    blocks: Block[],
    private host: MarkdownHost,
  ) {
    this.anchors = headingAnchors(blocks)
    this.prefix = host.idPrefix ?? ''
    walkBlocks(blocks, (b) => {
      if (b.type === 'fn' && b.label) {
        const key = normalizeLabel(b.label)
        if (!this.fnDefs.has(key)) this.fnDefs.set(key, b)
        this.ctx.footnotes.add(key)
      }
      if (b.type === 'def' && b.label && b.href !== undefined) {
        const key = normalizeLabel(b.label)
        if (!this.ctx.refs.has(key)) this.ctx.refs.set(key, b.title === undefined ? { href: b.href } : { href: b.href, title: b.title })
      }
    })
  }

  /** リンクカードにする段落（§48）。最上位の段だけなので、document の入口で一度だけ決める。 */
  private cards = new Map<Block, string>()

  document(blocks: Block[]): string {
    this.cards = cardBlocks(blocks)
    const body = this.blocks(blocks)
    return body + this.footnotes()
  }

  blocks(blocks: Block[]): string {
    const out: string[] = []
    for (let k = 0; k < blocks.length; k++) {
      const b = blocks[k]!
      if (b.type === 'l' || b.type === 'n') {
        let end = k
        while (end + 1 < blocks.length && sameList(b, blocks[end + 1]!)) end++
        out.push(this.list(blocks.slice(k, end + 1)))
        k = end
        continue
      }
      out.push(this.block(b, styleOf(blocks, k)))
    }
    return out.filter((s) => s !== '').join('\n')
  }

  private block(b: Block, style: string | null = null): string {
    switch (b.type) {
      case 'p':
        // カードの段落は class だけを足し、中身はふつうのリンクのまま（Web がカードに組み替える。組めなくてもリンクとして読める）
        if (style === null && this.cards.has(b)) return `<p class="${LINK_CARD_CLASS}">${this.inline(b.parts)}</p>`
        return `<p${styleAttr(style)}>${this.inline(b.parts)}</p>`
      case 'h': {
        const level = Math.min(6, Math.max(1, b.level ?? 2))
        const id = escapeHtml(this.prefix + (this.anchors.get(b) ?? ''))
        return `<h${level} id="${id}">${this.inline(b.parts)}</h${level}>`
      }
      case 'hr':
        return '<hr>'
      case 'q': {
        const inner = this.blocks(b.children ?? [])
        if (b.alertType) {
          const t = classToken(b.alertType)
          return `<div class="markdown-alert markdown-alert-${t}"><p class="markdown-alert-title">${escapeHtml(this.host.alertTitle?.(b.alertType) ?? ALERT_TITLE.get(b.alertType) ?? b.alertType)}</p>${inner}</div>`
        }
        return `<blockquote>${inner}</blockquote>`
      }
      case 'tbl':
        return this.table(b, style)
      case 'code': {
        const code = escapeHtml(b.code ?? '')
        if (b.lang === 'mermaid') return `<pre class="mermaid">${code}</pre>`
        // ワイヤーフレームも差し込み口だけ。Web が parseWireframe の木から部品を組む（decisions §25）
        if (b.lang === 'wireframe') return `<pre class="wireframe">${code}</pre>`
        // グラフと表も差し込み口だけ。Web が CSV を読んで SVG と表を組む（decisions §60）
        if (b.lang === 'chart') return `<pre class="chart">${code}</pre>`
        const lang = classToken(b.lang ?? '')
        return lang ? `<pre><code class="language-${lang}">${code}</code></pre>` : `<pre><code>${code}</code></pre>`
      }
      case 'math':
        return `<div class="math math-display">${escapeHtml(b.code ?? '')}</div>`
      case 'inc': {
        const section = b.section ? ` data-section="${escapeHtml(b.section)}"` : ''
        return `<div class="md-include" data-target="${escapeHtml(b.target ?? '')}"${section}></div>`
      }
      case 'html': {
        const html = b.html ?? ''
        if (this.host.renderRawHtml) return this.host.renderRawHtml(html, { inline: false })
        // コメントだけのかたまりは読みものではないので出さない
        if (isOnlyHtmlComments(html)) return ''
        return `<pre class="md-raw-html"><code>${escapeHtml(html)}</code></pre>`
      }
      case 'style':
        // 印そのものは読みものではない。真下の段の class として出る（styleOf）
        return ''
      case 'def':
      case 'fn':
        // 参照リンクの定義は表示しない。脚注は文書の最後にまとめて出す
        return ''
      case 'l':
      case 'n':
        return this.list([b])
    }
  }

  private list(items: Block[]): string {
    const first = items[0]!
    const loose = items.some((it, k) => (k > 0 && (it.blank ?? 0) > 0) || (it.children ?? []).some((c) => (c.blank ?? 0) > 0))
    const lis = items.map((it) => {
      let head = ''
      if (it.isTodo) head = `<input type="checkbox" disabled${it.checked ? ' checked' : ''}> `
      const text = it.parts ? (loose ? `<p>${head}${this.inline(it.parts)}</p>` : head + this.inline(it.parts)) : head
      const children = it.children ? this.blocks(it.children) : ''
      const cls = it.isTodo ? ' class="task-list-item"' : ''
      return `<li${cls}>${text}${children ? (text ? '\n' : '') + children : ''}</li>`
    })
    if (first.type === 'n') {
      const start = parseInt(first.marker ?? '1', 10)
      const startAttr = Number.isFinite(start) && start !== 1 ? ` start="${start}"` : ''
      return `<ol${startAttr}>\n${lis.join('\n')}\n</ol>`
    }
    return `<ul>\n${lis.join('\n')}\n</ul>`
  }

  private table(b: Block, style: string | null = null): string {
    const rows = b.rows ?? []
    const cols = rows[0]?.length ?? 0
    const align = b.align ?? []
    const cell = (tag: 'th' | 'td', text: string, c: number): string => {
      const a = align[c]
      const style = a ? ` style="text-align:${a}"` : ''
      return `<${tag}${style}>${this.inline(parseInline(text, this.ctx))}</${tag}>`
    }
    const row = (r: string[], tag: 'th' | 'td'): string =>
      `<tr>${Array.from({ length: cols }, (_, c) => cell(tag, r[c] ?? '', c)).join('')}</tr>`
    const head = `<thead>${row(rows[0] ?? [], 'th')}</thead>`
    const body = rows.length > 1 ? `<tbody>${rows.slice(1).map((r) => row(r, 'td')).join('')}</tbody>` : ''
    return `<table${styleAttr(style)}>${head}${body}</table>`
  }

  private href(raw: string, kind: 'md' | 'wikilink' | 'node-ref'): string | null {
    if (raw.startsWith('#') && kind === 'md') return safeUrl(`#${this.prefix}${raw.slice(1)}`)
    const resolved = this.host.resolveLink ? this.host.resolveLink(raw, { kind }) : raw
    return safeUrl(resolved)
  }

  inline(parts: InlinePart[] | undefined): string {
    const list = parts ?? []
    return list
      .map((p, k): string => {
        if (isBreakPart(p)) {
          if (p.br === 'hard') return '<br>\n'
          // 和文どうしの改行は詰める。HTML の改行は空白 1 つとして描かれ、「受け取ります。 エージェント」と
          // 隙間が出るため（CSS Text 3 の segment break の規則。Chrome は実装していない）
          return isCjk(lastChar(list[k - 1])) && isCjk(firstChar(list[k + 1])) ? '' : '\n'
        }
        if (isEscapePart(p)) return escapeHtml(p.escaped)
        if (isEntityPart(p)) return escapeHtml(decodeEntity(p.entity))
        if (isMathPart(p)) return `<span class="math math-inline">${escapeHtml(p.math)}</span>`
        if (isEmphasisPart(p)) {
          const tag = p.mark === 'em' ? 'em' : p.mark === 'strong' ? 'strong' : 'del'
          return `<${tag}>${this.inline(p.children)}</${tag}>`
        }
        if (isHtmlPart(p)) {
          if (this.host.renderRawHtml) return this.host.renderRawHtml(p.html, { inline: true })
          // 改行だけは表の中でよく使われ、属性を持たないので効かせても安全
          if (/^<br\s*\/?>$/i.test(p.html)) return '<br>'
          if (p.html.startsWith('<!--')) return ''
          return escapeHtml(p.html)
        }
        if (isFootnoteRefPart(p)) {
          const key = normalizeLabel(p.footnote)
          if (!this.fnDefs.has(key)) return escapeHtml(`[^${p.footnote}]`)
          let n = this.fnOrder.indexOf(key) + 1
          if (n === 0) n = this.fnOrder.push(key)
          const id = escapeHtml(this.prefix + key)
          return `<sup><a href="#fn-${id}" id="fnref-${id}" class="footnote-ref">${n}</a></sup>`
        }
        if (isBadgePart(p)) {
          const b = p.badge
          const cls = ['inline-badge', `badge-color-${classToken(b.color || 'accent')}`, `badge-style-${classToken(b.style || 'solid')}`, `badge-size-${classToken(b.size || 'md')}`]
          const icon = b.icon ? `<span class="inline-badge-icon">${escapeHtml(b.icon)}</span>` : ''
          const inner = `<span class="${cls.join(' ')}">${icon}<span class="inline-badge-text">${escapeHtml(b.text)}</span></span>`
          const href = b.link ? this.href(b.link, 'md') : null
          return href ? `<a href="${escapeHtml(href)}">${inner}</a>` : inner
        }
        if (isImagePart(p)) {
          const alt = partsToText(parseInline(p.image.alt, this.ctx))
          const resolved = this.host.resolveMediaUrl ? this.host.resolveMediaUrl(p.image.src) : p.image.src
          const src = safeUrl(resolved, 'image')
          if (src === null) return escapeHtml(alt)
          const title = p.image.title !== undefined ? ` title="${escapeHtml(p.image.title)}"` : ''
          return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${title}>`
        }
        if (isLinkPart(p)) {
          const label = p.children ? this.inline(p.children) : escapeHtml(p.label)
          const raw = p.isWiki ? (p.wikiTarget ?? p.to) : p.to + (p.anchor ?? '')
          const kind = /^synapstor:\/\/node\//.test(raw) ? 'node-ref' : p.isWiki ? 'wikilink' : 'md'
          let target = raw
          if (p.kind === 'bare' && /^www\./i.test(raw)) target = `http://${raw}`
          if (p.kind === 'autolink' && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && raw.includes('@')) target = `mailto:${raw}`
          const href = this.href(target, kind)
          if (href === null) return `<span class="md-unsafe-link">${label}</span>`
          const title = p.title !== undefined ? ` title="${escapeHtml(p.title)}"` : ''
          const cls = p.isWiki ? ' class="wikilink"' : kind === 'node-ref' ? ' class="node-ref"' : ''
          return `<a href="${escapeHtml(href)}"${title}${cls}>${label}</a>`
        }
        if (p.code) return `<code>${escapeHtml(codeSpanText(p.text))}</code>`
        return escapeHtml(p.text)
      })
      .join('')
  }

  private footnotes(): string {
    if (this.fnOrder.length === 0) return ''
    const items: string[] = []
    // 脚注の中で別の脚注を参照すると fnOrder が伸びるので、長さを毎回見直す
    for (let k = 0; k < this.fnOrder.length; k++) {
      const key = this.fnOrder[k]!
      const def = this.fnDefs.get(key)!
      const id = escapeHtml(this.prefix + key)
      const text = def.parts ? `<p>${this.inline(def.parts)} <a href="#fnref-${id}" class="footnote-backref">↩</a></p>` : ''
      const children = def.children ? this.blocks(def.children) : ''
      items.push(`<li id="fn-${id}">${text}${children}</li>`)
    }
    return `\n<section class="footnotes"><ol>\n${items.join('\n')}\n</ol></section>`
  }
}

/** 漢字・かな・全角の約物と英数（改行を詰めてよい文字）。 */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u
const isCjk = (c: string): boolean => c !== '' && CJK.test(c)

/** 部品の最初・最後の文字（強調は中まで見る。コード・数式・リンクなどは '' として詰めない側に倒す）。 */
function firstChar(p: InlinePart | undefined): string {
  if (!p) return ''
  if (isEmphasisPart(p)) return firstChar(p.children[0])
  if ('text' in p && typeof p.text === 'string' && !('code' in p && p.code)) return Array.from(p.text)[0] ?? ''
  return ''
}
function lastChar(p: InlinePart | undefined): string {
  if (!p) return ''
  if (isEmphasisPart(p)) return lastChar(p.children[p.children.length - 1])
  if ('text' in p && typeof p.text === 'string' && !('code' in p && p.code)) return Array.from(p.text).pop() ?? ''
  return ''
}

/** 同じリストの続きか（CommonMark: 箇条書きの記号か番号の区切りが変わると別のリスト）。 */
function sameList(a: Block, b: Block): boolean {
  if (a.type !== b.type) return false
  const ma = a.marker ?? (a.type === 'n' ? '1.' : '-')
  const mb = b.marker ?? (b.type === 'n' ? '1.' : '-')
  return a.type === 'n' ? ma.slice(-1) === mb.slice(-1) : ma === mb
}

/** コメント（`<!-- ... -->`）と空白だけのかたまりかを線形走査で判定する（正規表現の指数バックトラックを避ける）。 */
function isOnlyHtmlComments(html: string): boolean {
  let i = 0
  let count = 0
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i]!)) i++
    if (i >= html.length) break
    if (!html.startsWith('<!--', i)) return false
    const close = html.indexOf('-->', i + 4)
    if (close === -1) return false
    count++
    i = close + 3
  }
  return count > 0
}

/** 段を HTML にする。出力はエスケープ済みで、そのまま innerHTML に入れられる。 */
export function renderHtml(blocks: Block[], host: MarkdownHost = {}): string {
  return new Renderer(blocks, host).document(blocks)
}
