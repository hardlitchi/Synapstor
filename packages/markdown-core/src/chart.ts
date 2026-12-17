/**
 * =============================================================================
 * データの表とグラフの記法（```chart）
 * =============================================================================
 * 利用者の要望（2026-12-17「ユーザーへのレポート用に、グラフやデータセットを添付したりノードとして登録したり」）で足した
 * 記法（decisions §60）。HTML をそのまま見せる案は、同じ origin でスクリプトを動かす経路が増えるので採らず、
 * 「データ（CSV）と描き方の指定」だけを書かせて Web が決まった部品で描く（wireframe §25 と同じ考え）。
 *
 *   ```chart
 *   type: bar
 *   title: 月別の売上（万円）
 *   x: 月
 *   y: 売上, 費用
 *
 *   月,売上,費用
 *   1月,120,80
 *   ```
 *
 * 先頭の `key: value` の行が指定、空行の後が CSV（1 行目が見出し）。CSV を本文に書かずに添付（`data: /files/<id>/x.csv`）を
 * 指してもよい。数値はエージェントが読み書きでき、版の差分にも検索にも乗る（HTML や画像の中の数値は乗らない）。
 *
 * サーバー（唯一の書き手プロセス）でも走るので、後戻りする正規表現を使わず 1 文字ずつ線形に読み、上限で打ち切る。
 * ここは DOM を持たない。SVG を組むのは Web（packages/web/src/render/chart.ts）。
 */

/** 上限。超えた分は描かずに issue にする。サーバーの validate と Web が同じ値を見る。 */
export const CHART_LIMITS = {
  /** フェンスの中身（UTF-16 の文字数）。本文全体は bodyMaxBytes が別に効く。 */
  maxChars: 64 * 1024,
  /** 添付の CSV の大きさ。Web が読む量（スマホで固まらないように）。 */
  fileMaxBytes: 4 * 1024 * 1024,
  /** 読む行（見出しを除く）。グラフも表もここまで。 */
  maxRows: 5000,
  /** 表として画面に出す行。残りは「ほか N 行」と出す。 */
  tableMaxRows: 500,
  maxColumns: 50,
  /** 系列（y の列）。色を巡回させない（9 本目を作らない）ため 8 まで。散布図は 3 まで（色の見分け）。 */
  maxSeries: 8,
  maxScatterSeries: 3,
  cellMaxChars: 200,
} as const

export const CHART_TYPES = ['bar', 'line', 'area', 'pie', 'scatter', 'table'] as const
export type ChartType = (typeof CHART_TYPES)[number]

/** 指定に書ける key。知らない key は捨てて warning。 */
export const CHART_KEYS = ['type', 'title', 'x', 'y', 'data', 'stack', 'unit'] as const

const TYPE_SET = new Set<string>(CHART_TYPES)
const KEY_SET = new Set<string>(CHART_KEYS)
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/

export interface ChartIssue {
  /** フェンスの中での行（1 始まり）。分かるときだけ。 */
  line?: number
  message: string
}

export interface ChartSpec {
  type: ChartType
  /** type を書かなかった・知らない値だったとき false（bar として描く）。 */
  typeGiven: boolean
  title: string
  /** 横軸（円グラフは区分）の列名。省けば 1 列目。 */
  x: string | null
  /** 値の列名。省けば x 以外で数値の列すべて。 */
  y: string[]
  /** 添付の CSV（`/files/<id>/<名前>`）。 */
  data: { id: string; url: string; name: string } | null
  stack: boolean
  /** 値の単位（軸と吹き出しに添える文字）。 */
  unit: string
  /** 本文に直に書いた CSV（空行の後）。無ければ null。 */
  inline: string | null
  /** inline の 1 行目が、フェンスの中で何行目か（1 始まり）。CSV の issue の行に足す。 */
  inlineLine: number
}

export interface ChartSource {
  spec: ChartSpec
  issues: ChartIssue[]
}

