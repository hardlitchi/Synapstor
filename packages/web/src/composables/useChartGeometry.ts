/**
 * =============================================================================
 * Chart Geometry Engine (useChartGeometry)
 * =============================================================================
 * - Heckbert の "Nice Numbers" Y軸目盛りアルゴリズム
 * - Offscreen Canvas による X軸ラベル重なり検出と傾斜・間引き
 * - OKLCH 動的カラーパレット生成 (Vellum トークン調和)
 * - Bar / Line / Pie / Doughnut / Area グラフ幾何パス計算
 */

// vellum frontend/src/composables/useChartGeometry.ts からコピー（VELLUM.md）。純粋な計算だけで依存はない。
import type { ParsedSeries } from './useChartData'

export interface AxisTicks {
  ticks: number[]
  min: number
  max: number
  zeroY: number // 0 の Yピクセル位置 (0〜plotHeight)
}

export interface XAxisLayout {
  step: number // 間引き間隔 (1なら全件表示)
  rotate: number // 回転角 (0 または -45)
  maxCharLength: number // ラベル最大文字長
}

export interface PieSlice {
  name: string
  value: number
  percentage: number
  color: string
  pathD: string
  labelX: number
  labelY: number
}

/**
 * Heckbert の Nice Numbers アルゴリズム
 */
export function niceNum(val: number, round: boolean): number {
  if (val === 0) return 0
  const exponent = Math.floor(Math.log10(Math.abs(val)))
  const fraction = Math.abs(val) / Math.pow(10, exponent)
  let niceFraction: number

  if (round) {
    if (fraction < 1.5) niceFraction = 1
    else if (fraction < 3) niceFraction = 2
    else if (fraction < 7) niceFraction = 5
    else niceFraction = 10
  } else {
    if (fraction <= 1) niceFraction = 1
    else if (fraction <= 2) niceFraction = 2
    else if (fraction <= 5) niceFraction = 5
    else niceFraction = 10
  }

  return Math.sign(val) * niceFraction * Math.pow(10, exponent)
}

/**
 * Y軸の「キリが良い」目盛りと 0 位置の算定
 */
export function calculateNiceTicks(
  rawMin: number,
  rawMax: number,
  plotHeight: number,
  maxTicks = 5,
): AxisTicks {
  let yMin = rawMin
  let yMax = rawMax

  // 単一値または 0 差分のフォールバック
  if (yMin === yMax) {
    yMin = yMin < 0 ? yMin * 1.5 : 0
    yMax = yMax > 0 ? yMax * 1.5 : 10
  }

  // 常に 0 を含むように包含
  if (yMin > 0) yMin = 0
  if (yMax < 0) yMax = 0

  const range = niceNum(yMax - yMin, false)
  const tickSpacing = niceNum(range / (maxTicks - 1), true) || 1
  const niceMin = Math.floor(yMin / tickSpacing) * tickSpacing
  const niceMax = Math.ceil(yMax / tickSpacing) * tickSpacing

  const ticks: number[] = []
  const totalRange = niceMax - niceMin || 1

  for (let val = niceMin; val <= niceMax + tickSpacing * 0.5; val += tickSpacing) {
    ticks.push(Number(val.toFixed(8)))
  }

  // 0 の Y ピクセル計算 (下端からの距離)
  const zeroRatio = (0 - niceMin) / totalRange
  const zeroY = plotHeight * (1 - zeroRatio)

  return { ticks, min: niceMin, max: niceMax, zeroY }
}

/**
 * Canvas 2D による X 軸ラベルレイアウト試算
 */
let offscreenCanvas: HTMLCanvasElement | null = null
let offscreenCtx: CanvasRenderingContext2D | null = null

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof window === 'undefined') return null
  if (!offscreenCanvas) {
    offscreenCanvas = document.createElement('canvas')
    offscreenCtx = offscreenCanvas.getContext('2d')
  }
  if (offscreenCtx) {
    offscreenCtx.font = '11px "IBM Plex Sans", system-ui, sans-serif'
  }
  return offscreenCtx
}

