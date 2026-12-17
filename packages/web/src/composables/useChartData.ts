/**
 * =============================================================================
 * Chart Data Engine (useChartData)
 * =============================================================================
 * - RFC 4180 準拠の CSV / TSV / JSON パース
 * - Vault Jail パス検証 (保管庫ルート外へのトラバーサル遮断)
 * - 数値クレンジング & 欠損値 (N/A / null) 補完
 * - LTTB (Largest-Triangle-Three-Buckets) ダウンサンプリング
 */

// vellum frontend/src/composables/useChartData.ts からコピー（VELLUM.md）。
// vellum では usePath と chartPlugin に依存していたため、使う 2 つ（resolvePath と
// ChartPluginParams）だけをこのファイルに写して、他の部品から切り離した。
// 描画部品（ChartBlock.vue）はストアと YAML 解析に強く結びついているので持ってきていない。
// M2 で markdown-core の chart fence と一緒に部品を作るとき、この関数群をそのまま使う。

/** ```chart の中身（YAML）を読んだもの。vellum plugins/builtin/chartPlugin.ts と同じ形。 */
export interface ChartPluginParams {
  type?: 'bar' | 'line' | 'pie' | 'doughnut' | 'area'
  src?: string
  data?: string
  format?: 'csv' | 'tsv' | 'json' | 'auto'
  x?: string | number
  y?: string | number | (string | number)[]
  title?: string
  xTitle?: string
  yTitle?: string
  unit?: string
  theme?: string
  stacked?: boolean
  legend?: boolean
  aspectRatio?: string
  maxPoints?: number
  interpolateNulls?: boolean
  colors?: string[]
  rawCode?: string
}

/** 相対パスを、基準の文書のフォルダから解決する（vellum composables/usePath.ts）。 */
function resolvePath(from: string, rel: string): string | null {
  if (!rel || /^[a-z]+:/i.test(rel)) return null
  const dir = String(from ?? '').split('/').slice(0, -1)
  for (const seg of rel.split('/')) {
    if (seg === '.' || seg === '') continue
    if (seg === '..') dir.pop()
    else dir.push(seg)
  }
  return dir.join('/')
}

export interface ParsedSeries {
  name: string
  values: (number | null)[]
}

export interface ChartDataResult {
  categories: string[]
  series: ParsedSeries[]
  error?: string
  isDownsampled?: boolean
  originalPointCount?: number
}

/**
 * 保管庫ルート脱出（Path Traversal）を検知する Jail チェック
 */
export function validateVaultPath(fromPath: string, relPath: string): { valid: boolean; resolvedPath: string | null; reason?: string } {
  if (!relPath || typeof relPath !== 'string') {
    return { valid: false, resolvedPath: null, reason: 'データソースの参照パスが空です' }
  }

  const trimmed = relPath.trim()

  // 外部 URL / スキーム / 絶対パスの遮断
  if (/^[a-z]+:/i.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return { valid: false, resolvedPath: null, reason: '保管庫外の絶対パスまたは外部URLの参照は禁止されています' }
  }

  // ディレクトリ・トラバーサル構造の検知
  const normalized = trimmed.replace(/\\/g, '/')
  const segments = normalized.split('/')
  const fromDir = (fromPath || '').split('/').slice(0, -1).filter(Boolean)

  let currentDepth = fromDir.length
  for (const seg of segments) {
    if (seg === '..') {
      currentDepth--
      if (currentDepth < 0) {
        return { valid: false, resolvedPath: null, reason: '保管庫ルートディレクトリ外を参照するパス指定は許可されていません' }
      }
    } else if (seg !== '' && seg !== '.') {
      currentDepth++
    }
  }

  const resolved = resolvePath(fromPath, trimmed)
  if (!resolved) {
    return { valid: false, resolvedPath: null, reason: 'パスの解決に失敗しました' }
  }

  return { valid: true, resolvedPath: resolved }
}

/**
 * RFC 4180 準拠の CSV / TSV パーサー
 */
