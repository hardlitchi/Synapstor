import type { SparseVector } from './lexical.js'

/**
 * ベクトルの計算（依存なし）。数千件 × 1024 次元までを、メモリ上の総当たりで扱う前提（sqlite-vec を足さない）。
 *
 * 字面の測り方（lexical）は疎、埋め込み API（semantic）は密なので、同じ操作を 2 つの形で持つ。
 * 総当たりの組の計算は「片方を密に広げて、もう片方の非ゼロだけ掛ける」ので、疎なら次元数でなく非ゼロの数で済む。
 */
export interface VectorSet {
  readonly count: number
  readonly dims: number
  /** i 番を密に広げて out へ（out は dims の長さ）。 */
  denseOf(i: number, out: Float32Array): void
  /** 密な query と j 番の内積。 */
  dot(query: Float32Array, j: number): number
  /** out += scale × (j 番) */
  addScaled(j: number, scale: number, out: Float64Array): void
}

export class DenseVectorSet implements VectorSet {
  readonly dims: number
  constructor(private readonly vectors: readonly Float32Array[], dims: number) {
    this.dims = dims
  }
  get count(): number {
    return this.vectors.length
  }
  denseOf(i: number, out: Float32Array): void {
    out.set(this.vectors[i]!)
  }
  dot(query: Float32Array, j: number): number {
    const v = this.vectors[j]!
    let sum = 0
    for (let k = 0; k < v.length; k++) sum += query[k]! * v[k]!
    return sum
  }
  addScaled(j: number, scale: number, out: Float64Array): void {
    const v = this.vectors[j]!
    for (let k = 0; k < v.length; k++) out[k]! += scale * v[k]!
  }
}

export class SparseVectorSet implements VectorSet {
  constructor(
    private readonly vectors: readonly SparseVector[],
    readonly dims: number,
  ) {}
  get count(): number {
    return this.vectors.length
  }
  denseOf(i: number, out: Float32Array): void {
    out.fill(0)
    const v = this.vectors[i]!
    for (let k = 0; k < v.index.length; k++) out[v.index[k]!] = v.value[k]!
  }
  dot(query: Float32Array, j: number): number {
    const v = this.vectors[j]!
    let sum = 0
    for (let k = 0; k < v.index.length; k++) sum += query[v.index[k]!]! * v.value[k]!
    return sum
  }
  addScaled(j: number, scale: number, out: Float64Array): void {
    const v = this.vectors[j]!
    for (let k = 0; k < v.index.length; k++) out[v.index[k]!]! += scale * v.value[k]!
  }
}

export function normalizeDense(vector: Float32Array): Float32Array {
  let sum = 0
  for (const value of vector) sum += value * value
  const norm = Math.sqrt(sum)
  if (norm === 0) return vector
  const out = new Float32Array(vector.length)
  for (let k = 0; k < vector.length; k++) out[k] = vector[k]! / norm
  return out
}

/**
 * 字面のベクトルに IDF を掛けて正規化する。df は「その次元が 0 でないノードの数」。
 * どのノードにもある語（「について」「the」）の次元が軽くなり、話題を表す語で近さが決まる。
 */
export function applyIdf(vectors: readonly SparseVector[], dims: number): SparseVector[] {
  const df = new Uint32Array(dims)
  for (const v of vectors) for (const index of v.index) df[index]!++
  const n = vectors.length
  const idf = new Float32Array(dims)
  for (let k = 0; k < dims; k++) idf[k] = Math.log((n + 1) / (df[k]! + 1)) + 1
  return vectors.map((v) => {
    const value = new Float32Array(v.value.length)
    let sum = 0
    for (let k = 0; k < v.index.length; k++) {
      value[k] = v.value[k]! * idf[v.index[k]!]!
      sum += value[k]! * value[k]!
    }
    const norm = Math.sqrt(sum) || 1
    for (let k = 0; k < value.length; k++) value[k]! /= norm
    return { index: v.index, value }
  })
}

// --- 総当たりの近傍 ---------------------------------------------------------------------

export interface Neighbor {
  j: number
  score: number
}