export function calculateXAxisLayout(
  categories: string[],
  availableWidth: number,
): XAxisLayout {
  const count = categories.length
  if (count === 0) return { step: 1, rotate: 0, maxCharLength: 10 }

  const slotWidth = availableWidth / count
  const ctx = getMeasureContext()

  let maxTextWidth = 0
  let maxCharLen = 0

  for (const cat of categories) {
    const str = String(cat)
    if (str.length > maxCharLen) maxCharLen = str.length
    if (ctx) {
      const w = ctx.measureText(str).width
      if (w > maxTextWidth) maxTextWidth = w
    } else {
      // フォールバック概算
      const w = str.length * 7.5
      if (w > maxTextWidth) maxTextWidth = w
    }
  }

  // 1. 水平表示で重ならないか
  if (maxTextWidth + 8 <= slotWidth) {
    return { step: 1, rotate: 0, maxCharLength: maxCharLen }
  }

  // 2. 45度傾斜で収まるか (対角斜め幅)
  const rotatedWidth = maxTextWidth * 0.707 // cos(45deg)
  if (rotatedWidth + 6 <= slotWidth) {
    return { step: 1, rotate: -45, maxCharLength: maxCharLen }
  }

  // 3. 重なる場合は間引き (Decimation) を計算
  const step = Math.ceil(rotatedWidth / (slotWidth || 1))
  return { step: Math.max(1, step), rotate: -45, maxCharLength: maxCharLen }
}

/**
 * Vellum OKLCH 動的パレットの生成 (Vellum の色合いに調和する OKLCH 暖色〜中間色相パレット)
 */
export function generateVellumPalette(seriesCount: number, customColors?: string[]): string[] {
  if (customColors && customColors.length >= seriesCount) {
    return customColors
  }

  // Vellum デフォルトカラー (var(--color-accent) に準拠する暖色メイン)
  const basePalette = [
    'oklch(62% 0.095 72)', // Vellum Gold / Accent
    'oklch(58% 0.12 145)', // Sage Emerald
    'oklch(60% 0.11 230)', // Muted Ocean
    'oklch(55% 0.13 25)',  // Warm Clay / Rubric
    'oklch(63% 0.10 300)', // Muted Plum
    'oklch(64% 0.11 100)', // Warm Olive
  ]

  if (seriesCount <= basePalette.length) {
    return basePalette.slice(0, seriesCount)
  }

  const result = [...basePalette]
  for (let i = basePalette.length; i < seriesCount; i++) {
    const hue = (72 + i * 53) % 360
    result.push(`oklch(62% 0.10 ${hue})`)
  }
  return result
}

/**
 * Pie / Doughnut の扇形スライス計算
 */
export function calculatePieSlices(
  series: ParsedSeries,
  categories: string[],
  colors: string[],
  innerRadiusRatio = 0, // Doughnut なら 0.55 など
): PieSlice[] {
  const values = series.values.map((v) => Math.max(0, v ?? 0))
  const total = values.reduce((sum, v) => sum + v, 0) || 1

  const slices: PieSlice[] = []
  let currentAngle = -Math.PI / 2 // 真上 (12時方向) から開始

  const cx = 150
  const cy = 150
  const outerR = 120
  const innerR = outerR * innerRadiusRatio

  values.forEach((val, idx) => {
    const pct = val / total
    const angle = pct * Math.PI * 2
    const startAngle = currentAngle
    const endAngle = currentAngle + angle
    currentAngle = endAngle

    const name = categories[idx] || `Item ${idx + 1}`
    const color = colors[idx % colors.length]

    // SVG arc パス計算
    const x1 = cx + outerR * Math.cos(startAngle)
    const y1 = cy + outerR * Math.sin(startAngle)
    const x2 = cx + outerR * Math.cos(endAngle)
    const y2 = cy + outerR * Math.sin(endAngle)

    const largeArcFlag = angle > Math.PI ? 1 : 0

    let pathD = ''
    if (innerR > 0) {
      const ix1 = cx + innerR * Math.cos(endAngle)
      const iy1 = cy + innerR * Math.sin(endAngle)
      const ix2 = cx + innerR * Math.cos(startAngle)
      const iy2 = cy + innerR * Math.sin(startAngle)

      pathD = `M ${x1} ${y1} A ${outerR} ${outerR} 0 ${largeArcFlag} 1 ${x2} ${y2} L ${ix1} ${iy1} A ${innerR} ${innerR} 0 ${largeArcFlag} 0 ${ix2} ${iy2} Z`
    } else {
      pathD = `M ${cx} ${cy} L ${x1} ${y1} A ${outerR} ${outerR} 0 ${largeArcFlag} 1 ${x2} ${y2} Z`
    }

    // ラベル位置 (扇形の中心角の方向)
    const midAngle = startAngle + angle / 2
    const labelR = innerR > 0 ? (outerR + innerR) / 2 : outerR * 0.65
    const labelX = cx + labelR * Math.cos(midAngle)
    const labelY = cy + labelR * Math.sin(midAngle)

    slices.push({
      name,
      value: val,
      percentage: Number((pct * 100).toFixed(1)),
      color,
      pathD,
      labelX,
      labelY,
    })
  })

  return slices
}
