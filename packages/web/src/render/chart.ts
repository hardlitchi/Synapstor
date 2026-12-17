import type { ChartModel } from '@synapstor/markdown-core'

/**
 * =============================================================================
 * ```chart の SVG を組む（decisions §60）— DOM を使わない純粋な関数
 * =============================================================================
 * 画面（ChartFigure.vue、sanitizeSvg を通して v-html）と書き出し（exportHtml.ts、data: の <img>）の両方が使う。
 * 描画のライブラリを足さないのは、書き手がエージェント（信頼できない書き手）で、描き方の指定を広げるほど
 * 穴と覚えることが増えるため。棒・折れ線・面・円・散布図だけを、決まった見た目で描く。
 *
 * 書き手の文字（列名・区分・題）は escapeXml を通して text の中身にだけ入れる。属性には数値と決まった色しか入れない。
 * <style> は作らない（data: の画像でも画面でも同じに見え、本文の CSS に効かない）。色は CSS 変数でなく値で持つ:
 * data: の画像の中からは画面の CSS 変数が読めないため。
 *
 * 色は dataviz の検証済みの 8 色を固定の順で使う（巡回させない。系列は markdown-core が 8 本・散布図 3 本で止める）。
 * 円の 9 区分目以降は「その他」にまとめる。軸は 1 本だけ（2 軸のグラフは作らない）。
 */

export const CHART_PALETTE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'] as const

/** 紙・文字・罫の色。tokens.css の --color-paper / ink / muted / rule に近い値（data: の画像でも同じに見えるよう値で持つ）。 */
export const CHART_THEME = {
  surface: '#fbf9f5',
  ink: '#2b2722',
  muted: '#6b665f',
  grid: '#dcd8d1',
} as const

export const CHART_WIDTH = 640
const PLOT_HEIGHT = 240
const FONT = "system-ui, -apple-system, 'Hiragino Sans', 'Noto Sans JP', sans-serif"
const MARGIN = { left: 56, right: 16, top: 12, bottom: 40 }
const LEGEND_ROW = 20

export interface ChartSvg {
  svg: string
  width: number
  height: number
}

export function renderChartSvg(model: ChartModel): ChartSvg {
  switch (model.type) {
    case 'pie':
      return pieChart(model)
    case 'scatter':
      return scatterChart(model)
    default:
      return cartesianChart(model)
  }
}

// --- 共通 ------------------------------------------------------------------------------

export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function n(value: number): string {
  return String(Math.round(value * 10) / 10)
}

const formatter = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat('ja-JP', { notation: 'compact', maximumFractionDigits: 1 })

export function formatValue(value: number, unit = ''): string {
  return `${formatter.format(value)}${unit ? ` ${unit}` : ''}`
}

function formatTick(value: number): string {
  return Math.abs(value) >= 10000 ? compact.format(value) : formatter.format(value)
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** 0 を含む・含まない目盛り。1, 2, 5 × 10^k の刻みで 4〜6 本。 */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1]
  if (min === max) {
    const pad = min === 0 ? 1 : Math.abs(min) * 0.5
    min -= pad
    max += pad
  }
  const raw = (max - min) / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag
  const start = Math.floor(min / step) * step
  const end = Math.ceil(max / step) * step
  const ticks: number[] = []
  for (let v = start; v <= end + step / 2; v += step) ticks.push(Math.round(v / step) * step)
  return ticks
}

/** 凡例（2 系列以上のときだけ。1 系列は題と軸で分かる）。折り返して何行になったかも返す。 */
function legend(names: string[], top: number, width: number): { svg: string; rows: number } {
  if (names.length < 2) return { svg: '', rows: 0 }
  const parts: string[] = []
  let x = MARGIN.left
  let row = 0
  names.forEach((name, i) => {
    const label = clip(name, 18)
    const w = 18 + label.length * 12 + 16
    if (x + w > width - MARGIN.right && x > MARGIN.left) {
      row++
      x = MARGIN.left
    }
    const y = top + row * LEGEND_ROW
    parts.push(`<rect x="${x}" y="${y}" width="12" height="12" rx="3" fill="${CHART_PALETTE[i % CHART_PALETTE.length]}"/>`)
    parts.push(`<text x="${x + 18}" y="${y + 10}" font-size="12" fill="${CHART_THEME.ink}">${escapeXml(label)}</text>`)
    x += w
  })
  return { svg: parts.join(''), rows: row + 1 }
}