/** 指定（空行より前）を読む。CSV は読まない（添付のときは Web が読んでから parseCsv に渡す）。 */
export function parseChartSpec(source: string): ChartSource {
  const issues: ChartIssue[] = []
  const text = source.length > CHART_LIMITS.maxChars ? source.slice(0, CHART_LIMITS.maxChars) : source
  if (source.length > CHART_LIMITS.maxChars) issues.push({ message: `chart is longer than ${CHART_LIMITS.maxChars} chars; the rest is ignored. Put large data in an attached CSV (data: /files/<id>/name.csv)` })
  const lines = text.split('\n')
  const spec: ChartSpec = { type: 'bar', typeGiven: false, title: '', x: null, y: [], data: null, stack: false, unit: '', inline: null, inlineLine: 0 }

  let i = 0
  // 先頭の空行は飛ばす（指定の前に空行を置いても CSV と取り違えないように）
  while (i < lines.length && lines[i]!.trim() === '') i++
  let sawKey = false
  for (; i < lines.length; i++) {
    const raw = lines[i]!.replace(/\r$/, '')
    if (raw.trim() === '') break
    const colon = keyColon(raw)
    const key = colon > 0 ? raw.slice(0, colon).trim().toLowerCase() : ''
    if (colon <= 0 || !/^[a-z_]+$/.test(key)) {
      // 指定が 1 つも無いまま CSV らしい行が来たら、空行を忘れたとみなして CSV として読む
      if (!sawKey) break
      issues.push({ line: i + 1, message: `expected "key: value" (keys: ${CHART_KEYS.join(', ')}); put a blank line before the CSV` })
      continue
    }
    sawKey = true
    const value = raw.slice(colon + 1).trim()
    if (!KEY_SET.has(key)) {
      issues.push({ line: i + 1, message: `unknown key "${key}" (use ${CHART_KEYS.join(', ')})` })
      continue
    }
    applyKey(spec, key, value, i + 1, issues)
  }
  while (i < lines.length && lines[i]!.trim() === '') i++
  if (i < lines.length) {
    spec.inline = lines.slice(i).join('\n')
    spec.inlineLine = i + 1
  }

  if (!spec.typeGiven && !issues.some((x) => x.message.startsWith('unknown type'))) issues.push({ line: 1, message: `no "type:"; drawing as bar (use ${CHART_TYPES.join(', ')})` })
  if (spec.data && spec.inline !== null) issues.push({ line: spec.inlineLine, message: 'both "data:" and inline CSV are given; the inline CSV is used. Keep one' })
  if (!spec.data && spec.inline === null) issues.push({ message: 'no data: add CSV after a blank line, or "data: /files/<id>/name.csv"' })
  if (spec.stack && spec.type !== 'bar' && spec.type !== 'area') issues.push({ message: `"stack" only applies to bar and area (type is ${spec.type})` })
  return { spec, issues }
}

/** `key: value` の区切り。全角のコロンも受ける（日本語の入力で混ざりやすいため）。 */
function keyColon(line: string): number {
  const ascii = line.indexOf(':')
  const wide = line.indexOf('：')
  if (ascii < 0) return wide
  if (wide < 0) return ascii
  return Math.min(ascii, wide)
}

function applyKey(spec: ChartSpec, key: string, value: string, line: number, issues: ChartIssue[]): void {
  switch (key) {
    case 'type': {
      const v = value.toLowerCase()
      if (TYPE_SET.has(v)) {
        spec.type = v as ChartType
        spec.typeGiven = true
      } else issues.push({ line, message: `unknown type "${value}"; drawing as bar (use ${CHART_TYPES.join(', ')})` })
      return
    }
    case 'title':
      spec.title = value.slice(0, CHART_LIMITS.cellMaxChars)
      return
    case 'x':
      spec.x = value === '' ? null : value
      return
    case 'y':
      spec.y = splitList(value)
      return
    case 'unit':
      spec.unit = value.slice(0, 20)
      return
    case 'stack': {
      const v = value.toLowerCase()
      if (v === 'true' || v === 'yes' || v === '1' || v === '') spec.stack = true
      else if (v === 'false' || v === 'no' || v === '0') spec.stack = false
      else issues.push({ line, message: `stack takes true or false, not "${value}"` })
      return
    }
    case 'data': {
      const file = parseFileUrl(value)
      if (file) spec.data = file
      else issues.push({ line, message: `data must be an attachment URL "/files/<id>/<name>.csv" (attach the CSV first), not "${value.slice(0, 60)}"` })
      return
    }
  }
}