export interface AllPairs {
  /** 各点の近い順の上位 k 件。 */
  neighbors: Neighbor[][]
  /** 全組の類似度の分位点を引く（0〜1）。組が少ないときは null。 */
  quantile(q: number): number | null
}

const HISTOGRAM_BINS = 2000

/**
 * 全組の内積を 1 回ずつ計算し、各点の上位 k と、全組の分布（ヒストグラム）を作る。O(N² × 非ゼロ数)。
 * 分布を取るのは、重複の閾値を測り方ごとの分位点で決めるため（モデルによってコサインの目盛りがまるで違う）。
 */
export function allPairs(set: VectorSet, k: number): AllPairs {
  const n = set.count
  const neighbors: Neighbor[][] = Array.from({ length: n }, () => [])
  const histogram = new Uint32Array(HISTOGRAM_BINS + 1)
  let pairs = 0
  const query = new Float32Array(set.dims)
  for (let i = 0; i < n; i++) {
    set.denseOf(i, query)
    for (let j = i + 1; j < n; j++) {
      const score = set.dot(query, j)
      pairs++
      histogram[Math.max(0, Math.min(HISTOGRAM_BINS, Math.round(((score + 1) / 2) * HISTOGRAM_BINS)))]!++
      pushTop(neighbors[i]!, { j, score }, k)
      pushTop(neighbors[j]!, { j: i, score }, k)
    }
  }
  return {
    neighbors,
    quantile(q) {
      if (pairs < 500) return null
      const target = q * pairs
      let seen = 0
      for (let bin = 0; bin <= HISTOGRAM_BINS; bin++) {
        seen += histogram[bin]!
        if (seen >= target) return (bin / HISTOGRAM_BINS) * 2 - 1
      }
      return 1
    },
  }
}

/** 1 点と全点。新しいノードの重複の確認（書き込みのたびに全組は回さない）。 */
export function nearestTo(set: VectorSet, query: Float32Array, k: number, skip: (j: number) => boolean = () => false): Neighbor[] {
  const top: Neighbor[] = []
  for (let j = 0; j < set.count; j++) {
    if (skip(j)) continue
    pushTop(top, { j, score: set.dot(query, j) }, k)
  }
  return top
}

function pushTop(list: Neighbor[], item: Neighbor, k: number): void {
  if (list.length >= k && item.score <= list[list.length - 1]!.score) return
  let position = list.length
  while (position > 0 && list[position - 1]!.score < item.score) position--
  list.splice(position, 0, item)
  if (list.length > k) list.pop()
}

// --- 主成分（PCA） ---------------------------------------------------------------------

/**
 * 中心化した点の主成分を、べき乗法と減衰（deflation）で components 本だけ取る。共分散行列（d×d）は作らない。
 * 初期ベクトルは決め打ち（乱数を使わない）にして、同じ入力なら同じ地図になるようにする。
 * 戻り値は各点の座標（components 列）。
 */
export function pcaCoordinates(set: VectorSet, components: number, iterations = 30): Float64Array[] {
  const n = set.count
  const d = set.dims
  const coords = Array.from({ length: n }, () => new Float64Array(components))
  if (n === 0) return coords
  const mean = new Float64Array(d)
  for (let i = 0; i < n; i++) set.addScaled(i, 1 / n, mean)
  const meanF = Float32Array.from(mean)
  const basis: Float64Array[] = []
  const v = new Float64Array(d)
  const vF = new Float32Array(d)
  const projections = new Float64Array(n)
  for (let c = 0; c < components; c++) {
    for (let k = 0; k < d; k++) v[k] = Math.sin((k + 1) * (c + 1.618)) + 0.01 * ((k * 7 + c) % 5)
    for (let step = 0; step < iterations; step++) {
      orthogonalize(v, basis)
      normalize64(v)
      vF.set(v)
      const meanDot = dotF(meanF, vF)
      // u = (X - 1μᵀ) v
      for (let i = 0; i < n; i++) projections[i] = set.dot(vF, i) - meanDot
      // v = (X - 1μᵀ)ᵀ u
      const next = new Float64Array(d)
      let sumU = 0
      for (let i = 0; i < n; i++) {
        set.addScaled(i, projections[i]!, next)
        sumU += projections[i]!
      }
      for (let k = 0; k < d; k++) v[k] = next[k]! - mean[k]! * sumU
    }
    orthogonalize(v, basis)
    normalize64(v)
    basis.push(Float64Array.from(v))
    vF.set(v)
    const meanDot = dotF(meanF, vF)
    for (let i = 0; i < n; i++) coords[i]![c] = set.dot(vF, i) - meanDot
  }
  return coords
}

