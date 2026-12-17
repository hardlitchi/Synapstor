import type { GraphEdge, GraphNode } from '@synapstor/shared'

/**
 * つながりの図の配置（力学モデル。Fruchterman–Reingold を素朴に書いたもの）。
 *
 * 描画の依存（d3 など）を足さずに自前で持つのは、ノードが数百個までなら O(n²) を数百回回しても
 * 十分速く、Web の依存を増やさない方針（vellum の図の部品と同じ）に合わせるため。
 *
 * 乱数を使わず、初期位置を決め打ちにしている。同じ入力なら毎回同じ図になり、読み直し（SSE の更新）の
 * たびにノードが飛び回って見失うことがないように。
 */

export interface Point {
  x: number
  y: number
}

/** 3D の配置の点。2D の配置では z = 0。 */
export interface Point3 extends Point {
  z: number
}

/** 図の座標系の大きさ。表示は viewBox で拡大縮小するので、画面の画素とは関係ない。 */
const AREA = 1000
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))

/**
 * dimensions = 3 のときは同じ力学を z にも掛ける。2D の図を傾けるのではなく 3 次元で配置し直すのは、
 * 平面で重なっていたノードが奥行きでほどけるのが 3D で見る理由だから。
 */
export function layoutGraph(nodes: readonly GraphNode[], edges: readonly GraphEdge[], rootId: string | null, dimensions: 2 | 3 = 2): Map<string, Point3> {
  const count = nodes.length
  const positions = new Map<string, Point3>()
  if (count === 0) return positions

  const index = new Map(nodes.map((node, i) => [node.id, i]))
  const xs = new Float64Array(count)
  const ys = new Float64Array(count)
  const zs = new Float64Array(count)
  initialPositions(nodes, rootId, xs, ys)
  if (dimensions === 3) spreadDepth(nodes, rootId, xs, ys, zs)

  const pairs: Array<[number, number]> = []
  for (const edge of edges) {
    const a = index.get(edge.src)
    const b = index.get(edge.dst)
    if (a !== undefined && b !== undefined && a !== b) pairs.push([a, b])
  }

  // 理想の距離。ノードが多いほど詰める（全体の広さ AREA は固定）
  const k = Math.sqrt((AREA * AREA) / count) * 0.6
  // 大きい図は回数を減らす（500 個で 1 回 25 万組。描き始めるまでを数百ms に抑えるため）
  const iterations = count > 250 ? 120 : count > 100 ? 200 : 300
  const pinned = rootId !== null ? index.get(rootId) : undefined
  const dx = new Float64Array(count)
  const dy = new Float64Array(count)
  const dz = new Float64Array(count)
  let temperature = AREA / 8

  for (let step = 0; step < iterations; step++) {
    dx.fill(0)
    dy.fill(0)
    dz.fill(0)
    // 斥力: すべての組
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        let ddx = xs[i]! - xs[j]!
        let ddy = ys[i]! - ys[j]!
        const ddz = zs[i]! - zs[j]!
        let distance = Math.hypot(ddx, ddy, ddz)
        if (distance < 0.01) {
          // 重なったときは index で決まる向きに少しずらす（乱数を使わないため）
          ddx = ((i * 7 + j * 13) % 11) - 5 || 1
          ddy = ((i * 5 + j * 3) % 7) - 3 || 1
          distance = Math.hypot(ddx, ddy)
        }
        const force = (k * k) / distance
        const fx = (ddx / distance) * force
        const fy = (ddy / distance) * force
        const fz = (ddz / distance) * force
        dx[i]! += fx
        dy[i]! += fy
        dz[i]! += fz
        dx[j]! -= fx
        dy[j]! -= fy
        dz[j]! -= fz
      }
    }
    // 引力: 辺の両端
    for (const [a, b] of pairs) {
      const ddx = xs[a]! - xs[b]!
      const ddy = ys[a]! - ys[b]!
      const ddz = zs[a]! - zs[b]!
      const distance = Math.max(Math.hypot(ddx, ddy, ddz), 0.01)
      const force = (distance * distance) / k
      const fx = (ddx / distance) * force
      const fy = (ddy / distance) * force
      const fz = (ddz / distance) * force
      dx[a]! -= fx
      dy[a]! -= fy
      dz[a]! -= fz
      dx[b]! += fx
      dy[b]! += fy
      dz[b]! += fz
    }
    // 中心へ弱く引く。つながりの無いノードが外へ流れ出て、図が点の雲に埋もれないように
    for (let i = 0; i < count; i++) {
      dx[i]! -= xs[i]! * 0.05 * (k / 10)
      dy[i]! -= ys[i]! * 0.05 * (k / 10)
      dz[i]! -= zs[i]! * 0.05 * (k / 10)
    }
    for (let i = 0; i < count; i++) {
      if (i === pinned) continue
      const length = Math.hypot(dx[i]!, dy[i]!, dz[i]!)
      if (length === 0) continue
      const move = Math.min(length, temperature)
      xs[i]! += (dx[i]! / length) * move
      ys[i]! += (dy[i]! / length) * move
      zs[i]! += (dz[i]! / length) * move
    }
    temperature = Math.max(temperature * 0.97, 1)
  }

  nodes.forEach((node, i) => positions.set(node.id, { x: xs[i]!, y: ys[i]!, z: zs[i]! }))
  return positions
}