function wrap(width: number, height: number, label: string, body: string): ChartSvg {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(label)}" font-family="${escapeXml(FONT)}">` +
    `<rect width="${width}" height="${height}" fill="${CHART_THEME.surface}"/>${body}</svg>`
  return { svg, width, height }
}

function ariaLabel(model: ChartModel): string {
  const kind = { bar: '棒グラフ', line: '折れ線グラフ', area: '面グラフ', pie: '円グラフ', scatter: '散布図', table: '表' }[model.type]
  return [model.title, kind].filter(Boolean).join(' ')
}

/** 縦軸の目盛りと横の罫。 */
function yAxis(ticks: number[], y: (v: number) => number, plotRight: number, unit: string): string {
  const parts = ticks.map((t) => {
    const ty = n(y(t))
    const line = `<line x1="${MARGIN.left}" x2="${plotRight}" y1="${ty}" y2="${ty}" stroke="${CHART_THEME.grid}" stroke-width="${t === 0 ? 1.5 : 1}"/>`
    return `${line}<text x="${MARGIN.left - 8}" y="${n(y(t) + 4)}" font-size="11" text-anchor="end" fill="${CHART_THEME.muted}">${escapeXml(formatTick(t))}</text>`
  })
  if (unit) parts.push(`<text x="${MARGIN.left - 8}" y="${n(y(ticks[ticks.length - 1]!) - 10)}" font-size="11" text-anchor="end" fill="${CHART_THEME.muted}">${escapeXml(clip(unit, 8))}</text>`)
  return parts.join('')
}

/** 横軸の区分の文字。入りきらなければ間引く（読めない重なりより、飛ばして見せる）。 */
function xLabels(labels: string[], center: (i: number) => number, baseline: number): string {
  if (labels.length === 0) return ''
  const plotWidth = CHART_WIDTH - MARGIN.left - MARGIN.right
  const longest = Math.min(10, Math.max(...labels.map((l) => l.length)))
  const per = Math.max(1, Math.ceil((labels.length * (longest * 11 + 8)) / plotWidth))
  return labels
    .map((label, i) => {
      if (i % per !== 0) return ''
      return `<text x="${n(center(i))}" y="${baseline}" font-size="11" text-anchor="middle" fill="${CHART_THEME.muted}">${escapeXml(clip(label, 10))}</text>`
    })
    .join('')
}

function tip(parts: (string | undefined)[]): string {
  return `<title>${escapeXml(parts.filter(Boolean).join(' / '))}</title>`
}

// --- 棒・折れ線・面 --------------------------------------------------------------------

