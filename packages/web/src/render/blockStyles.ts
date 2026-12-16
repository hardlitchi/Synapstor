// 表と段落の型（decisions §43）を、描いた本文の要素に当てる。画面・書き出し・印刷・スライドが同じ関数を通る。
// 値を作るのは shared の blockStyleVars（検査と固定の対応表）だけで、ここは class から名前を取り直して要素に置くだけ。
import {
  BLOCK_STYLE_CSS_VARS,
  blockStyleVars,
  DESIGN_NAME_PATTERN,
  type BlockStyleCssVar,
  type BlockStyleKind,
} from '@synapstor/shared'

/** useSanitize が通す class の形と同じ。名前の部分は DESIGN_NAME_PATTERN でもう一度確かめる。 */
export const STYLE_CLASS_PATTERN = /^md-style-[a-z0-9-]{1,40}$/
export const STYLED_CLASS = 'md-styled'
const PREFIX = 'md-style-'

/** style 属性に入れてよい値の文字（render/design.ts の designStyleText と同じ柵）。 */
const SAFE_VALUE = /^[#a-zA-Z0-9.\-\s()]+$/

/** 要素の class から型の名前を取る。形の合わない class・2 つ以上の名前は無かったことにする（どれが効くかを推測させない）。 */
export function styleNameOf(el: Element): string | null {
  const names = Array.from(el.classList)
    .filter((c) => STYLE_CLASS_PATTERN.test(c))
    .map((c) => c.slice(PREFIX.length))
  if (names.length !== 1) return null
  const name = names[0]!
  return DESIGN_NAME_PATTERN.test(name) ? name : null
}

function kindOf(el: Element): BlockStyleKind | null {
  if (el.tagName === 'TABLE') return 'table'
  if (el.tagName === 'P') return 'paragraph'
  return null
}

function safeEntries(vars: Partial<Record<BlockStyleCssVar, string>>): Array<[BlockStyleCssVar, string]> {
  const allowed = new Set<string>(BLOCK_STYLE_CSS_VARS)
  return (Object.entries(vars) as Array<[BlockStyleCssVar, string]>).filter(
    ([key, value]) => allowed.has(key) && typeof value === 'string' && SAFE_VALUE.test(value) && !/url\s*\(/i.test(value),
  )
}

/** 書き出しの style 属性の中身（escape は setAttribute に任せる）。引けなければ空。 */
export function blockStyleText(design: unknown, kind: BlockStyleKind, name: string, options: { slide?: boolean } = {}): string {
  const vars = blockStyleVars(design, kind, name, options)
  if (vars === null) return ''
  return safeEntries(vars)
    .map(([key, value]) => `${key}: ${value}`)
    .join('; ')
}

export interface ApplyBlockStylesOptions {
  /** スライド（色だけ。セルの余白を外す）。 */
  slide?: boolean
  /**
   * property = style.setProperty で置く（画面）。attribute = style 属性を文字列で書く（書き出し。消毒の前に置き、
   * html プロファイルの style 属性として残る。CSP の style-src 'unsafe-inline' の範囲で効き、CSP は変えない）。
   */
  mode?: 'property' | 'attribute'
}

/**
 * root の中の `table.md-styled` と `p.md-styled` に型の変数を置く。table と p 以外は見ない
 * （本文の生 HTML が div に md-styled を書いても枠は出ない。CSS も変数が無ければ何もしない）。
 * 前に置いた変数は先に消すので、デザインだけが変わったときに当て直してよい。返り値は引けなかった名前。
 */
export function applyBlockStyles(root: ParentNode, design: unknown, options: ApplyBlockStylesOptions = {}): string[] {
  const missing: string[] = []
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(`table.${STYLED_CLASS}, p.${STYLED_CLASS}`))) {
    const kind = kindOf(el)
    const name = styleNameOf(el)
    if (options.mode === 'attribute') {
      el.removeAttribute('style')
      if (kind === null || name === null) continue
      const text = blockStyleText(design, kind, name, options)
      if (text) el.setAttribute('style', text)
      else missing.push(name)
      continue
    }
    for (const key of BLOCK_STYLE_CSS_VARS) el.style.removeProperty(key)
    if (kind === null || name === null) continue
    const vars = blockStyleVars(design, kind, name, options)
    if (vars === null) {
      missing.push(name)
      continue
    }
    for (const [key, value] of safeEntries(vars)) el.style.setProperty(key, value)
  }
  return missing
}