/** y の列名の並び。`,` か全角の `、` で区切る。 */
function splitList(value: string): string[] {
  return value
    .split(/[,、]/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

/** `/files/<ULID>/<名前>`（同じ origin を絶対 URL で書いたものは受けない: 別のサーバーに写したとき読めないため）。 */
export function parseFileUrl(value: string): ChartSpec['data'] {
  const v = value.trim().replace(/^<|>$/g, '')
  if (!v.startsWith('/files/')) return null
  const rest = v.slice('/files/'.length)
  const slash = rest.indexOf('/')
  const id = slash < 0 ? rest : rest.slice(0, slash)
  if (!ULID.test(id)) return null
  const name = slash < 0 ? '' : decodeName(rest.slice(slash + 1))
  return { id, url: v, name }
}

function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

// --- CSV ------------------------------------------------------------------------------

export interface CsvTable {
  header: string[]
  rows: string[][]
  /** maxRows で読むのを止めたか。 */
  truncated: boolean
  /** 区切り文字（見出しの行にタブがあればタブ）。 */
  delimiter: ',' | '\t'
}

/**
 * RFC 4180 の CSV（`"` で囲む・`""` で `"`・囲みの中の改行）を 1 文字ずつ読む。TSV（見出しの行にタブ）も受ける。
 * 先頭の BOM は外す（Excel の「CSV UTF-8」が付ける）。`lineOffset` は issue の行をフェンスの行に合わせるため。
 */
export function parseCsv(text: string, lineOffset = 1): { table: CsvTable; issues: ChartIssue[] } {
  const issues: ChartIssue[] = []
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const firstBreak = src.indexOf('\n')
  const delimiter: ',' | '\t' = (firstBreak < 0 ? src : src.slice(0, firstBreak)).includes('\t') ? '\t' : ','

  const records: { cells: string[]; line: number }[] = []
  let cells: string[] = []
  let cell = ''
  let quoted = false
  let line = 0
  let recordLine = 0
  let truncated = false
  let clipped = false
  /** 今のセルを `"` で囲んで書いたか（囲んだセルは前後の空白も中身として残す）。 */
  let quotedCell = false

  const pushCell = () => {
    if (cell.length > CHART_LIMITS.cellMaxChars) {
      cell = cell.slice(0, CHART_LIMITS.cellMaxChars)
      clipped = true
    }
    cells.push(quotedCell ? cell : cell.trim())
    cell = ''
    quotedCell = false
  }
  const pushRecord = () => {
    pushCell()
    // 空行（セル 1 つで空）は飛ばす
    if (!(cells.length === 1 && cells[0] === '')) records.push({ cells, line: recordLine })
    cells = []
    recordLine = line
  }

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else {
        if (ch === '\n') line++
        cell += ch
      }
      continue
    }
    if (ch === '"' && cell.trim() === '') {
      quoted = true
      quotedCell = true
      cell = ''
    } else if (ch === delimiter) pushCell()
    else if (ch === '\n') {
      line++
      pushRecord()
      if (records.length > CHART_LIMITS.maxRows) {
        truncated = true
        break
      }
    } else if (ch !== '\r') cell += ch
  }
  if (!truncated && (cell !== '' || cells.length > 0)) pushRecord()
  if (quoted) issues.push({ line: lineOffset + recordLine, message: 'a quoted cell (") is not closed' })
  if (clipped) issues.push({ message: `cells longer than ${CHART_LIMITS.cellMaxChars} chars are cut` })

  const head = records.shift()
  let header = head ? head.cells : []
  if (header.length > CHART_LIMITS.maxColumns) {
    issues.push({ line: lineOffset, message: `more than ${CHART_LIMITS.maxColumns} columns; the rest are ignored` })
    header = header.slice(0, CHART_LIMITS.maxColumns)
  }
  // 見出しの空・重複は名前を補う（列を名前で指すので、同じ名前が 2 つあると片方を指せない）
  const seen = new Map<string, number>()
  header = header.map((name, index) => {
    const base = name === '' ? `列${index + 1}` : name
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count === 0 ? base : `${base}_${count + 1}`
  })
  const width = header.length
  const rows: string[][] = []
  for (const record of records.slice(0, CHART_LIMITS.maxRows)) {
    if (record.cells.length !== width) issues.push({ line: lineOffset + record.line, message: `row has ${record.cells.length} cells, header has ${width}` })
    const row = record.cells.slice(0, width)
    while (row.length < width) row.push('')
    rows.push(row)
  }
  if (truncated || records.length > CHART_LIMITS.maxRows) {
    truncated = true
    issues.push({ message: `more than ${CHART_LIMITS.maxRows} rows; only the first ${CHART_LIMITS.maxRows} are used` })
  }
  if (!head) issues.push({ line: lineOffset, message: 'CSV is empty (the first line is the header)' })
  return { table: { header, rows, truncated, delimiter }, issues }
}

