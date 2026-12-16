import type { WireDevice, WireNode } from '@synapstor/markdown-core'

/**
 * ワイヤーフレーム（```wireframe）の描画の下ごしらえ。DOM を触らない純粋な関数だけを置く（vitest の対象）。
 * 部品の木は markdown-core の parseWireframe が作る。ここでは「どの部品をどう見せるか」を決める。
 *
 * 書き手の文字列は class・style・属性の値として出さない。決まった値の中から選ぶか、補間（文字）として出す
 * （decisions §25。書き手はエージェントで、値をそのまま CSS に流すと画面を覆う要素などを作れてしまうため）。
 */

/** 全画面で開くときに組む幅（px）。本文では枠の幅で組み、この幅を上限にする。 */
export const DEVICE_WIDTH: Record<WireDevice | 'any', number> = {
  mobile: 375,
  tablet: 768,
  desktop: 1024,
  any: 640,
}

export const DEVICE_LABEL: Record<WireDevice | 'any', string> = {
  mobile: 'スマホ',
  tablet: 'タブレット',
  desktop: 'PC',
  any: '',
}

export function deviceOf(roots: WireNode[]): WireDevice | 'any' {
  const device = roots[0]?.attrs.device
  return device === 'mobile' || device === 'tablet' || device === 'desktop' ? device : 'any'
}

/** 表の行（`tr a | b | c`）をセルに分ける。端の `|` は省いてよい（GFM の表と同じ書き癖を許す）。 */
export function tableCells(label: string): string[] {
  let text = label.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|')) text = text.slice(0, -1)
  if (text.trim() === '') return []
  return text.split('|').map((cell) => cell.trim())
}

/** 表の列数。長い行に合わせ、上限で切る（横に広がりすぎた表はスマホで読めない）。 */
export const TABLE_COLS_MAX = 8

export function tableShape(rows: WireNode[]): { head: string[]; body: string[][] } {
  const cells = rows.filter((row) => row.kind === 'tr').map((row) => tableCells(row.label).slice(0, TABLE_COLS_MAX))
  const width = Math.max(0, ...cells.map((row) => row.length))
  const pad = (row: string[]) => [...row, ...Array.from({ length: width - row.length }, () => '')]
  const [head = [], ...body] = cells
  return { head: pad(head), body: body.map(pad) }
}

/** grid の列数。数字以外・範囲外は既定の 2 に（値を CSS へそのまま渡さない）。 */
export function gridCols(value: string | undefined): number {
  const n = Number.parseInt(value ?? '', 10)
  if (!Number.isFinite(n)) return 2
  return Math.min(6, Math.max(1, n))
}

/** 入力欄に見せる文字。パスワードは値を伏せる。 */
export function fieldText(node: WireNode): { text: string; placeholder: boolean } {
  const value = node.attrs.value
  if (value !== undefined && value !== '') {
    return { text: node.attrs.type === 'password' ? '•'.repeat(Math.min(12, Math.max(6, value.length))) : value, placeholder: false }
  }
  return { text: node.attrs.placeholder ?? '', placeholder: true }
}

/** 部品の見た目の種類。WireNode.vue はこれで分岐する（知らない部品は box）。 */
export type WireRole =
  | 'screen' | 'bar' | 'stack' | 'row' | 'grid' | 'card' | 'list' | 'item' | 'tabs' | 'modal' | 'table'
  | 'title' | 'text' | 'field' | 'textarea' | 'select' | 'check' | 'button' | 'link' | 'image'
  | 'icon' | 'avatar' | 'badge' | 'divider' | 'spacer' | 'note' | 'tab' | 'box'

const ROLES: Record<string, WireRole> = {
  screen: 'screen',
  header: 'bar',
  footer: 'bar',
  nav: 'bar',
  sidebar: 'stack',
  main: 'stack',
  section: 'stack',
  form: 'stack',
  col: 'stack',
  row: 'row',
  grid: 'grid',
  card: 'card',
  list: 'list',
  item: 'item',
  tabs: 'tabs',
  modal: 'modal',
  table: 'table',
  title: 'title',
  text: 'text',
  input: 'field',
  textarea: 'textarea',
  select: 'select',
  checkbox: 'check',
  radio: 'check',
  toggle: 'check',
  button: 'button',
  link: 'link',
  image: 'image',
  icon: 'icon',
  avatar: 'avatar',
  badge: 'badge',
  divider: 'divider',
  spacer: 'spacer',
  note: 'note',
  tab: 'tab',
  // tr は table が自分で描く。table の外に置かれたら文字として見せる
  tr: 'text',
}

export function roleOf(node: WireNode): WireRole {
  return (node.known && ROLES[node.kind]) || 'box'
}

/** 子の部品を見出しの下に並べる箱で、ラベルを見出しとして出すもの。 */
export function labelAsHeading(role: WireRole): boolean {
  return role === 'stack' || role === 'card' || role === 'modal' || role === 'list' || role === 'grid' || role === 'box'
}

/** チェックの見た目（☐ ☑ ○ ◉ とトグル）。 */
export function checkGlyph(node: WireNode): string {
  const on = node.flags.includes('checked') || node.flags.includes('active')
  if (node.kind === 'radio') return on ? '◉' : '○'
  if (node.kind === 'toggle') return on ? '●━' : '━○'
  return on ? '☑' : '☐'
}

/** 読み上げ・キャプション用に、画面の名前を決める。 */
export function screenName(roots: WireNode[]): string {
  const first = roots[0]
  if (!first) return 'ワイヤーフレーム'
  return first.label || (first.kind === 'screen' ? '画面' : first.kind)
}
