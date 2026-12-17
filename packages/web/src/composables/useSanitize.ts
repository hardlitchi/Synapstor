import DOMPurify, { type Config } from 'dompurify'

import { STYLE_CLASS_PATTERN, STYLED_CLASS } from '@/render/blockStyles'
import { exportMediaSrcAllowed, exportSrcAllowed } from '@/render/shareHtml'
import { filterInlineStyle, sameCssShape, selectSvgCssRules, serializeSvgCss, type CssDeclaration, type CssRuleData } from '@/render/svgStyle'

/**
 * =============================================================================
 * 画面へ流し込む HTML を許可リストで削る
 * =============================================================================
 * Synapstor の本文はエージェントも書き、人がそれを Web で読む。書き手を
 * 信頼できる前提の vellum は「危ないものを落とす」拒否リスト方式だったが、
 * ここでは「通してよいものだけを並べる」許可リスト方式に替えた（decisions §2）。
 * 拒否リストは新しいタグや属性が増えるたびに穴になるが、許可リストは
 * 知らないものを全部落とすので、見た目が欠けることはあっても実行はされない。
 *
 * `v-html` に渡す文字列は、必ずこのファイルのどれかを通すこと。
 */

/**
 * Markdown を HTML にしたものに現れてよいタグ。GFM の範囲と、図・数式の差し込み口。
 * section は脚注のまとめ（markdown-core が `<section class="footnotes">` で出す）に要る。
 */
const MARKDOWN_TAGS = [
  'a', 'abbr', 'b', 'blockquote', 'br', 'code', 'del', 'details', 'div', 'em', 'figcaption', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input', 'kbd', 'li', 'mark', 'ol', 'p', 'pre',
  's', 'section', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]

/**
 * 属性も同じく許可リスト。style は落とす（本文から画面全体を覆う要素を作れてしまうため）。
 * id は見出しの anchor に要る。`id="location"` のような DOM clobbering は
 * DOMPurify の既定（SANITIZE_DOM）が document の名前と衝突する値を落とす。
 */
const MARKDOWN_ATTRS = ['href', 'title', 'alt', 'src', 'class', 'id', 'align', 'start', 'type', 'checked', 'disabled', 'colspan', 'rowspan', 'open']

/** リンク先として通すスキーム。javascript: や data:text/html を落とす。 */
const SAFE_URI = /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i

const MARKDOWN_CONFIG: Config = {
  ALLOWED_TAGS: MARKDOWN_TAGS,
  ALLOWED_ATTR: MARKDOWN_ATTRS,
  ALLOWED_URI_REGEXP: SAFE_URI,
  ALLOW_DATA_ATTR: false,
}

/** 表の列の揃え。markdown-core は GitHub と同じく th / td の style で出す。これだけは残す。 */
const CELL_ALIGN_STYLE = /^text-align:(?:left|center|right)$/

let hooked = false
/** sanitizeExportHtml の間だけ真。フックは DOMPurify 全体に掛かるので、書き出しだけの規則はこれで分ける。 */
let exporting = false
/**
 * sanitizeMarkdownHtml の間だけ真。本文の id の付け替えはこの間だけ行う。
 * 「sanitizeSvg の間は付け替えない」と逆向きに書かないのは、mermaid 12 が同じ DOMPurify を使って
 * 自分の SVG を消毒し、その間にもこのフックが走るため（図の id まで付け替わり、図の CSS が全部落ちた）。
 */
let sanitizingMarkdown = false

/**
 * フックは DOMPurify 全体に掛かるので 1 度だけ付ける。
 * - 外へのリンクに rel を付け、開いた先から window.opener を触らせない
 * - input はタスクリストの checkbox だけを残し、必ず押せない状態にする
 */