/**
 * セルの数値。前後の空白・桁区切りの `,`・末尾の `%` と全角の数字を許す（表計算から写した値をそのまま読めるように）。
 * 空は null（欠けた点。線は途切れ、棒は描かない）。読めなければ NaN。
 */
export function parseNumber(cell: string): number | null {
  let s = cell.trim()
  if (s === '') return null
  s = s.replace(/[０-９．－＋]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  s = s.replace(/,/g, '').replace(/%$/, '').replace(/^\+/, '')
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(s)) return Number.NaN
  return Number(s)
}

// --- グラフの材料 -----------------------------------------------------------------------

export interface ChartSeries {
  name: string
  /** labels と同じ長さ。欠けは null。 */
  values: (number | null)[]
}

export interface ChartModel {
  type: ChartType
  title: string
  unit: string
  stack: boolean
  /** x の列名。 */
  xName: string
  /** 横軸の区分（散布図では使わず xs を使う）。 */
  labels: string[]
  /** 散布図の横軸の値。 */
  xs: (number | null)[]
  series: ChartSeries[]
}

/** 指定と CSV から描く材料を作る。列が見つからない・数値でないなどは issues に積む（描ける分は描く）。 */
export function buildChartModel(spec: ChartSpec, table: CsvTable): { model: ChartModel; issues: ChartIssue[] } {
  const issues: ChartIssue[] = []
  const { header, rows } = table
  const column = (name: string) => header.indexOf(name)

  let xIndex = 0
  if (spec.x !== null) {
    xIndex = column(spec.x)
    if (xIndex < 0) {
      issues.push({ message: `x column "${spec.x}" not found (columns: ${listColumns(header)})` })
      xIndex = 0
    }
  }
  const xName = header[xIndex] ?? ''

  let yIndexes: number[]
  if (spec.y.length > 0) {
    yIndexes = []
    for (const name of spec.y) {
      const index = column(name)
      if (index < 0) issues.push({ message: `y column "${name}" not found (columns: ${listColumns(header)})` })
      else yIndexes.push(index)
    }
  } else {
    // 省いたら x 以外で「数値として読めるセルが半分以上」の列
    yIndexes = header
      .map((_, index) => index)
      .filter((index) => index !== xIndex && numericShare(rows, index) >= 0.5)
  }
  if (spec.type === 'table') yIndexes = []

  const max = spec.type === 'scatter' ? CHART_LIMITS.maxScatterSeries : spec.type === 'pie' ? 1 : CHART_LIMITS.maxSeries
  if (yIndexes.length > max) {
    issues.push({ message: spec.type === 'pie' ? `pie uses only the first y column ("${header[yIndexes[0]!]}")` : `${spec.type} shows at most ${max} series; split the rest into another chart` })
    yIndexes = yIndexes.slice(0, max)
  }
  if (spec.type !== 'table' && spec.y.length === 0 && yIndexes.length === 0 && header.length > 0) issues.push({ message: 'no numeric column to plot; name it with "y:"' })

  const series: ChartSeries[] = []
  for (const index of yIndexes) {
    let bad = 0
    let firstBad = ''
    const values = rows.map((row) => {
      const n = parseNumber(row[index] ?? '')
      if (n !== null && Number.isNaN(n)) {
        if (bad === 0) firstBad = row[index] ?? ''
        bad++
        return null
      }
      return n
    })
    if (bad > 0) issues.push({ message: `${bad} cell(s) in "${header[index]}" are not numbers (e.g. "${firstBad.slice(0, 30)}"); they are left out` })
    if (spec.type === 'pie' && values.some((v) => v !== null && v < 0)) issues.push({ message: `pie cannot show negative values in "${header[index]}"; they are left out` })
    series.push({ name: header[index] ?? '', values })
  }

  const xs = spec.type === 'scatter' ? rows.map((row) => parseNumber(row[xIndex] ?? '')).map((n) => (n === null || Number.isNaN(n) ? null : n)) : []
  if (spec.type === 'scatter' && xs.every((v) => v === null) && rows.length > 0) issues.push({ message: `scatter needs a numeric x column ("${xName}" has no numbers)` })

  return {
    model: {
      type: spec.type,
      title: spec.title,
      unit: spec.unit,
      stack: spec.stack,
      xName,
      labels: rows.map((row) => row[xIndex] ?? ''),
      xs,
      series,
    },
    issues,
  }
}