function cartesianChart(model: ChartModel): ChartSvg {
  const { series, labels } = model
  const count = labels.length
  const stacked = model.stack && (model.type === 'bar' || model.type === 'area')
  const lg = legend(
    series.map((s) => s.name),
    MARGIN.top,
    CHART_WIDTH,
  )
  const top = MARGIN.top + lg.rows * LEGEND_ROW + (lg.rows > 0 ? 8 : 0)
  const plotRight = CHART_WIDTH - MARGIN.right
  const plotBottom = top + PLOT_HEIGHT
  const height = plotBottom + MARGIN.bottom

  // 値の範囲。積むときは正と負を別々に積んだ高さ
  let lo = Infinity
  let hi = -Infinity
  for (let i = 0; i < count; i++) {
    if (stacked) {
      let pos = 0
      let neg = 0
      for (const s of series) {
        const v = s.values[i]
        if (v === null || v === undefined) continue
        if (v >= 0) pos += v
        else neg += v
      }
      lo = Math.min(lo, neg)
      hi = Math.max(hi, pos)
    } else
      for (const s of series) {
        const v = s.values[i]
        if (v === null || v === undefined) continue
        lo = Math.min(lo, v)
        hi = Math.max(hi, v)
      }
  }
  if (lo === Infinity) {
    lo = 0
    hi = 1
  }
  // 棒と面は 0 から（長さ・面積で比べるので、0 を切ると差を大きく見せてしまう）
  if (model.type !== 'line') {
    lo = Math.min(lo, 0)
    hi = Math.max(hi, 0)
  }
  const ticks = niceTicks(lo, hi)
  const tMin = ticks[0]!
  const tMax = ticks[ticks.length - 1]!
  const y = (v: number) => plotBottom - ((v - tMin) / (tMax - tMin || 1)) * PLOT_HEIGHT
  const plotWidth = plotRight - MARGIN.left
  const band = plotWidth / Math.max(1, count)
  const center = (i: number) => MARGIN.left + band * (i + 0.5)

  const body: string[] = [lg.svg, yAxis(ticks, y, plotRight, model.unit)]
  const zero = y(Math.max(tMin, Math.min(0, tMax)))

  if (model.type === 'bar') body.push(bars(model, stacked, band, center, y, zero))
  else body.push(lines(model, stacked, center, y, zero))

  body.push(xLabels(labels, center, plotBottom + 18))
  if (model.xName) body.push(`<text x="${plotRight}" y="${plotBottom + 34}" font-size="11" text-anchor="end" fill="${CHART_THEME.muted}">${escapeXml(clip(model.xName, 20))}</text>`)
  return wrap(CHART_WIDTH, height, ariaLabel(model), body.join(''))
}

/** 先だけ角を丸めた棒（根元は軸に付ける）。高さが小さいときは丸めを縮める。 */
function barPath(x: number, w: number, from: number, to: number, round: boolean): string {
  const up = to < from
  const h = Math.abs(to - from)
  const r = round ? Math.min(4, w / 2, h) : 0
  const tip = to
  if (r === 0) return `M${n(x)} ${n(from)}V${n(tip)}H${n(x + w)}V${n(from)}Z`
  const d = up ? r : -r
  return `M${n(x)} ${n(from)}V${n(tip + d)}Q${n(x)} ${n(tip)} ${n(x + r)} ${n(tip)}H${n(x + w - r)}Q${n(x + w)} ${n(tip)} ${n(x + w)} ${n(tip + d)}V${n(from)}Z`
}

function bars(model: ChartModel, stacked: boolean, band: number, center: (i: number) => number, y: (v: number) => number, zero: number): string {
  const { series, labels } = model
  const parts: string[] = []
  const k = stacked ? 1 : series.length
  const groupWidth = Math.min(band * 0.75, 56 * k)
  const barWidth = Math.max(1, (groupWidth - (k - 1) * 2) / k)
  labels.forEach((label, i) => {
    let pos = 0
    let neg = 0
    series.forEach((s, j) => {
      const v = s.values[i]
      if (v === null || v === undefined || v === 0) return
      const color = CHART_PALETTE[j % CHART_PALETTE.length]
      let x: number
      let from: number
      let to: number
      let round = true
      if (stacked) {
        x = center(i) - barWidth / 2
        const base = v >= 0 ? pos : neg
        from = y(base)
        to = y(base + v)
        if (v >= 0) pos += v
        else neg += v
        // 積んだ棒は一番外の段だけ丸める
        round = series.slice(j + 1).every((other) => {
          const ov = other.values[i]
          return ov === null || ov === undefined || ov === 0 || Math.sign(ov) !== Math.sign(v)
        })
      } else {
        x = center(i) - groupWidth / 2 + j * (barWidth + 2)
        from = zero
        to = y(v)
      }
      // 積んだ段の間は紙の色で 2px 空ける（色の境目を見分けやすく）
      const stroke = stacked ? ` stroke="${CHART_THEME.surface}" stroke-width="1"` : ''
      parts.push(`<path d="${barPath(x, barWidth, from, to, round)}" fill="${color}"${stroke}>${tip([label, `${s.name}: ${formatValue(v, model.unit)}`])}</path>`)
    })
  })
  return parts.join('')
}

