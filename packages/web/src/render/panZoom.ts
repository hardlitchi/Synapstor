/**
 * 図の拡大・移動の計算（MermaidViewer が使う）。DOM に触らない純粋関数だけを置き、node の vitest で確かめる
 * （decisions §19: UI テストは書かない。代わりに、壊れると気づきにくい座標の計算をここへ寄せる）。
 *
 * 表示の状態は「図の左上が枠のどこにあるか（x, y: 画面の px）」と「倍率（scale）」で持つ。
 * GraphCanvas は viewBox の座標で回しているが、こちらは SVG の幅そのものを倍率で変えて描き直させる
 * （CSS の scale で拡大すると、Safari などで文字がビットマップのまま引き伸ばされてにじむため）。
 */

export interface Size {
  width: number
  height: number
}

export interface Point {
  x: number
  y: number
}

export interface View {
  /** 図の左上の、枠の中での位置（px） */
  x: number
  y: number
  /** 図の本来の大きさ（viewBox）に対する倍率 */
  scale: number
}

export interface ScaleLimits {
  min: number
  max: number
}

/** 拡大の上限・下限。上は文字が 1 画面を埋めるくらい、下は大きな図が切手大になるくらい。 */
export const SCALE_LIMITS: ScaleLimits = { min: 0.1, max: 8 }

export function clampScale(scale: number, limits: ScaleLimits = SCALE_LIMITS): number {
  if (!Number.isFinite(scale)) return limits.min
  return Math.min(Math.max(scale, limits.min), limits.max)
}

/**
 * 図全体が枠に収まる表示。枠の中央に置く。
 * maxScale を 1 にすると小さな図は等倍のまま（引き伸ばすと線が太って見え、かえって読みにくい）。
 */
export function fitView(content: Size, viewport: Size, padding = 0, maxScale = 1, limits: ScaleLimits = SCALE_LIMITS): View {
  const innerWidth = Math.max(viewport.width - padding * 2, 1)
  const innerHeight = Math.max(viewport.height - padding * 2, 1)
  const raw = content.width > 0 && content.height > 0 ? Math.min(innerWidth / content.width, innerHeight / content.height) : 1
  const scale = clampScale(Math.min(raw, maxScale), limits)
  return {
    scale,
    x: (viewport.width - content.width * scale) / 2,
    y: (viewport.height - content.height * scale) / 2,
  }
}

/** 枠の中の点 point を動かさずに倍率を factor 倍する（ホイール・ピンチ・ボタンで共通）。 */
export function zoomAt(view: View, point: Point, factor: number, limits: ScaleLimits = SCALE_LIMITS): View {
  const scale = clampScale(view.scale * factor, limits)
  const ratio = scale / view.scale
  return {
    scale,
    x: point.x - (point.x - view.x) * ratio,
    y: point.y - (point.y - view.y) * ratio,
  }
}

/**
 * 指 2 本の動き 1 回分。2 点の距離の比で拡大し、中点の移動分だけ動かす
 * （中点の移動を捨てると、つまみながら指をずらしたときに図が指に付いてこない）。
 */
export function pinchStep(view: View, before: [Point, Point], after: [Point, Point], limits: ScaleLimits = SCALE_LIMITS): View {
  const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
  const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
  const prevDistance = distance(...before)
  const factor = prevDistance > 0 ? distance(...after) / prevDistance : 1
  const prevMid = mid(...before)
  const nextMid = mid(...after)
  const zoomed = zoomAt(view, prevMid, factor, limits)
  return { ...zoomed, x: zoomed.x + nextMid.x - prevMid.x, y: zoomed.y + nextMid.y - prevMid.y }
}

/**
 * ホイール 1 回分の倍率。deltaMode が行・ページ単位（Firefox の一部の設定）でも px に直してから効かせる。
 * トラックパッドのピンチは ctrlKey 付きの細かい wheel で届くので、指数で滑らかにする。
 */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY
  return Math.exp(-Math.max(Math.min(px, 200), -200) * 0.002)
}

/**
 * 図を枠の外へ投げ切れないようにする。少なくとも margin px は枠の中に残す
 * （見失うと「全体」を押すしか戻る手が無いため）。
 */
export function clampPan(view: View, content: Size, viewport: Size, margin = 48): View {
  const width = content.width * view.scale
  const height = content.height * view.scale
  const keepX = Math.min(margin, width)
  const keepY = Math.min(margin, height)
  return {
    scale: view.scale,
    x: Math.min(Math.max(view.x, keepX - width), viewport.width - keepX),
    y: Math.min(Math.max(view.y, keepY - height), viewport.height - keepY),
  }
}

/**
 * mermaid の SVG 文字列から図の本来の大きさを読む（viewBox の幅・高さ）。
 * useMermaid が height 属性を外しているので、大きさの手がかりは viewBox だけになる。
 */
export function svgIntrinsicSize(svg: string): Size | null {
  const match = /<svg\b[^>]*?\sviewBox="\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)\s*"/i.exec(svg)
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  return width > 0 && height > 0 ? { width, height } : null
}

/**
 * 同じ図を全画面にもう 1 枚出すとき、要素の id を付け替える。
 * mermaid の SVG は `id="mermaid-3"` と、それを前提にした `#mermaid-3 .node{…}` の style・
 * `url(#mermaid-3_flowchart-v2-pointEnd)` のマーカー参照を持つ。そのまま 2 枚あると id が重なり、
 * 矢印や配色が先に見つかったほう（本文側）を指してしまう。
 * `mermaid-3` が `mermaid-30` の頭に当たらないよう、直後が数字でないものだけ替える。
 */
export function suffixSvgIds(svg: string, renderId: string, suffix: string): string {
  if (!renderId) return svg
  const escaped = renderId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return svg.replace(new RegExp(`${escaped}(?![0-9])`, 'g'), `${renderId}${suffix}`)
}