function ensureHooks(): void {
  if (hooked) return
  hooked = true
  // style は許可リストに無いので既定で落ちる。表のセルの text-align だけを例外として残す
  // （他の要素や他の値には手を出さない。mermaid の SVG の style は sanitizeSvg のプロファイルに任せる）
  DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (data.attrName !== 'style' || (node.tagName !== 'TD' && node.tagName !== 'TH')) return
    if (CELL_ALIGN_STYLE.test(data.attrValue.replace(/\s+/g, ''))) data.forceKeepAttr = true
  })
  // 書き出す文書の src は data: だけ（§4。開いた人の手元で外や相対の URL を読みに行かないように）
  DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (exporting && data.attrName === 'src' && !exportSrcAllowed(data.attrValue)) data.keepAttr = false
  })
  // 本文の id が mermaid-… なら user-content- を前に付ける。図の CSS は `#mermaid-N` で図の中に閉じている
  // （render/svgStyle.ts）が、本文に同じ id の要素があると、その規則が本文の要素にも当たる。
  // 本文の id は書き手が決められるので、図の id の名前空間に入れさせない（GitHub の user-content- と同じ考え）。
  // 同じ文書の中の #mermaid-… へのリンクも、付け替えた先を指すようにそろえる
  DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (!sanitizingMarkdown) return
    if (data.attrName === 'id' && /^mermaid-/i.test(data.attrValue)) data.attrValue = `user-content-${data.attrValue}`
    if (data.attrName === 'href' && /^#mermaid-/i.test(data.attrValue)) data.attrValue = `#user-content-${data.attrValue.slice(1)}`
  })
  // 表の道具（render/tableControls.ts と書き出しの script が作る部品）の class を本文には使わせない。
  // 本文が同じ class の要素を書くと、押せない偽の「並べ替え」ボタンや件数を道具の顔で置けてしまうため（decisions §41）
  DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
    if (!sanitizingMarkdown || data.attrName !== 'class') return
    data.attrValue = data.attrValue
      .split(/\s+/)
      .filter((c) => c && !/^table-(tools|sort)/i.test(c))
      // 表と段落の型（decisions §43）の class は決めた形だけ。md-style で始まる他の綴りは落とす
      // （当てる関数も形を確かめ直すが、DOM に変な名前を残さない。値は本文から来ないので、通しても効くのは型だけ）
      .filter((c) => !/^md-style/i.test(c) || c === STYLED_CLASS || STYLE_CLASS_PATTERN.test(c))
      .join(' ')
  })
  // 書き出す文書の動画・音声（decisions §39）は決めた形だけを残す。src はタグに合う種類の data: だけ、
  // 属性は操作の枠を出すものだけ（autoplay・loop・poster などは落とす。poster は src のフックの外なので特に）。
  // 形に合わなければ要素ごと捨てる（data:text/html を動画の顔で残さない）
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!exporting || (node.tagName !== 'VIDEO' && node.tagName !== 'AUDIO')) return
    const tag = node.tagName === 'VIDEO' ? 'video' : 'audio'
    if (!exportMediaSrcAllowed(tag, node.getAttribute('src') ?? '') || node.children.length > 0) {
      node.remove()
      return
    }
    for (const attr of Array.from(node.attributes)) {
      if (!EXPORT_MEDIA_ATTRS.has(attr.name)) node.removeAttribute(attr.name)
    }
    node.setAttribute('controls', '')
    node.setAttribute('preload', 'metadata')
  })
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
      const href = node.getAttribute('href') ?? ''
      if (/^https?:/i.test(href)) {
        node.setAttribute('rel', 'noopener noreferrer nofollow')
        node.setAttribute('target', '_blank')
      }
    }
    if (node.tagName === 'INPUT') {
      if (node.getAttribute('type') !== 'checkbox') {
        node.remove()
        return
      }
      node.setAttribute('disabled', '')
    }
  })
}

/** Markdown を変換した HTML を削る。本文の表示はすべてここを通る。 */
export function sanitizeMarkdownHtml(html: string): string {
  ensureHooks()
  sanitizingMarkdown = true
  try {
    return DOMPurify.sanitize(html, MARKDOWN_CONFIG) as string
  } finally {
    sanitizingMarkdown = false
  }
}

/**
 * mermaid が出した SVG を削る。
 * mermaid は securityLevel 'strict' でラベルを自分で消毒しているが、
 * それに頼り切らず SVG の範囲だけを通す。ラベルは useMermaid で htmlLabels: false に
 * しているので、foreignObject（SVG の中の HTML）は通さなくてよい。
 *
 * style 要素は mermaid が図の配色に使うので残すが、v-html で差し込んだ SVG の <style> は図の中ではなく
 * 文書全体に効く。図のソースはエージェントも書けるので、DOMPurify の後で CSS を解析し直し、
 * 図自身の `#id` の中に閉じた規則と、配置を変えない宣言だけを残す（render/svgStyle.ts）。
 * インラインの style 属性（classDef・style 文・linkStyle が出す）も同じ宣言の柵を通す。
 * これで backlog の mermaid-svg-style-scope を閉じる（ほかの 2 枚の柵は useMermaid の secure と、
 * MermaidFigure の包み（contain: paint）。どれか 1 枚が破れても図の箱の外へは出ない）。
 *
 * 何度通しても結果は同じ（全画面用に id を付け替えた後にもう一度通す）。
 */
export function sanitizeSvg(svg: string): string {
  ensureHooks()
  const fragment = DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_DOM_FRAGMENT: true,
  })
  // dompurify 3.5.1 から型が DocumentFragment | null になった。null は消毒の結果
  // 何も残らなかったときで、空の図として扱えば足りる（壊れた SVG を出すより安全）。
  if (!fragment) return ''
  scopeSvgStyles(fragment)
  const box = document.createElement('div')
  box.appendChild(fragment)
  return box.innerHTML
}