export function parseRfc4180(text: string, delimiter?: string): string[][] {
  if (!text) return []

  const result: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  // デリミタ自動判定
  const sep = delimiter || (text.includes('\t') && !text.includes(',') ? '\t' : ',')

  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    const nextChar = text[i + 1]

    if (inQuotes) {
      if (char === '"' && nextChar === '"') {
        field += '"'
        i++ // エスケープされた引用符
      } else if (char === '"') {
        inQuotes = false
      } else {
        field += char
      }
    } else {
      if (char === '"') {
        inQuotes = true
      } else if (char === sep) {
        row.push(field.trim())
        field = ''
      } else if (char === '\r' || char === '\n') {
        if (char === '\r' && nextChar === '\n') i++
        row.push(field.trim())
        if (row.some((f) => f.length > 0)) result.push(row)
        row = []
        field = ''
      } else {
        field += char
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.trim())
    if (row.some((f) => f.length > 0)) result.push(row)
  }
  return result
}

/**
 * 文字列からカンマや通貨記号を除去して数値へ変換（欠損値は null）
 */
export function cleanNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null
  if (typeof val === 'number') return isNaN(val) ? null : val

  const str = String(val).trim()
  if (!str || str === 'N/A' || str === 'null' || str === 'undefined' || str === '-' || str === 'NaN') {
    return null
  }

  // 通貨記号・カンマ・パーセントなどの除去 ($1,234.56% -> 1234.56)
  const cleaned = str.replace(/[$,￥%]/g, '').replace(/,/g, '')
  const num = parseFloat(cleaned)
  return isNaN(num) ? null : num
}

/**
 * 欠損値 (null) の補完処理
 */
export function interpolateNulls(values: (number | null)[]): (number | null)[] {
  const result = [...values]
  const len = result.length

  for (let i = 0; i < len; i++) {
    if (result[i] === null) {
      // 左側の有効値を探す
      let leftIdx = i - 1
      while (leftIdx >= 0 && result[leftIdx] === null) leftIdx--

      // 右側の有効値を探す
      let rightIdx = i + 1
      while (rightIdx < len && result[rightIdx] === null) rightIdx++

      if (leftIdx >= 0 && rightIdx < len) {
        const y0 = result[leftIdx]!
        const y1 = result[rightIdx]!
        const fraction = (i - leftIdx) / (rightIdx - leftIdx)
        result[i] = Number((y0 + (y1 - y0) * fraction).toFixed(6))
      }
    }
  }
  return result
}

/**
 * LTTB (Largest-Triangle-Three-Buckets) ダウンサンプリング
 */
export function downsampleLTTB(
  categories: string[],
  seriesList: ParsedSeries[],
  threshold: number,
): { categories: string[]; series: ParsedSeries[]; isDownsampled: boolean } {
  const len = categories.length
  if (threshold >= len || threshold <= 3 || seriesList.length === 0) {
    return { categories, series: seriesList, isDownsampled: false }
  }

  // 最初と最後のインデックスを保持し、メインの指標 (最初のシリーズ) でバケット決定
  const mainValues = seriesList[0].values
  const sampledIndices: number[] = [0]

  const bucketSize = (len - 2) / (threshold - 2)
  let a = 0

  for (let i = 0; i < threshold - 2; i++) {
    let avgX = 0
    let avgY = 0
    const avgRangeStart = Math.floor((i + 1) * bucketSize) + 1
    const avgRangeEnd = Math.min(Math.floor((i + 2) * bucketSize) + 1, len)
    const avgRangeLength = avgRangeEnd - avgRangeStart

    for (let j = avgRangeStart; j < avgRangeEnd; j++) {
      avgX += j
      avgY += mainValues[j] ?? 0
    }
    avgX /= avgRangeLength
    avgY /= avgRangeLength

    const rangeOffs = Math.floor(i * bucketSize) + 1
    const rangeTo = Math.min(Math.floor((i + 1) * bucketSize) + 1, len)

    const pointAX = a
    const pointAY = mainValues[a] ?? 0

    let maxArea = -1
    let maxAreaPointIdx = rangeOffs

    for (let j = rangeOffs; j < rangeTo; j++) {
      const pointY = mainValues[j] ?? 0
      const area = Math.abs((pointAX - avgX) * (pointY - pointAY) - (pointAX - j) * (avgY - pointAY)) * 0.5
      if (area > maxArea) {
        maxArea = area
        maxAreaPointIdx = j
      }
    }

    sampledIndices.push(maxAreaPointIdx)
    a = maxAreaPointIdx
  }

  sampledIndices.push(len - 1)

  // 抽出されたインデックスで再構成
  const newCategories = sampledIndices.map((idx) => categories[idx])
  const newSeries = seriesList.map((s) => ({
    name: s.name,
    values: sampledIndices.map((idx) => s.values[idx]),
  }))

  return { categories: newCategories, series: newSeries, isDownsampled: true }
}