function orthogonalize(v: Float64Array, basis: readonly Float64Array[]): void {
  for (const b of basis) {
    let dot = 0
    for (let k = 0; k < v.length; k++) dot += v[k]! * b[k]!
    for (let k = 0; k < v.length; k++) v[k]! -= dot * b[k]!
  }
}

function normalize64(v: Float64Array): void {
  let sum = 0
  for (const value of v) sum += value * value
  const norm = Math.sqrt(sum) || 1
  for (let k = 0; k < v.length; k++) v[k]! /= norm
}

function dotF(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let k = 0; k < a.length; k++) sum += a[k]! * b[k]!
  return sum
}

// --- 地図の配置 ---------------------------------------------------------------------

/**
 * PCA の座標から始めて、近傍（上位 k）どうしをばねで引き、全体を弱く押し離す（力学）。
 *
 * PCA だけだと、字面のベクトルは寄与率が低く 1 つの塊に見える。近傍のばねで「近いもの同士がまとまる」形にし、
 * 押し離しで重なりをほどく。乱数を使わないので、同じ入力なら同じ配置になる。
 * 点が多いときは O(N²) の押し離しを減らす（serve の CPU は compose で 1 個のため）。
 */
export function embedLayout(pca: readonly Float64Array[], neighbors: readonly Neighbor[][], dims: 2 | 3): Float64Array[] {
  const n = pca.length
  const pos = pca.map((p) => {
    const out = new Float64Array(3)
    out[0] = p[0] ?? 0
    out[1] = p[1] ?? 0
    out[2] = dims === 3 ? (p[2] ?? 0) : 0
    return out
  })
  if (n === 0) return pos
  scaleToUnit(pos)
  const iterations = n > 2000 ? 0 : n > 800 ? 40 : n > 300 ? 90 : 160
  const ideal = 1.6 / Math.sqrt(n)
  const springs: Array<[number, number, number]> = []
  const seen = new Set<string>()
  neighbors.forEach((list, i) => {
    for (const { j, score } of list.slice(0, 6)) {
      const key = i < j ? `${i}:${j}` : `${j}:${i}`
      if (seen.has(key)) continue
      seen.add(key)
      springs.push([i, j, Math.max(score, 0)])
    }
  })
  const delta = Array.from({ length: n }, () => new Float64Array(3))
  let temperature = 0.08
  for (let step = 0; step < iterations; step++) {
    for (const d of delta) d.fill(0)
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[i]![0]! - pos[j]![0]!
        let dy = pos[i]![1]! - pos[j]![1]!
        const dz = pos[i]![2]! - pos[j]![2]!
        let dist = Math.hypot(dx, dy, dz)
        if (dist < 1e-6) {
          dx = (((i * 7 + j * 13) % 11) - 5 || 1) * 1e-3
          dy = (((i * 5 + j * 3) % 7) - 3 || 1) * 1e-3
          dist = Math.hypot(dx, dy)
        }
        const scale = (ideal * ideal) / dist / dist
        const di = delta[i]!
        const dj = delta[j]!
        di[0]! += dx * scale
        di[1]! += dy * scale
        di[2]! += dz * scale
        dj[0]! -= dx * scale
        dj[1]! -= dy * scale
        dj[2]! -= dz * scale
      }
    }
    for (const [a, b, w] of springs) {
      const dx = pos[a]![0]! - pos[b]![0]!
      const dy = pos[a]![1]! - pos[b]![1]!
      const dz = pos[a]![2]! - pos[b]![2]!
      const dist = Math.max(Math.hypot(dx, dy, dz), 1e-6)
      const force = ((dist * dist) / ideal) * (0.3 + w)
      const parts = [dx, dy, dz]
      for (let c = 0; c < 3; c++) {
        const component = (parts[c]! / dist) * force
        delta[a]![c]! -= component
        delta[b]![c]! += component
      }
    }
    for (let i = 0; i < n; i++) {
      // 中心へ弱く引く（近傍の無い点が外へ流れ出ないように）
      for (let c = 0; c < 3; c++) delta[i]![c]! -= pos[i]![c]! * 0.5 * ideal
      if (dims === 2) delta[i]![2] = 0
      const length = Math.hypot(delta[i]![0]!, delta[i]![1]!, delta[i]![2]!)
      if (length === 0) continue
      const move = Math.min(length, temperature)
      for (let c = 0; c < 3; c++) pos[i]![c]! += (delta[i]![c]! / length) * move
    }
    temperature = Math.max(temperature * 0.97, 0.002)
  }
  scaleToUnit(pos)
  return pos
}