/** CSSOM の宣言の並びを、純粋な関数に渡せる形に写す。省略形は CSSOM が個々の宣言に展開済み。 */
function declarationsOf(style: CSSStyleDeclaration): CssDeclaration[] {
  const out: CssDeclaration[] = []
  for (let i = 0; i < style.length; i++) {
    const property = style.item(i)
    out.push({ property, value: style.getPropertyValue(property), important: style.getPropertyPriority(property) === 'important' })
  }
  return out
}

function rulesOf(sheet: CSSStyleSheet): CssRuleData[] {
  const out: CssRuleData[] = []
  for (const rule of Array.from(sheet.cssRules)) {
    if (rule instanceof CSSStyleRule) {
      // 入れ子の規則（CSS nesting の `& ~ *` や `body:has(&)`）は、親のセレクタを見ても行き先が分からないので
      // 中身ごと捨てる。親の宣言だけを残す（mermaid 自身は入れ子を出さない）
      out.push({ kind: 'style', selector: rule.selectorText, declarations: declarationsOf(rule.style) })
    } else if (rule instanceof CSSKeyframesRule) {
      out.push({
        kind: 'keyframes',
        name: rule.name,
        frames: Array.from(rule.cssRules)
          .filter((frame): frame is CSSKeyframeRule => frame instanceof CSSKeyframeRule)
          .map((frame) => ({ key: frame.keyText, declarations: declarationsOf(frame.style) })),
      })
    } else {
      out.push({ kind: 'other' })
    }
  }
  return out
}

function scopeSvgStyles(fragment: DocumentFragment): void {
  const root = fragment.querySelector('svg')
  const id = root?.getAttribute('id') ?? ''
  for (const style of Array.from(fragment.querySelectorAll('style'))) {
    let css = ''
    try {
      const sheet = new CSSStyleSheet()
      // replaceSync は @import を黙って捨てる。読めない CSS は空の表になる
      sheet.replaceSync(style.textContent ?? '')
      const kept = selectSvgCssRules(rulesOf(sheet), id)
      css = serializeSvgCss(kept)
      // 書き戻したものを読み直し、形が変わっていたら（直列化で区切りが増えた・消えた）表ごと捨てる
      const check = new CSSStyleSheet()
      check.replaceSync(css)
      if (!sameCssShape(kept, rulesOf(check))) css = ''
    } catch {
      css = ''
    }
    if (css) style.textContent = css
    else style.remove()
  }
  for (const element of Array.from(fragment.querySelectorAll<SVGElement | HTMLElement>('[style]'))) {
    const text = filterInlineStyle(declarationsOf(element.style))
    if (text) element.setAttribute('style', text)
    else element.removeAttribute('style')
  }
}

/** KaTeX の出力を削る。trust:false で組んでいるが、流し込む前に同じ柵を通す。 */
export function sanitizeKatexHtml(html: string): string {
  ensureHooks()
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true, svg: true },
  }) as string
}

/**
 * 書き出す HTML（docs/design/sharing.md §4）の本文を最後にもう一度削る。
 * 中身は sanitizeMarkdownHtml を通った本文に、図（data: の img）・数式（MathML）・ワイヤーフレーム（部品が組んだ静的な DOM）を
 * 差し込んだもの。差し込んだ部品も含めて、文書に入るものは必ずここを通す（受け手の手元で開かれる文書なので）。
 * - data-* を残すのは、ワイヤーフレームの CSS（scoped）が data-v-… の属性で当たるため。
 * - 動くもの・外へ読みに行くもの・押せるものは落とす。CSP（img-src / media-src data:）と二重の柵。
 * - video / audio は中に入れた添付だけ（タグに合う種類の data: の src と操作の属性だけ。decisions §39）。
 * - src は data: のものだけを残す（差し替えの漏れで相対・外部の URL が残っても読みに行かない）。
 */
const EXPORT_FORBID_TAGS = [
  'style', 'script', 'form', 'button', 'select', 'textarea', 'option', 'iframe', 'object', 'embed', 'link', 'meta', 'base',
  'source', 'track', 'picture', 'template', 'svg', 'canvas', 'dialog',
]

/** 書き出す文書の video / audio に残す属性（それ以外はフックが落とす）。 */
const EXPORT_MEDIA_ATTRS = new Set(['src', 'controls', 'preload', 'playsinline', 'width', 'height', 'aria-label', 'title'])

export function sanitizeExportHtml(html: string): string {
  ensureHooks()
  exporting = true
  try {
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true, mathMl: true },
      FORBID_TAGS: EXPORT_FORBID_TAGS,
      FORBID_ATTR: ['tabindex', 'role', 'contenteditable', 'srcset', 'ping', 'action', 'formaction'],
      ALLOW_DATA_ATTR: true,
      ALLOWED_URI_REGEXP: SAFE_URI,
    }) as string
  } finally {
    exporting = false
  }
}

/** HTML に埋め込む前に特殊文字を実体参照へ（vellum composables/usePath.ts の escapeHtml）。 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
