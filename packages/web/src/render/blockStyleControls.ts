import { blockStyleVars, type BlockStyleKind, type Design } from '@synapstor/shared'

import { paragraphKey, type BlockStyleTarget } from './blockStyleEdit'
import { styleNameOf } from './blockStyles'
import { normalizeCell, signatureKey } from './tableSort'

/**
 * 編集プレビューの「この表の見た目」「この段落の見た目」（decisions §43）の部品（DOM の部分）。
 *
 * - 表はすべてに置く（§41 の並べ替えの道具は 5 行以上の表にしか出ないので、それとは別に置く。team/12 §1）。
 * - 段落は押して選んだ 1 つにだけ置く（全部の段落に置くと本文が読めなくなるため）。
 * - 型の一覧は効いているデザイン（default ⊕ タグのデザイン）から作り、表示名は textContent でだけ入れる。
 * - class は table-tools- で始める。useSanitize が本文からこの接頭辞を落とすので、本文が同じ顔の偽の部品を書けない。
 */

export interface BlockStyleControlsOptions {
  /** 効いているデザイン（重ねた後）。型の一覧と見本の色をここから作る。 */
  design: Design
  /** 型を選んだ（null は外す）。本文に書けなかったら false。 */
  apply: (target: BlockStyleTarget, name: string | null) => boolean
  /** 「型を作る・直す」。省けば出さない。 */
  manage?: () => void
}

function button(className: string, label: string): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = className
  b.textContent = label
  return b
}

/** 型の見本の色。値は blockStyleVars を通したもの（#rrggbb か transparent）だけ。 */
function swatch(design: Design, kind: BlockStyleKind, name: string): HTMLElement {
  const el = document.createElement('span')
  el.className = 'table-tools-look-swatch'
  el.setAttribute('aria-hidden', 'true')
  const vars = blockStyleVars(design, kind, name) ?? {}
  const head = vars['--design-table-head-bg']
  const bg = vars['--design-block-bg'] ?? vars['--design-table-stripe']
  if (head && head !== 'transparent') el.style.borderTopColor = head
  if (bg && bg !== 'transparent') el.style.backgroundColor = bg
  return el
}

function chooser(kind: BlockStyleKind, current: string | null, target: BlockStyleTarget, opts: BlockStyleControlsOptions, open: boolean): HTMLElement {
  const label = kind === 'table' ? 'この表の見た目' : 'この段落の見た目'
  const box = document.createElement('div')
  box.className = 'table-tools table-tools-look'
  const toggle = button('table-tools-look-toggle', current ? `${label}（${labelOf(opts.design, current) ?? current}）` : label)
  const panel = document.createElement('div')
  panel.className = 'table-tools-panel table-tools-look-panel'
  panel.setAttribute('role', 'group')
  panel.setAttribute('aria-label', label)
  const note = document.createElement('span')
  note.className = 'table-tools-count'
  note.setAttribute('aria-live', 'polite')

  const choose = (name: string | null): void => {
    if (!opts.apply(target, name)) note.textContent = '本文の中でこの場所を見つけられず、書けませんでした'
  }
  const styles = Object.entries(opts.design.blockStyles ?? {}).filter(([, style]) => style.kind === kind)
  for (const [name, style] of styles) {
    const option = button('table-tools-look-option', '')
    option.append(swatch(opts.design, kind, name), document.createTextNode(style.label))
    option.setAttribute('aria-pressed', String(current === name))
    option.title = `<!-- style: ${name} -->`
    option.addEventListener('click', () => choose(name))
    panel.append(option)
  }
  if (styles.length === 0) {
    const empty = document.createElement('span')
    empty.textContent = kind === 'table' ? '表の型がまだありません' : '段落の型がまだありません'
    panel.append(empty)
  }
  if (current !== null) {
    const off = button('table-tools-look-option', '標準に戻す（型を外す）')
    off.addEventListener('click', () => choose(null))
    panel.append(off)
  }
  if (opts.manage) {
    const manage = button('table-tools-look-manage', '型を作る・直す')
    manage.addEventListener('click', () => opts.manage!())
    panel.append(manage)
  }
  panel.append(note)

  const update = (): void => {
    toggle.setAttribute('aria-expanded', String(open))
    panel.hidden = !open
  }
  toggle.addEventListener('click', () => {
    open = !open
    update()
  })
  update()
  box.append(toggle, panel)
  return box
}

function labelOf(design: Design, name: string): string | null {
  const styles = design.blockStyles
  return styles !== undefined && Object.hasOwn(styles, name) ? styles[name]!.label : null
}

/**
 * すべての表の上に「この表の見た目」を置く。表の印（見出し・行数・何番目か）は §41 と同じ数えかたで、
 * 図・数式・添付を差し込む前の文字で取る（RenderedMarkdown の mountFigures の最初に呼ぶ）。
 * 入れ子の表（生 HTML の中の表）には置かない（原文の中で見分けられないため）。
 */
export function enhanceBlockStyleTables(root: HTMLElement, opts: BlockStyleControlsOptions): void {
  const seen = new Map<string, number>()
  for (const table of Array.from(root.querySelectorAll<HTMLTableElement>('table'))) {
    if (table.closest('table table')) continue
    const head = table.tHead?.rows[0]
    if (!head) continue
    const headers = Array.from(head.cells).map((th) => normalizeCell(th.textContent ?? ''))
    const rowCount = Array.from(table.tBodies).reduce((n, tbody) => n + tbody.rows.length, 0)
    const key = signatureKey(headers, rowCount)
    const ordinal = seen.get(key) ?? 0
    seen.set(key, ordinal + 1)
    const target: BlockStyleTarget = { kind: 'table', sig: { headers, rowCount, ordinal } }
    table.before(chooser('table', styleNameOf(table), target, opts, false))
  }
}

/** 段落の文字を、図・数式を差し込む前に控える（差し込んだ後の文字では原文と突き合わせられない）。 */
export function rememberParagraphs(root: HTMLElement): WeakMap<HTMLElement, string> {
  const texts = new WeakMap<HTMLElement, string>()
  for (const p of Array.from(root.children)) if (p instanceof HTMLParagraphElement) texts.set(p, paragraphKey(p.textContent ?? ''))
  return texts
}

/** 押した段落の上に「この段落の見た目」を開く。前に開いていたものは閉じる。本文の直下の段落だけ。 */
export function openParagraphChooser(root: HTMLElement, p: HTMLElement, texts: WeakMap<HTMLElement, string>, opts: BlockStyleControlsOptions): void {
  for (const old of Array.from(root.querySelectorAll('.table-tools-look-paragraph'))) old.remove()
  for (const old of Array.from(root.querySelectorAll('.table-tools-look-selected'))) old.classList.remove('table-tools-look-selected')
  const key = texts.get(p)
  if (p.parentElement !== root || key === undefined || key === '') return
  let ordinal = 0
  for (const other of Array.from(root.children)) {
    if (other === p) break
    if (other instanceof HTMLParagraphElement && texts.get(other) === key) ordinal += 1
  }
  const box = chooser('paragraph', styleNameOf(p), { kind: 'paragraph', text: key, ordinal }, opts, true)
  box.classList.add('table-tools-look-paragraph')
  p.classList.add('table-tools-look-selected')
  p.before(box)
}
