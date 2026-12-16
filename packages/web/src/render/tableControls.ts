import {
  filterTerms,
  normalizeCell,
  rowMatches,
  signatureKey,
  sortOrder,
  TABLE_TOOLS_MAX_ROWS,
  TABLE_TOOLS_MIN_ROWS,
  type SortDir,
  type TableSignature,
} from './tableSort'

/**
 * 本文の表に「並べ替え・絞り込み」を付ける（画面の DOM の部分。decisions §41）。
 *
 * - 表は閉じた「並べ替え・絞り込み」ボタン 1 つで始める。順に意味がある表（手順・段階）が多く、
 *   見出しを最初から押せるようにすると、スマホで横に流すときの誤タップで並びが崩れるため。
 * - 並べ替えは <tr> の付け替え、絞り込みは hidden の付け外しだけ（セルの DOM は捨てない。
 *   中に載せた添付の部品が生きたまま残り、本文由来の文字を innerHTML に戻すことも無い）。
 * - 比べる文字は、図・数式・添付を差し込む前（RenderedMarkdown の mountFigures の最初）に控える。
 *   差し込んだ後の文字（KaTeX の組版・添付の名前と大きさ）は比べる値として意味を持たないため。
 * - 部品は DOM API で作る。本文の class で操作を見分けないので、本文が同じ class の要素を書いても
 *   操作の顔はできない（useSanitize が本文の table-tools・table-sort の class を落とす）。
 * - 書き出す HTML は同じ形を ES5 の script（tableExportScript.ts）で作る。見た目は app.css の `.prose .table-*`
 *   を両方が使う（exportCssSelector が書き出しに持っていく）。
 */

/** 1 つの表の状態。描き直し（編集中の打鍵・リンク先の解決）をまたいで当て直すため、部品の外に持つ。 */
export interface TableState {
  open: boolean
  col: number | null
  dir: SortDir
  query: string
}

export interface TableControlsOptions {
  /** 編集画面のプレビューだけ。渡すと「この並びを本文に反映」を出す。反映できなければ false を返す。 */
  applyOrder?: (sig: TableSignature, order: number[]) => boolean
}

/** 道具を付けられる表か。見出し 1 行・結合セル無し・入れ子無し・行のセル数がそろっていること。 */
function eligibleRows(table: HTMLTableElement): { head: HTMLTableRowElement; rows: HTMLTableRowElement[] } | null {
  if (table.querySelector('table') || table.closest('table table')) return null
  if (table.querySelector('[colspan], [rowspan]')) return null
  const thead = table.tHead
  const tbody = table.tBodies.length === 1 ? table.tBodies[0] : null
  if (!thead || thead.rows.length !== 1 || !tbody) return null
  const head = thead.rows[0]!
  const rows = Array.from(tbody.rows)
  if (rows.length < TABLE_TOOLS_MIN_ROWS || rows.length > TABLE_TOOLS_MAX_ROWS) return null
  const cols = head.cells.length
  if (cols === 0 || rows.some((r) => r.cells.length !== cols)) return null
  return { head, rows }
}

function button(className: string, label: string): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = className
  b.textContent = label
  return b
}

const DIR_LABEL: Record<'asc' | 'desc', string> = { asc: '昇順', desc: '降順' }

/**
 * root の中の表に道具を付ける。states は描き直しをまたいで持つ入れ物（キーは表の印）。
 * リスナーは付けた部品の上にだけ置くので、描き直しで v-html ごと捨てれば片付けは要らない。
 */
export function enhanceTables(root: HTMLElement, states: Map<string, TableState>, opts: TableControlsOptions = {}): void {
  const seen = new Map<string, number>()
  for (const table of Array.from(root.querySelectorAll<HTMLTableElement>('table'))) {
    const found = eligibleRows(table)
    if (!found) continue
    const { head, rows } = found
    const ths = Array.from(head.cells)
    const headers = ths.map((th) => normalizeCell(th.textContent ?? ''))
    const sigKey = signatureKey(headers, rows.length)
    const ordinal = seen.get(sigKey) ?? 0
    seen.set(sigKey, ordinal + 1)
    const sig: TableSignature = { headers, rowCount: rows.length, ordinal }
    const stateKey = `${sigKey}\u0002${ordinal}`
    const state = states.get(stateKey) ?? { open: false, col: null, dir: null, query: '' }
    states.set(stateKey, state)
    attach(table, ths, rows, sig, state, opts)
  }
}