function lines(model: ChartModel, stacked: boolean, center: (i: number) => number, y: (v: number) => number, zero: number): string {
  const { series, labels } = model
  const parts: string[] = []
  const markers = labels.length <= 40
  const base = labels.map(() => 0)
  series.forEach((s, j) => {
    const color = CHART_PALETTE[j % CHART_PALETTE.length]
    // 欠けた点で線を切る
    const runs: { i: number; v: number; lower: number }[][] = []
    let run: { i: number; v: number; lower: number }[] = []
    s.values.forEach((v, i) => {
      if (v === null || v === undefined) {
        if (run.length > 0) runs.push(run)
        run = []
        return
      }
      const lower = stacked ? base[i]! : 0
      run.push({ i, v: stacked ? lower + v : v, lower })
      if (stacked) base[i] = lower + v
    })
    if (run.length > 0) runs.push(run)
    for (const r of runs) {
      const line = r.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${n(center(p.i))} ${n(y(p.v))}`).join('')
      if (model.type === 'area') {
        const lower = stacked
          ? r
              .slice()
              .reverse()
              .map((p) => `L${n(center(p.i))} ${n(y(p.lower))}`)
              .join('')
          : `L${n(center(r[r.length - 1]!.i))} ${n(zero)}L${n(center(r[0]!.i))} ${n(zero)}`
        parts.push(`<path d="${line}${lower}Z" fill="${color}" fill-opacity="${stacked ? 0.55 : 0.18}"/>`)
      }
      parts.push(`<path d="${line}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`)
    }
    s.values.forEach((v, i) => {
      if (v === null || v === undefined) return
      const cy = stacked ? runs.flat().find((p) => p.i === i)!.v : v
      // 点は小さく描き、押し当てる範囲（透明の円）は大きく取る
      const dot = markers ? `<circle cx="${n(center(i))}" cy="${n(y(cy))}" r="3.5" fill="${color}" stroke="${CHART_THEME.surface}" stroke-width="1.5"/>` : ''
      parts.push(`<g>${dot}<circle cx="${n(center(i))}" cy="${n(y(cy))}" r="9" fill="transparent">${tip([labels[i], `${s.name}: ${formatValue(v, model.unit)}`])}</circle></g>`)
    })
  })
  return parts.join('')
}

// --- 散布図 ---------------------------------------------------------------------------

function scatterChart(model: ChartModel): ChartSvg {
  const { series, xs, labels } = model
  const lg = legend(
    series.map((s) => s.name),
    MARGIN.top,
    CHART_WIDTH,
  )
  const top = MARGIN.top + lg.rows * LEGEND_ROW + (lg.rows > 0 ? 8 : 0)
  const plotRight = CHART_WIDTH - MARGIN.right
  const plotBottom = top + PLOT_HEIGHT
  const height = plotBottom + MARGIN.bottom
  const xsOk = xs.filter((v): v is number => v !== null)
  const ysOk = series.flatMap((s) => s.values.filter((v): v is number => v !== null))
  const xt = niceTicks(Math.min(...xsOk, Infinity) === Infinity ? 0 : Math.min(...xsOk), xsOk.length ? Math.max(...xsOk) : 1)
  const yt = niceTicks(ysOk.length ? Math.min(...ysOk) : 0, ysOk.length ? Math.max(...ysOk) : 1)
  const x = (v: number) => MARGIN.left + ((v - xt[0]!) / (xt[xt.length - 1]! - xt[0]! || 1)) * (plotRight - MARGIN.left)
  const y = (v: number) => plotBottom - ((v - yt[0]!) / (yt[yt.length - 1]! - yt[0]! || 1)) * PLOT_HEIGHT
  const body: string[] = [lg.svg, yAxis(yt, y, plotRight, model.unit)]
  body.push(xt.map((t) => `<text x="${n(x(t))}" y="${plotBottom + 18}" font-size="11" text-anchor="middle" fill="${CHART_THEME.muted}">${escapeXml(formatTick(t))}</text>`).join(''))
  if (model.xName) body.push(`<text x="${plotRight}" y="${plotBottom + 34}" font-size="11" text-anchor="end" fill="${CHART_THEME.muted}">${escapeXml(clip(model.xName, 20))}</text>`)
  series.forEach((s, j) => {
    const color = CHART_PALETTE[j]
    s.values.forEach((v, i) => {
      const xv = xs[i]
      if (v === null || v === undefined || xv === null || xv === undefined) return
      body.push(
        `<circle cx="${n(x(xv))}" cy="${n(y(v))}" r="4" fill="${color}" fill-opacity="0.8" stroke="${CHART_THEME.surface}" stroke-width="1.5">${tip([labels[i] !== String(xv) ? labels[i] : undefined, `${model.xName}: ${formatValue(xv)}`, `${s.name}: ${formatValue(v, model.unit)}`])}</circle>`,
      )
    })
  })
  return wrap(CHART_WIDTH, height, ariaLabel(model), body.join(''))
}

