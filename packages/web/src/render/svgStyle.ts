/**
 * =============================================================================
 * mermaid の SVG に入っている CSS を、図の中だけに閉じ込める（純粋な部分）
 * =============================================================================
 * 本文の中に v-html で差し込んだ SVG の <style> は、SVG の中ではなく**文書全体**に効く。
 * mermaid は規則の頭に `#mermaid-N` を付けて「その図の中だけ」に見せているが、図のソースは
 * エージェントも書けるので、themeCSS・classDef・style 文などから、`#mermaid-N` の下に
 * position: fixed や z-index を持ち込んだり、`#mermaid-N ~ *` で図の外の兄弟を塗ったり、
 * 外の URL を読ませたりできてしまう。提案の承認画面に図が出る以上、図が画面全体を覆って
 * 「承認」の周りを偽装できるのは見過ごせない（backlog の mermaid-svg-style-scope）。
 *
 * ここでは CSSOM で解析した後の規則（CssRuleData）だけを受け取り、残す規則を選んで CSS の文字列に戻す。
 * 解析そのものは useSanitize.ts がブラウザの CSSStyleSheet で行う。正規表現で CSS を読まないのは、
 * コメント・エスケープ・入れ子の書き方が多く、ブラウザと違う読み方をした所が抜け道になるため。
 * 解析をここに置かないのは、テスト（vitest の node 環境）に CSSStyleSheet が無いため。
 *
 * 残すもの:
 *   - すべてのセレクタが図自身の `#id` で始まり、図の外へ出る結合子（+ ~）を持たないスタイル規則
 *   - mermaid が自分で出す @keyframes（名前で限る。名前は文書全体で共有されるので、
 *     任意の名前を許すと画面側のアニメーションを差し替えられる）
 * 落とすもの:
 *   - それ以外の at-rule（@import・@font-face・@media など）。mermaid 11 / 12 の出力には無い
 *
 * mermaid 13 は配色を <style> ではなく要素の属性に書く（useMermaid の output.cssVariables: false）ので、
 * ふつうの図には残す規則が無い。柵は、図の種類や版で <style> が戻ってきたときのために残す。
 *   - 宣言のうち、配置を変えるもの（position・inset・top/left/right/bottom・z-index）と、
 *     図の中の要素（url(#…)）以外を指す url() など外の資源を読むもの
 */

/** 宣言 1 つ。CSSOM の getPropertyValue / getPropertyPriority の結果をそのまま入れる。 */
export interface CssDeclaration {
  property: string
  value: string
  important: boolean
}

export type CssRuleData =
  | { kind: 'style'; selector: string; declarations: CssDeclaration[] }
  | { kind: 'keyframes'; name: string; frames: Array<{ key: string; declarations: CssDeclaration[] }> }
  /** スタイル規則と @keyframes 以外の at-rule。中身は見ずに落とす。 */
  | { kind: 'other' }

/** mermaid が出す @keyframes の名前（11.x / 12.x の flowchart のエッジのアニメーション）。 */
export const MERMAID_KEYFRAMES = new Set(['dash', 'edge-animation-frame'])

/** svg の id として受け付ける形。これ以外の id の図は、規則を 1 つも残さない（スコープの基準が立たない）。 */
const SAFE_ID = /^[A-Za-z][A-Za-z0-9_-]*$/

/**
 * 配置を変える宣言。SVG の中の図形には効かないが、svg 要素そのものと、将来 mermaid が
 * HTML（foreignObject）を出したときには効き、図の箱の外へ出て画面を覆える。
 */
const BLOCKED_PROPERTY = /^(position|top|right|bottom|left|inset(-.*)?|z-index|behavior|-moz-binding)$/i