/**
 * 生テキストまたは JSON から Chart データを解析・標準化
 */
export function parseChartData(rawText: string, params: ChartPluginParams): ChartDataResult {
  if (!rawText || !rawText.trim()) {
    return { categories: [], series: [], error: 'データが空です' }
  }

  const trimmed = rawText.trim()
  let categories: string[] = []
  let seriesList: ParsedSeries[] = []

  try {
    // 1. JSON 形式の判定
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      const parsedJson = JSON.parse(trimmed)
      const dataArray = Array.isArray(parsedJson) ? parsedJson : [parsedJson]

      if (dataArray.length === 0) {
        return { categories: [], series: [], error: 'JSONデータが空です' }
      }

      // X軸のキー判定
      const firstRow = dataArray[0]
      const keys = Object.keys(firstRow)
      const xKey = typeof params.x === 'string' && params.x ? params.x : keys[0]

      // Y軸のキー列
      let yKeys: string[] = []
      if (Array.isArray(params.y)) {
        yKeys = params.y.map(String)
      } else if (params.y) {
        yKeys = [String(params.y)]
      } else {
        yKeys = keys.filter((k) => k !== xKey)
      }

      categories = dataArray.map((row, idx) => String(row[xKey] ?? `Point ${idx + 1}`))

      seriesList = yKeys.map((yKey) => ({
        name: yKey,
        values: dataArray.map((row) => cleanNumber(row[yKey])),
      }))
    } else {
      // 2. CSV / TSV 形式
      const delimiter = params.format === 'tsv' ? '\t' : params.format === 'csv' ? ',' : undefined
      const rows = parseRfc4180(trimmed, delimiter)

      if (rows.length === 0) {
        return { categories: [], series: [], error: 'CSV/TSVデータが空です' }
      }

      // 先頭行をヘッダーとして扱うか判定
      const header = rows[0]
      const hasHeader = header.some((cell) => isNaN(Number(cell.replace(/,/g, ''))))
      const dataRows = hasHeader ? rows.slice(1) : rows

      const xColIdx = typeof params.x === 'number' ? params.x : 0

      // Y軸の列指定
      let yIndices: number[] = []
      let yNames: string[] = []

      if (Array.isArray(params.y)) {
        params.y.forEach((yVal) => {
          if (typeof yVal === 'number') {
            yIndices.push(yVal)
            yNames.push(hasHeader && header[yVal] ? header[yVal] : `Column ${yVal + 1}`)
          } else {
            const idx = header.indexOf(yVal)
            if (idx !== -1) {
              yIndices.push(idx)
              yNames.push(yVal)
            }
          }
        })
      } else if (params.y !== undefined) {
        const yVal = params.y
        if (typeof yVal === 'number') {
          yIndices.push(yVal)
          yNames.push(hasHeader && header[yVal] ? header[yVal] : `Column ${yVal + 1}`)
        } else {
          const idx = header.indexOf(yVal)
          if (idx !== -1) {
            yIndices.push(idx)
            yNames.push(yVal)
          }
        }
      }

      // 自動選択（X軸以外の列）
      if (yIndices.length === 0) {
        const totalCols = header.length
        for (let c = 0; c < totalCols; c++) {
          if (c !== xColIdx) {
            yIndices.push(c)
            yNames.push(hasHeader ? header[c] : `Series ${c}`)
          }
        }
      }

      categories = dataRows.map((r, i) => r[xColIdx] || `Row ${i + 1}`)
      seriesList = yIndices.map((colIdx, sIdx) => ({
        name: yNames[sIdx] || `Series ${sIdx + 1}`,
        values: dataRows.map((r) => cleanNumber(r[colIdx])),
      }))
    }

    // 補完オプション
    if (params.interpolateNulls) {
      seriesList = seriesList.map((s) => ({
        ...s,
        values: interpolateNulls(s.values),
      }))
    }

    // LTTB ダウンサンプリング判定
    const maxPts = params.maxPoints || 1000
    const originalCount = categories.length
    const downsampled = downsampleLTTB(categories, seriesList, maxPts)

    return {
      categories: downsampled.categories,
      series: downsampled.series,
      isDownsampled: downsampled.isDownsampled,
      originalPointCount: originalCount,
    }
  } catch (err: any) {
    return {
      categories: [],
      series: [],
      error: `データ解析エラー: ${err.message || 'フォーマットが不正です'}`,
    }
  }
}