function attach(
  table: HTMLTableElement,
  ths: HTMLTableCellElement[],
  rows: HTMLTableRowElement[],
  sig: TableSignature,
  state: TableState,
  opts: TableControlsOptions,
): void {
  // 比べる文字はここで控える（この後で図・数式・添付が差し込まれる）
  const cells = rows.map((r) => Array.from(r.cells).map((c) => c.textContent ?? ''))
  const tbody = table.tBodies[0]!

  const tools = document.createElement('div')
  tools.className = 'table-tools'
  const toggle = button('table-tools-toggle', '並べ替え・絞り込み')
  const panel = document.createElement('div')
  panel.className = 'table-tools-panel'
  const search = document.createElement('input')
  search.type = 'search'
  search.className = 'table-tools-search'
  search.placeholder = '表の中を絞り込む'
  search.setAttribute('aria-label', '表の中を絞り込む')
  search.autocomplete = 'off'
  const count = document.createElement('span')
  count.className = 'table-tools-count'
  count.setAttribute('aria-live', 'polite')
  const reset = button('table-tools-reset', '元の順に戻す')
  panel.append(search, count, reset)
  let apply: HTMLButtonElement | null = null
  if (opts.applyOrder) {
    apply = button('table-tools-apply', 'この並びを本文に反映')
    apply.title = '本文の行をこの順に入れ替えます（絞り込みは反映しません。行は消えません）'
    panel.append(apply)
  }
  tools.append(toggle, panel)
  const note = document.createElement('p')
  note.className = 'table-tools-note'
  table.before(tools, note)

  // 見出しの名前は印（▲▼）を足す前に控える
  const labels = ths.map((th, c) => normalizeCell(th.textContent ?? '') || `${c + 1} 列目`)
  /** 見出しのセルに付けた押しどころ。開いている間だけ置く。 */
  let sortButtons: HTMLButtonElement[] = []

  function placeSortButtons(): void {
    ths.forEach((th, c) => {
      const label = labels[c]!
      let b: HTMLButtonElement
      if (th.querySelector('a, button, input')) {
        // リンクはボタンの中に入れられないので、印だけのボタンを後ろに足す
        b = button('table-sort table-sort-mark-only', '')
        th.append(b)
      } else {
        b = button('table-sort', '')
        b.append(...Array.from(th.childNodes))
        th.append(b)
      }
      const mark = document.createElement('span')
      mark.className = 'table-sort-mark'
      mark.setAttribute('aria-hidden', 'true')
      b.append(mark)
      b.setAttribute('aria-label', `${label}で並べ替え`)
      b.addEventListener('click', () => {
        if (state.col !== c) {
          state.col = c
          state.dir = 'asc'
        } else {
          state.dir = state.dir === 'asc' ? 'desc' : state.dir === 'desc' ? null : 'asc'
          if (!state.dir) state.col = null
        }
        update()
      })
      sortButtons.push(b)
    })
  }

  function removeSortButtons(): void {
    for (const b of sortButtons) {
      const th = b.parentElement
      if (!th) continue
      b.querySelector('.table-sort-mark')?.remove()
      if (!b.classList.contains('table-sort-mark-only')) th.append(...Array.from(b.childNodes))
      b.remove()
      th.removeAttribute('aria-sort')
    }
    sortButtons = []
  }

  function update(): void {
    toggle.setAttribute('aria-expanded', String(state.open))
    panel.hidden = !state.open
    tools.classList.toggle('is-open', state.open)
    table.classList.toggle('table-sortable', state.open)
    if (!state.open) {
      state.col = null
      state.dir = null
      state.query = ''
    }
    if (state.open && sortButtons.length === 0) placeSortButtons()
    if (!state.open && sortButtons.length > 0) removeSortButtons()

    const column = state.col !== null ? cells.map((r) => r[state.col!] ?? '') : []
    const order = state.col !== null && state.dir ? sortOrder(column, state.dir) : rows.map((_, i) => i)
    const frag = document.createDocumentFragment()
    for (const i of order) frag.append(rows[i]!)
    tbody.append(frag)

    const terms = filterTerms(state.query)
    let shown = 0
    rows.forEach((r, i) => {
      const hit = rowMatches(cells[i]!, terms)
      r.hidden = !hit
      if (hit) shown += 1
    })
    // 絞り込み中は縞を消す（隠した行も nth-child に数えられるため。CSS は app.css。class は useSanitize が本文から落とす形）
    table.classList.toggle('table-tools-filtering', terms.length > 0)
    if (search.value !== state.query) search.value = state.query

    ths.forEach((th, c) => {
      if (!state.open) return
      const dir = state.col === c ? state.dir : null
      if (dir) th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending')
      else th.removeAttribute('aria-sort')
      const mark = sortButtons[c]?.querySelector('.table-sort-mark')
      if (mark) mark.textContent = dir === 'asc' ? '▲' : dir === 'desc' ? '▼' : '↕'
    })

    const sortedBy = state.col !== null && state.dir ? `${labels[state.col]!} ${DIR_LABEL[state.dir]}` : ''
    count.textContent = [terms.length > 0 ? `${shown} / ${rows.length} 件` : `${rows.length} 件`, sortedBy].filter(Boolean).join('・')
    note.textContent =
      terms.length > 0 || sortedBy ? [terms.length > 0 ? `絞り込み中: ${rows.length} 件中 ${shown} 件` : '', sortedBy ? `並べ替え: ${sortedBy}` : ''].filter(Boolean).join('・') : ''
    reset.disabled = !state.dir && terms.length === 0
    if (apply) apply.disabled = !state.dir
  }

  toggle.addEventListener('click', () => {
    state.open = !state.open
    // 入力欄に自動で入らない（iPhone ではキーボードが出て表が隠れる。並べ替えだけしたい人が多い）
    update()
  })
  search.addEventListener('input', () => {
    state.query = search.value
    update()
  })
  reset.addEventListener('click', () => {
    state.col = null
    state.dir = null
    state.query = ''
    update()
  })
  apply?.addEventListener('click', () => {
    if (state.col === null || !state.dir) return
    const order = sortOrder(
      cells.map((r) => r[state.col!] ?? ''),
      state.dir,
    )
    // 反映すると本文の順がこの並びになるので、描き直した後に同じ並べ替えを重ねない
    const prev = { col: state.col, dir: state.dir }
    state.col = null
    state.dir = null
    if (!opts.applyOrder!(sig, order)) {
      state.col = prev.col
      state.dir = prev.dir
      update()
      count.textContent = '本文の中でこの表を見つけられず、反映できませんでした'
      return
    }
    // 並びが原文と同じだと本文が変わらず描き直されないので、ここで表示を戻しておく
    update()
  })

  update()
}