/** 重心を原点に、いちばん遠い点（の 95 パーセンタイル）が半径 1 に来るようそろえる。 */
function scaleToUnit(pos: Float64Array[]): void {
  const n = pos.length
  const center = new Float64Array(3)
  for (const p of pos) for (let c = 0; c < 3; c++) center[c]! += p[c]! / n
  const radii = pos.map((p) => Math.hypot(p[0]! - center[0]!, p[1]! - center[1]!, p[2]! - center[2]!)).sort((a, b) => a - b)
  const radius = radii[Math.floor((radii.length - 1) * 0.95)] || 1
  for (const p of pos) for (let c = 0; c < 3; c++) p[c] = (p[c]! - center[c]!) / radius
}

// --- まとまり（球面 k-means） ---------------------------------------------------------------

/**
 * 正規化済みベクトルの球面 k-means（コサインで割り当て、重心は正規化）。初期値は k-means++ を
 * 決め打ちの擬似乱数（seed 固定）で選ぶ。同じ入力なら同じ分け方になるように。
 */
export function sphericalKMeans(set: VectorSet, k: number, iterations = 12): Int32Array {
  const n = set.count
  const assign = new Int32Array(n).fill(-1)
  if (n === 0 || k <= 1) return assign.fill(0)
  const random = mulberry32(20261112)
  const centroids: Float32Array[] = []
  const first = Math.floor(random() * n)
  const seed = new Float32Array(set.dims)
  set.denseOf(first, seed)
  centroids.push(seed)
  const best = new Float64Array(n).fill(-Infinity)
  while (centroids.length < k) {
    const latest = centroids[centroids.length - 1]!
    let total = 0
    const weights = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      best[i] = Math.max(best[i]!, set.dot(latest, i))
      weights[i] = Math.max(0, 1 - best[i]!) ** 2
      total += weights[i]!
    }
    if (total === 0) break
    let pick = random() * total
    let chosen = n - 1
    for (let i = 0; i < n; i++) {
      pick -= weights[i]!
      if (pick <= 0) {
        chosen = i
        break
      }
    }
    const centroid = new Float32Array(set.dims)
    set.denseOf(chosen, centroid)
    centroids.push(centroid)
  }
  for (let step = 0; step < iterations; step++) {
    let changed = false
    for (let i = 0; i < n; i++) {
      let bestC = 0
      let bestScore = -Infinity
      for (let c = 0; c < centroids.length; c++) {
        const score = set.dot(centroids[c]!, i)
        if (score > bestScore) {
          bestScore = score
          bestC = c
        }
      }
      if (assign[i] !== bestC) {
        assign[i] = bestC
        changed = true
      }
    }
    if (!changed) break
    for (let c = 0; c < centroids.length; c++) {
      const sum = new Float64Array(set.dims)
      let members = 0
      for (let i = 0; i < n; i++) {
        if (assign[i] !== c) continue
        set.addScaled(i, 1, sum)
        members++
      }
      if (members === 0) continue
      centroids[c] = normalizeDense(Float32Array.from(sum))
    }
  }
  return assign
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