// --- 円 ------------------------------------------------------------------------------

/** 円の区分。8 区分を超えたら小さい方から「その他」にまとめる（色を巡回させない）。 */
export function pieSlices(model: ChartModel): { label: string; value: number }[] {
  const s = model.series[0]
  if (!s) return []
  const slices = model.labels
    .map((label, i) => ({ label, value: s.values[i] ?? 0 }))
    .filter((x) => x.value > 0)
  if (slices.length <= CHART_PALETTE.length) return slices
  const keep = slices
    .slice()
    .sort((a, b) => b.value - a.value)
    .slice(0, CHART_PALETTE.length - 1)
  const kept = new Set(keep)
  const rest = slices.filter((x) => !kept.has(x)).reduce((sum, x) => sum + x.value, 0)
  return [...slices.filter((x) => kept.has(x)), { label: 'その他', value: rest }]
}

function pieChart(model: ChartModel): ChartSvg {
  const slices = pieSlices(model)
  const total = slices.reduce((sum, x) => sum + x.value, 0)
  const height = 280
  const cx = 150
  const cy = height / 2
  const r = 110
  const body: string[] = []
  let angle = -Math.PI / 2
  slices.forEach((slice, i) => {
    const share = total === 0 ? 0 : slice.value / total
    const end = angle + share * Math.PI * 2
    const color = CHART_PALETTE[i % CHART_PALETTE.length]
    const label = `${slice.label}: ${formatValue(slice.value, model.unit)}（${(share * 100).toFixed(1)}%）`
    if (slices.length === 1) body.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}">${tip([label])}</circle>`)
    else {
      const large = end - angle > Math.PI ? 1 : 0
      const p = (a: number) => `${n(cx + r * Math.cos(a))} ${n(cy + r * Math.sin(a))}`
      body.push(`<path d="M${cx} ${cy}L${p(angle)}A${r} ${r} 0 ${large} 1 ${p(end)}Z" fill="${color}" stroke="${CHART_THEME.surface}" stroke-width="2">${tip([label])}</path>`)
    }
    angle = end
  })
  // 凡例に名前と割合を並べる（色だけで区分を見分けさせない）
  const rowHeight = Math.min(26, (height - 24) / Math.max(1, slices.length))
  const startY = cy - (rowHeight * slices.length) / 2
  slices.forEach((slice, i) => {
    const share = total === 0 ? 0 : (slice.value / total) * 100
    const ty = startY + i * rowHeight
    body.push(`<rect x="300" y="${n(ty + 3)}" width="12" height="12" rx="3" fill="${CHART_PALETTE[i % CHART_PALETTE.length]}"/>`)
    body.push(`<text x="320" y="${n(ty + 13)}" font-size="12" fill="${CHART_THEME.ink}">${escapeXml(clip(slice.label, 16))}</text>`)
    body.push(`<text x="${CHART_WIDTH - MARGIN.right}" y="${n(ty + 13)}" font-size="12" text-anchor="end" fill="${CHART_THEME.muted}">${escapeXml(`${formatValue(slice.value, model.unit)}・${share.toFixed(1)}%`)}</text>`)
  })
  return wrap(CHART_WIDTH, height, ariaLabel(model), body.join(''))
}