function numericShare(rows: string[][], index: number): number {
  let filled = 0
  let numeric = 0
  for (const row of rows) {
    const n = parseNumber(row[index] ?? '')
    if (n === null) continue
    filled++
    if (!Number.isNaN(n)) numeric++
  }
  return filled === 0 ? 0 : numeric / filled
}

function listColumns(header: string[]): string {
  const shown = header.slice(0, 10).join(', ')
  return header.length > 10 ? `${shown}, …` : shown
}

/**
 * サーバーの書き込み時の検査。指定と、本文に直に書いた CSV まで見る。添付の CSV はここでは読まない
 * （markdown-core は置き場を知らない。Web が描くときに同じ検査をして画面に出す）。
 */
export function validateChart(source: string): ChartIssue[] {
  const { spec, issues } = parseChartSpec(source)
  if (spec.inline === null) return issues
  const csv = parseCsv(spec.inline, spec.inlineLine)
  const model = buildChartModel(spec, csv.table)
  return [...issues, ...csv.issues, ...model.issues]
}

/** fetch_node で大きなブロックを畳むときの一言。 */
export function summarizeChart(source: string): string {
  const { spec } = parseChartSpec(source)
  const title = spec.title ? ` "${spec.title}"` : ''
  if (spec.inline !== null) {
    const { table } = parseCsv(spec.inline)
    return `${spec.type} chart${title}: ${table.rows.length} rows × ${table.header.length} columns (${table.header.slice(0, 6).join(', ')}${table.header.length > 6 ? ', …' : ''})`
  }
  return `${spec.type} chart${title}: data ${spec.data?.url ?? '(none)'}`
}

export const CHART_HINT = [
  'Charts and data tables from CSV. Header lines "key: value" (type: bar|line|area|pie|scatter|table, title, x: <column>, y: <col1>, <col2>, unit, stack: true), then a blank line, then CSV with a header row.',
  'For large data attach the CSV (attach_file) and write "data: /files/<id>/<name>.csv" instead of inline CSV. Numbers may use "1,234" (quoted) or "12%". At most 8 series, one y axis.',
].join(' ')