/** 図の中の要素を指す url(#…)。mermaid がグラデーションやマーカーに使う。 */
const FRAGMENT_URL = /url\(\s*(["']?)#[A-Za-z0-9_-]+\1\s*\)/gi

/** 外の資源を読む・画像を作る関数。url( 以外にも、画像を返す関数はどれも外を読める。 */
const EXTERNAL_FUNCTION = /(url|image-set|-webkit-image-set|image|element|cross-fade|-webkit-cross-fade|src)\s*\(/i

/**
 * 宣言の名前として受け付ける形。名前は値と違い直列化のときに引用されずにそのまま並ぶので、
 * CSSOM がエスケープを解いた後の名前（`--a\{b` は `--a{b` になる）を許すと規則の区切りに化ける。
 * カスタムプロパティ（--*）も落とす: 名前も値も自由で、var() から外を読む値を組み立てられる。
 * mermaid が出すのは `#id :root` の --mermaid-font-family だけで、図の中では使われていない。
 */
const SAFE_PROPERTY = /^-?[a-z][a-z0-9-]*$/

/**
 * 値に含まれていたら、中身を読まずに落とす印（fail closed）。
 * エスケープ（\）・コメント（/*）は、上の関数名の照合を文字のうえですり抜ける書き方になりうる。
 * var() / env() / attr() は、値の中身がここで見えない所（別の宣言・ブラウザ・属性）から来る。
 * mermaid 11 / 12 の出力はどれも使わない（11.17・12.3 の flowchart・sequence で確かめた）。
 * 13 は既定で var() を使うので、useMermaid で値をじかに書かせている。
 */
const OPAQUE_VALUE = /\\|\/\*|\b(var|env|attr)\s*\(/i

export function isSafeDeclaration(declaration: CssDeclaration): boolean {
  const property = declaration.property
  if (!SAFE_PROPERTY.test(property)) return false
  if (BLOCKED_PROPERTY.test(property)) return false
  const value = declaration.value
  if (OPAQUE_VALUE.test(value)) return false
  // CSSOM を通った値に < が残ることは無いはずだが、<style> の外へ出る文字は念のため弾く
  if (/[<>]/.test(value)) return false
  // 中括弧が残るのは入れ子の規則を値に紛れ込ませたとき。直列化し直すと規則の区切りに化ける
  if (/[{}]/.test(value)) return false
  return !EXTERNAL_FUNCTION.test(value.replace(FRAGMENT_URL, ''))
}

/**
 * セレクタ（カンマで区切った 1 つ）が、図自身の `#id` の中に閉じているか。
 * `#id` の直後は、セレクタの終わり・空白・子孫や子の結合子・同じ要素への条件（. : [ #）だけを許す。
 * `#id-viewer` のような別の図の id を、前方一致で取り違えないようにするため。
 * 括弧・角括弧・引用符の外に + や ~ があれば、図の外の兄弟へ出られるので落とす。
 */
export function isScopedSelector(selector: string, id: string): boolean {
  if (!SAFE_ID.test(id)) return false
  const s = selector.trim()
  const head = `#${id}`
  if (!s.startsWith(head)) return false
  const next = s.charAt(head.length)
  if (next !== '' && !/[\s>.:[#]/.test(next)) return false
  let depth = 0
  let quote = ''
  for (let i = head.length; i < s.length; i++) {
    const ch = s[i]!
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '\\') i++
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (depth === 0 && (ch === '+' || ch === '~' || ch === ',' || ch === '|')) return false
  }
  return depth === 0 && quote === ''
}

/** セレクタの並び（`a, b`）を、括弧と引用符の外のカンマで分ける。 */
export function splitSelectorList(selectorText: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i]!
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '\\') i++
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (ch === ',' && depth === 0) {
      out.push(selectorText.slice(start, i))
      start = i + 1
    }
  }
  out.push(selectorText.slice(start))
  return out.map((s) => s.trim()).filter((s) => s !== '')
}

function declarationsText(declarations: CssDeclaration[]): string {
  return declarations
    .filter(isSafeDeclaration)
    .map((d) => `${d.property}:${d.value.trim()}${d.important ? ' !important' : ''};`)
    .join('')
}

/** 残してよい規則だけを選ぶ。宣言も柵を通した後のものにする（空になった規則は落とす）。 */
export function selectSvgCssRules(rules: CssRuleData[], id: string): CssRuleData[] {
  if (!SAFE_ID.test(id)) return []
  const out: CssRuleData[] = []
  for (const rule of rules) {
    if (rule.kind === 'style') {
      const selectors = splitSelectorList(rule.selector)
      // 1 つでも外を指すセレクタがあれば規則ごと落とす（外を指す分だけ外して残すと、
      // 図の中の見た目のためにあった規則か、外を塗るための規則かを取り違える）
      if (selectors.length === 0 || !selectors.every((s) => isScopedSelector(s, id))) continue
      const declarations = rule.declarations.filter(isSafeDeclaration)
      if (declarations.length > 0) out.push({ kind: 'style', selector: selectors.join(','), declarations })
    } else if (rule.kind === 'keyframes') {
      if (!MERMAID_KEYFRAMES.has(rule.name)) continue
      const frames = rule.frames
        .filter((f) => /^[\d.%\s,a-z]+$/i.test(f.key))
        .map((f) => ({ key: f.key, declarations: f.declarations.filter(isSafeDeclaration) }))
      out.push({ kind: 'keyframes', name: rule.name, frames })
    }
  }
  return out
}

/** 選んだ規則を CSS の文字列に戻す。 */
export function serializeSvgCss(rules: CssRuleData[]): string {
  return rules
    .map((rule) => {
      if (rule.kind === 'style') return `${rule.selector}{${declarationsText(rule.declarations)}}`
      if (rule.kind === 'keyframes') return `@keyframes ${rule.name}{${rule.frames.map((f) => `${f.key}{${declarationsText(f.declarations)}}`).join('')}}`
      return ''
    })
    .join('')
}

/** 残してよい規則だけを CSS の文字列に戻す。 */
export function filterSvgCss(rules: CssRuleData[], id: string): string {
  return serializeSvgCss(selectSvgCssRules(rules, id))
}

/**
 * 書き戻した CSS をもう一度解析した結果が、選んだ規則と同じ形か（規則の数・種類・セレクタ・宣言の数）。
 * 名前や値の検査をすり抜けた文字が直列化で規則の区切りに化けていれば、形が変わる。
 * そのときは表ごと捨てる（どこまでが正しい規則か、こちらでは決められないため）。
 */
export function sameCssShape(expected: CssRuleData[], reparsed: CssRuleData[]): boolean {
  if (expected.length !== reparsed.length) return false
  return expected.every((rule, i) => {
    const other = reparsed[i]!
    if (rule.kind === 'style') {
      if (other.kind !== 'style') return false
      const a = splitSelectorList(rule.selector)
      const b = splitSelectorList(other.selector)
      return a.length === b.length && a.every((s, j) => s === b[j]) && rule.declarations.length === other.declarations.length
    }
    if (rule.kind === 'keyframes') {
      return other.kind === 'keyframes' && other.name === rule.name && other.frames.length === rule.frames.length
    }
    return false
  })
}

/** インラインの style 属性（宣言の並び）から、危ない宣言を外した文字列を返す。空なら属性ごと外す。 */
export function filterInlineStyle(declarations: CssDeclaration[]): string {
  return declarations
    .filter(isSafeDeclaration)
    .map((d) => `${d.property}: ${d.value.trim()}${d.important ? ' !important' : ''};`)
    .join(' ')
}