/**
 * 起点があれば、段ごとの同心円に並べてから始める（起点は中心に固定）。力学だけだと、
 * 1 段目と 2 段目が入り混じって「どれが直接のつながりか」が読みにくくなるため。
 * 全体の概観は、つながりの多い順に黄金角の渦巻きへ置く（多いものほど中心に近い）。
 */
function initialPositions(nodes: readonly GraphNode[], rootId: string | null, xs: Float64Array, ys: Float64Array): void {
  if (rootId !== null) {
    const rings = new Map<number, number[]>()
    nodes.forEach((node, i) => {
      const depth = node.id === rootId ? 0 : (node.depth ?? 1)
      const ring = rings.get(depth) ?? []
      ring.push(i)
      rings.set(depth, ring)
    })
    for (const [depth, members] of rings) {
      members.forEach((i, position) => {
        const angle = (position / members.length) * Math.PI * 2 + depth * 0.5
        xs[i] = Math.cos(angle) * depth * (AREA / 6)
        ys[i] = Math.sin(angle) * depth * (AREA / 6)
      })
    }
    return
  }
  nodes.forEach((_, i) => {
    const radius = Math.sqrt(i + 0.5) * (AREA / 2 / Math.sqrt(nodes.length))
    xs[i] = Math.cos(i * GOLDEN_ANGLE) * radius
    ys[i] = Math.sin(i * GOLDEN_ANGLE) * radius
  })
}

/**
 * 3D の初期位置: 平面の配置に、index で決まる奥行きを足す。全部 z = 0 から始めると、
 * 力が平面の中でしか釣り合わず、いつまでも平らなままになるため。
 */
function spreadDepth(nodes: readonly GraphNode[], rootId: string | null, xs: Float64Array, ys: Float64Array, zs: Float64Array): void {
  nodes.forEach((node, i) => {
    if (node.id === rootId) return
    const radius = Math.hypot(xs[i]!, ys[i]!) || AREA / 6
    // 黄金角で上下に振り分ける（隣り合う index が同じ側に偏らないように）
    zs[i] = Math.sin(i * GOLDEN_ANGLE * 2) * radius * 0.8
  })
}

/** 3D の点を回してから透視で平面に写す。f は手前ほど大きい拡大率（丸や文字の大きさに使う）。 */
export interface Projected extends Point {
  /** 奥行き（手前ほど大きい）。描く順と薄さに使う。 */
  depth: number
  f: number
}

export function projectPoint(point: Point3, yaw: number, pitch: number, distance: number): Projected {
  const cosY = Math.cos(yaw)
  const sinY = Math.sin(yaw)
  const x1 = point.x * cosY + point.z * sinY
  const z1 = -point.x * sinY + point.z * cosY
  const cosP = Math.cos(pitch)
  const sinP = Math.sin(pitch)
  const y2 = point.y * cosP - z1 * sinP
  const z2 = point.y * sinP + z1 * cosP
  const f = distance / (distance - z2)
  return { x: x1 * f, y: y2 * f, depth: z2, f }
}

/** 点の集まりの重心からいちばん遠い点までの距離（3D の図を回しても枠からはみ出さない半径）。 */
export function radiusOf(points: Iterable<Point3>): number {
  let radius = 0
  for (const point of points) radius = Math.max(radius, Math.hypot(point.x, point.y, point.z))
  return radius || 100
}

/** 重心を原点に寄せる（3D はその点を中心に回すので、重心がずれていると図が振れて見える）。 */
export function centered(points: Map<string, Point3>): Map<string, Point3> {
  let sx = 0
  let sy = 0
  let sz = 0
  for (const point of points.values()) {
    sx += point.x
    sy += point.y
    sz += point.z
  }
  const n = points.size || 1
  const out = new Map<string, Point3>()
  for (const [id, point] of points) out.set(id, { x: point.x - sx / n, y: point.y - sy / n, z: point.z - sz / n })
  return out
}

/** 全部のノードが入る枠（viewBox 用）。 */
export function boundsOf(points: Iterable<Point>, padding: number): { x: number; y: number; width: number; height: number } {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const point of points) {
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
    maxX = Math.max(maxX, point.x)
    maxY = Math.max(maxY, point.y)
  }
  if (!Number.isFinite(minX)) return { x: -100, y: -100, width: 200, height: 200 }
  return { x: minX - padding, y: minY - padding, width: maxX - minX + padding * 2, height: maxY - minY + padding * 2 }
}
