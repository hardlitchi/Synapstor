<script setup lang="ts">
import type { EdgeType, GraphEdge, GraphNode } from '@synapstor/shared'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { boundsOf, centered, layoutGraph, projectPoint, radiusOf, type Point3, type Projected } from '@/composables/useGraphLayout'

/**
 * つながりの図（SVG）。配置は useGraphLayout、ここは描くことと指・マウスの操作だけを持つ。
 *
 * 色は金と朱の 2 つだけ（design.md）なので、辺の種類は線の形（実線・破線・点線・細線）で分け、
 * 凡例を GraphView に出す。金は「いま選んでいるもの」の輪にだけ使う。
 *
 * 丸や文字の大きさは画面の画素で決め、拡大しても変えない（地図と同じ）。拡大したときに丸まで
 * 大きくなると、混み合ったところを広げて見分ける意味が無くなるため。
 *
 * 3D は 3 次元で配置した点を回して透視で写し、同じ SVG に描く（WebGL や three.js を足さない）。
 * 数百個の丸と線なら SVG で十分に回せ、2D と同じ凡例・選び方・薄め方をそのまま使えるため。
 * 3D ではドラッグが回転、2D ではドラッグが移動。手前のものほど大きく濃く描いて奥行きを示す。
 *
 * 内容の近さの地図（decisions §27）でも同じ部品を使う。そのときは配置（positions）を外から受け、
 * 「つながりの候補」（hints: リンクの無い近い組）を矢印なしの短い破線で、まとまりの名前（groups）を淡い文字で重ねる。
 * kind は形で分ける（■ 仕様・決定記録 / ◆ タスク・プロジェクト・アプリ / ● そのほか）。色を増やさないため。
 */

const props = defineProps<{
  nodes: GraphNode[]
  edges: GraphEdge[]
  rootId: string | null
  selectedId: string | null
  mode: '2d' | '3d'
  /** 配置を外から渡す（内容の近さの地図）。無ければ力学で配置する。 */
  positions?: Map<string, Point3> | null
  /** つながりの候補（矢印なしの短い破線）。 */
  hints?: Array<{ src: string; dst: string }>
  /** まとまりの名前を置く位置。 */
  groups?: Array<{ key: string; label: string; x: number; y: number; z: number }>
  /** kind を形で描き分ける。 */
  kindShapes?: boolean
}>()

const emit = defineEmits<{
  select: [id: string | null]
  center: [id: string]
}>()

const svg = ref<SVGSVGElement | null>(null)

const layout = computed(() => {
  if (props.positions) return props.positions
  const points = layoutGraph(props.nodes, props.edges, props.rootId, props.mode === '3d' ? 3 : 2)
  // 3D は原点を中心に回すので、起点（原点に固定）が無いときは重心を原点に寄せる
  return props.mode === '3d' && props.rootId === null ? centered(points) : points
})

// --- 3D の向き ---------------------------------------------------------------------

const yaw = ref(0.6)
const pitch = ref(-0.35)
/** 3D の点群の半径。回しても枠が変わらないよう、枠はこの球から決める。 */
const radius3d = computed(() => radiusOf(layout.value.values()))
/**
 * 枠の半径。いちばん遠い点ではなく 9 割の点が入る距離から決める。つながりの無いノードが 1 つ遠くに
 * あるだけで図全体が小さくなるのを避けるため（外れたノードは回したときに枠から少しはみ出すことがある）。
 */
const frameRadius = computed(() => {
  const distances = [...layout.value.values()].map((point) => Math.hypot(point.x, point.y, point.z)).sort((a, b) => a - b)
  const p90 = distances[Math.floor((distances.length - 1) * 0.9)] ?? radius3d.value
  return Math.min(radius3d.value, p90 * 1.25) * 1.1
})
/** 視点までの距離。近すぎると手前が極端に大きくなるので、半径の 3 倍に置く。 */
const cameraDistance = computed(() => radius3d.value * 3)

/** 平面に写した位置。2D はそのまま（f = 1）。 */
const positions = computed<Map<string, Projected>>(() => {
  const out = new Map<string, Projected>()
  for (const [id, point] of layout.value) {
    out.set(id, props.mode === '3d' ? projectPoint(point, yaw.value, pitch.value, cameraDistance.value) : { x: point.x, y: point.y, depth: 0, f: 1 })
  }
  return out
})

/** 枠を決める点。3D は回しても収まるよう、いちばん手前に来たときの球の外接正方形の角。 */
const framePoints = computed(() => {
  if (props.mode === '2d') return [...positions.value.values()]
  const r = frameRadius.value
  return [
    { x: -r, y: -r },
    { x: r, y: r },
  ]
})

// 何も触っていないあいだは 3D をゆっくり回す（立体だと分かるように）。触ったら止める。
// 動きを減らす設定の人には回さない（design.md）
let spinFrame = 0
const spinning = ref(false)
function spin(time: number, last: number): void {
  if (!spinning.value) return
  yaw.value += Math.min(time - last, 50) * 0.00015
  spinFrame = requestAnimationFrame((next) => spin(next, time))
}
function startSpin(): void {
  stopSpin()
  if (props.mode !== '3d' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  spinning.value = true
  spinFrame = requestAnimationFrame((time) => spin(time, time))
}
function stopSpin(): void {
  spinning.value = false
  cancelAnimationFrame(spinFrame)
}
/** 図を描く枠の画素の大きさ。ResizeObserver で追う。 */
const size = ref({ width: 0, height: 0 })

/**
 * 余白は画素で決める。名前の文字は丸の左右・下にはみ出すので、図を強く縮める狭い画面でも
 * 端のノードの名前が切れないように、はみ出す分（左右 LABEL_HALF_PX、上下 LABEL_V_PX）を
 * 図の座標に直して足す。px = 単位 × 画素数 / (枠 − 余白の画素) を解いた形。
 */
const LABEL_HALF_PX = 72
const LABEL_V_PX = 28
const bounds = computed(() => {
  const tight = boundsOf(framePoints.value, 0)
  const { width, height } = size.value
  // 3D は回すと端のノードが入れ替わるので、名前の分は詰める（狭い画面で球が小さくなりすぎないように）
  const half = props.mode === '3d' ? LABEL_HALF_PX / 3 : LABEL_HALF_PX
  const padX = width > half * 3 ? (half * Math.max(tight.width, 1)) / (width - half * 2) : 80
  const padY = height > LABEL_V_PX * 3 ? (LABEL_V_PX * Math.max(tight.height, 1)) / (height - LABEL_V_PX * 2) : 80
  return { x: tight.x - padX, y: tight.y - padY, width: tight.width + padX * 2, height: tight.height + padY * 2 }
})

// --- 表示の変換（拡大・移動） ------------------------------------------------------

const scale = ref(1)
const tx = ref(0)
const ty = ref(0)
/** 画面の 1px が図の座標でいくつか（拡大前）。大きさを px で決めるために使う。 */
const unitPerPx = ref(1)

function measure(): void {
  const element = svg.value
  if (!element || element.clientWidth === 0 || element.clientHeight === 0) return
  if (element.clientWidth !== size.value.width || element.clientHeight !== size.value.height) {
    size.value = { width: element.clientWidth, height: element.clientHeight }
  }
  // preserveAspectRatio="xMidYMid meet" なので、縦横で大きいほうの比が効く
  unitPerPx.value = Math.max(bounds.value.width / element.clientWidth, bounds.value.height / element.clientHeight)
}

function resetView(): void {
  scale.value = 1
  tx.value = 0
  ty.value = 0
  yaw.value = 0.6
  pitch.value = -0.35
  measure()
  startSpin()
}

// 回転（positions の変化）では表示をリセットしない。配置し直したときだけ
watch(layout, resetView)
watch(bounds, measure)

let observer: ResizeObserver | null = null
onMounted(() => {
  measure()
  if (typeof ResizeObserver !== 'undefined' && svg.value) {
    observer = new ResizeObserver(measure)
    observer.observe(svg.value)
  }
  startSpin()
})
onBeforeUnmount(() => {
  observer?.disconnect()
  stopSpin()
})

/** px で決めた大きさを、いまの拡大率での図の座標に直す。 */
const px = (value: number) => (value * unitPerPx.value) / scale.value

/** 画面上の点（clientX/Y）を、変換をかける前の図の座標に。 */
function toSvgPoint(clientX: number, clientY: number): { x: number; y: number } {
  const element = svg.value
  const matrix = element?.getScreenCTM()
  if (!element || !matrix) return { x: 0, y: 0 }
  const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse())
  return { x: point.x, y: point.y }
}

/** 指定した点を動かさずに拡大率を変える。 */
function zoomAt(clientX: number, clientY: number, factor: number): void {
  const next = Math.min(Math.max(scale.value * factor, 0.3), 8)
  const point = toSvgPoint(clientX, clientY)
  tx.value = point.x - ((point.x - tx.value) * next) / scale.value
  ty.value = point.y - ((point.y - ty.value) * next) / scale.value
  scale.value = next
}

function zoomCenter(factor: number): void {
  const rect = svg.value?.getBoundingClientRect()
  if (rect) zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor)
}

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  stopSpin()
  zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * 0.0015))
}

// 指 2 本でのつまみ拡大と、1 本・マウスでの移動。押した位置から 6px 以上動かなければ「選ぶ」として扱う
const pointers = new Map<number, { x: number; y: number }>()
let downAt: { x: number; y: number } | null = null
let moved = false
let pinchDistance = 0

function onPointerDown(event: PointerEvent): void {
  stopSpin()
  svg.value?.setPointerCapture(event.pointerId)
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  if (pointers.size === 1) {
    downAt = { x: event.clientX, y: event.clientY }
    moved = false
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()]
    pinchDistance = Math.hypot(a!.x - b!.x, a!.y - b!.y)
    moved = true
  }
}

function onPointerMove(event: PointerEvent): void {
  const last = pointers.get(event.pointerId)
  if (!last) return
  const current = { x: event.clientX, y: event.clientY }
  pointers.set(event.pointerId, current)
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()]
    const distance = Math.hypot(a!.x - b!.x, a!.y - b!.y)
    if (pinchDistance > 0) zoomAt((a!.x + b!.x) / 2, (a!.y + b!.y) / 2, distance / pinchDistance)
    pinchDistance = distance
    return
  }
  if (downAt && Math.hypot(current.x - downAt.x, current.y - downAt.y) > 6) moved = true
  if (!moved) return
  if (props.mode === '3d') {
    // 横のドラッグで左右に、縦で上下に回す。真上・真下を越えて裏返らないよう、上下は ±80° で止める
    yaw.value += (current.x - last.x) * 0.008
    pitch.value = Math.min(Math.max(pitch.value - (current.y - last.y) * 0.008, -1.4), 1.4)
    return
  }
  tx.value += (current.x - last.x) * unitPerPx.value
  ty.value += (current.y - last.y) * unitPerPx.value
}

function onPointerUp(event: PointerEvent): void {
  pointers.delete(event.pointerId)
  if (pointers.size > 0) return
  if (!moved) {
    const target = document.elementFromPoint(event.clientX, event.clientY)
    const id = target?.closest('[data-node-id]')?.getAttribute('data-node-id') ?? null
    emit('select', id)
  }
  downAt = null
  pinchDistance = 0
}

function onDoubleClick(event: MouseEvent): void {
  // 押したときに図がポインタを捕まえているので、event.target は svg になる。位置から引く
  const id = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-node-id]')?.getAttribute('data-node-id')
  if (id) emit('center', id)
}

// --- 描くもの ------------------------------------------------------------------

/** 選んでいるノードと直接つながっているノード。選んでいるときはそれ以外を薄くする。 */
const neighbors = computed(() => {
  const set = new Set<string>()
  if (!props.selectedId) return set
  set.add(props.selectedId)
  for (const edge of [...props.edges, ...(props.hints ?? [])]) {
    if (edge.src === props.selectedId) set.add(edge.dst)
    if (edge.dst === props.selectedId) set.add(edge.src)
  }
  return set
})

/** ノードが少なければ全部に名前を出す。多いと文字が重なって読めないので、起点と選んだものの周りだけ。 */
const LABEL_ALL_MAX = 40

const RADIUS_PX = 6
const ROOT_RADIUS_PX = 9

/** 3D の奥行きを 0（いちばん奥）〜 1（いちばん手前）に。奥のものを薄くするのに使う。 */
const nearness = (depth: number) => (props.mode === '3d' ? (depth / radius3d.value + 1) / 2 : 1)

const radiusPx = (id: string, f: number) => (id === props.rootId ? ROOT_RADIUS_PX : RADIUS_PX) * f

const drawnNodes = computed(() =>
  props.nodes
    .map((node) => {
    const point = positions.value.get(node.id) ?? { x: 0, y: 0, depth: 0, f: 1 }
    const isRoot = node.id === props.rootId
    const label = node.title ?? node.path.split('/').filter(Boolean).at(-1) ?? node.path
    return {
      node,
      x: point.x,
      y: point.y,
      depth: point.depth,
      shape: props.kindShapes ? shapeOf(node.kind) : 'circle',
      r: radiusPx(node.id, point.f),
      fade: 0.35 + 0.65 * nearness(point.depth),
      fontPx: 12 * Math.min(Math.max(point.f, 0.8), 1.25),
      isRoot,
      selected: node.id === props.selectedId,
      dim: props.selectedId !== null && !neighbors.value.has(node.id),
      label: label.length > 14 ? `${label.slice(0, 13)}…` : label,
      showLabel: props.nodes.length <= LABEL_ALL_MAX || isRoot || neighbors.value.has(node.id),
    }
  })
    // 3D は奥から順に描いて、手前の丸が奥の丸と線を隠すようにする
    .sort((a, b) => a.depth - b.depth),
)

/** kind の形（kindShapes のときだけ）。 */
function shapeOf(kind: string): 'square' | 'diamond' | 'circle' {
  if (kind === 'spec' || kind === 'adr') return 'square'
  if (kind === 'task' || kind === 'project' || kind === 'app') return 'diamond'
  return 'circle'
}

const drawnHints = computed(() =>
  (props.hints ?? []).flatMap((hint) => {
    const a = positions.value.get(hint.src)
    const b = positions.value.get(hint.dst)
    if (!a || !b) return []
    return [{ key: `${hint.src}~${hint.dst}`, x1: a.x, y1: a.y, x2: b.x, y2: b.y, fade: 0.35 + 0.65 * nearness((a.depth + b.depth) / 2) }]
  }),
)

const drawnGroups = computed(() =>
  (props.groups ?? []).map((group) => {
    const point = props.mode === '3d' ? projectPoint(group, yaw.value, pitch.value, cameraDistance.value) : { x: group.x, y: group.y, depth: 0, f: 1 }
    return { key: group.key, label: group.label, x: point.x, y: point.y, fade: 0.35 + 0.65 * nearness(point.depth) }
  }),
)

const EDGE_CLASS: Record<EdgeType, string> = {
  depends_on: 'edge-depends',
  supersedes: 'edge-supersedes',
  refs: 'edge-refs',
  link: 'edge-link',
}

const drawnEdges = computed(() => {
  const radius = (id: string) => px(radiusPx(id, positions.value.get(id)?.f ?? 1)) + px(2)
  const arrow = px(7)
  return props.edges.flatMap((edge) => {
    const a = positions.value.get(edge.src)
    const b = positions.value.get(edge.dst)
    if (!a || !b) return []
    const length = Math.hypot(b.x - a.x, b.y - a.y)
    if (length < 1) return []
    const ux = (b.x - a.x) / length
    const uy = (b.y - a.y) / length
    // 線は丸の縁から縁まで。矢じりの先を相手の丸の縁に合わせる
    const x1 = a.x + ux * radius(edge.src)
    const y1 = a.y + uy * radius(edge.src)
    const tipX = b.x - ux * radius(edge.dst)
    const tipY = b.y - uy * radius(edge.dst)
    const baseX = tipX - ux * arrow
    const baseY = tipY - uy * arrow
    const half = arrow * 0.45
    const hot = props.selectedId !== null && (edge.src === props.selectedId || edge.dst === props.selectedId)
    return [
      {
        key: `${edge.src}-${edge.dst}-${edge.type}`,
        className: EDGE_CLASS[edge.type],
        x1,
        y1,
        x2: baseX,
        y2: baseY,
        head: `${tipX},${tipY} ${baseX - uy * half},${baseY + ux * half} ${baseX + uy * half},${baseY - ux * half}`,
        hot,
        dim: props.selectedId !== null && !hot,
        fade: 0.35 + 0.65 * nearness((a.depth + b.depth) / 2),
      },
    ]
  })
})

const viewBox = computed(() => `${bounds.value.x} ${bounds.value.y} ${bounds.value.width} ${bounds.value.height}`)

defineExpose({ zoomIn: () => zoomCenter(1.4), zoomOut: () => zoomCenter(1 / 1.4), resetView, spinning, startSpin, stopSpin })
</script>

<template>
  <svg
    ref="svg"
    class="graph-canvas"
    :viewBox="viewBox"
    preserveAspectRatio="xMidYMid meet"
    role="img"
    :aria-label="`つながりの図。ノード ${nodes.length} 個、つながり ${edges.length} 本`"
    @wheel="onWheel"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @dblclick="onDoubleClick"
  >
    <g :transform="`translate(${tx} ${ty}) scale(${scale})`">
      <g v-if="drawnGroups.length" class="groups" aria-hidden="true">
        <text
          v-for="group in drawnGroups"
          :key="group.key"
          class="group-label"
          :x="group.x"
          :y="group.y"
          :font-size="px(13)"
          :stroke-width="px(4)"
          :style="{ opacity: group.fade }"
          text-anchor="middle"
        >{{ group.label }}</text>
      </g>
      <g v-if="drawnHints.length" class="hints">
        <line
          v-for="hint in drawnHints"
          :key="hint.key"
          class="hint"
          :x1="hint.x1"
          :y1="hint.y1"
          :x2="hint.x2"
          :y2="hint.y2"
          :style="{ opacity: hint.fade }"
          vector-effect="non-scaling-stroke"
        />
      </g>
      <g class="edges">
        <g
          v-for="edge in drawnEdges"
          :key="edge.key"
          class="edge"
          :class="[edge.className, { hot: edge.hot, dim: edge.dim }]"
          :style="edge.dim ? undefined : { opacity: edge.fade }"
        >
          <line :x1="edge.x1" :y1="edge.y1" :x2="edge.x2" :y2="edge.y2" vector-effect="non-scaling-stroke" />
          <polygon :points="edge.head" />
        </g>
      </g>
      <g class="nodes">
        <g
          v-for="item in drawnNodes"
          :key="item.node.id"
          class="node"
          :class="[`status-${item.node.status}`, { root: item.isRoot, selected: item.selected, dim: item.dim }]"
          :data-node-id="item.node.id"
          :style="item.dim ? undefined : { opacity: item.fade }"
        >
          <!-- 指で触れる範囲は見た目の丸より広くとる（--size-tap の半分ほど） -->
          <circle class="hit" :cx="item.x" :cy="item.y" :r="px(20)" />
          <circle v-if="item.selected" class="ring" :cx="item.x" :cy="item.y" :r="px(item.r + 5)" vector-effect="non-scaling-stroke" />
          <rect
            v-if="item.shape === 'square'"
            class="dot"
            :x="item.x - px(item.r * 0.9)"
            :y="item.y - px(item.r * 0.9)"
            :width="px(item.r * 1.8)"
            :height="px(item.r * 1.8)"
            vector-effect="non-scaling-stroke"
          />
          <polygon
            v-else-if="item.shape === 'diamond'"
            class="dot"
            :points="`${item.x},${item.y - px(item.r * 1.2)} ${item.x + px(item.r * 1.2)},${item.y} ${item.x},${item.y + px(item.r * 1.2)} ${item.x - px(item.r * 1.2)},${item.y}`"
            vector-effect="non-scaling-stroke"
          />
          <circle v-else class="dot" :cx="item.x" :cy="item.y" :r="px(item.r)" vector-effect="non-scaling-stroke" />
          <text
            v-if="item.showLabel"
            class="label"
            :x="item.x"
            :y="item.y + px(item.r + 14)"
            :font-size="px(item.fontPx)"
            :stroke-width="px(3)"
            text-anchor="middle"
          >{{ item.label }}</text>
          <title>{{ item.node.title ?? item.node.path }}</title>
        </g>
      </g>
    </g>
  </svg>
</template>

<style scoped>
.graph-canvas {
  display: block;
  width: 100%;
  height: 100%;
  /* 指の操作は図が受け取る（ページのスクロールや拡大に取られないように） */
  touch-action: none;
  user-select: none;
  cursor: grab;
}
.graph-canvas:active {
  cursor: grabbing;
}

.edge line {
  stroke: var(--color-ink-2);
  stroke-width: 1.5px;
  fill: none;
}
.edge polygon {
  fill: var(--color-ink-2);
}
/* 辺の種類は線の形で分ける（色は増やさない。design.md） */
.edge-supersedes line {
  stroke-dasharray: 8 4;
}
.edge-refs line {
  stroke-dasharray: 2 4;
  stroke-linecap: round;
}
.edge-link line {
  stroke: var(--color-muted);
  stroke-width: 1px;
}
.edge-link polygon {
  fill: var(--color-muted);
}
.edge.hot line {
  stroke: var(--color-ink);
  stroke-width: 2px;
}
.edge.hot polygon {
  fill: var(--color-ink);
}
.edge.dim {
  opacity: 0.2;
}
/* つながりの候補: 矢印なしの短い破線（関連の点線・置き換えの破線と見分けられる長さにする） */
.hint {
  stroke: var(--color-muted);
  stroke-width: 1.5px;
  stroke-dasharray: 4 3;
}
.group-label {
  font-family: var(--font-ui);
  fill: var(--color-muted);
  stroke: var(--color-desk);
  paint-order: stroke;
  stroke-linejoin: round;
  pointer-events: none;
}

.node {
  cursor: pointer;
}
.hit {
  fill: transparent;
}
.dot {
  fill: var(--color-paper);
  stroke: var(--color-ink-2);
  stroke-width: 1.5px;
}
.status-draft .dot {
  stroke-dasharray: 3 2;
}
.status-deprecated .dot {
  stroke: var(--color-muted);
}
/* 引退（decisions §28）は消さずに名前を薄く。つながりから経緯をたどれるよう、点と辺は残す */
.status-deprecated text {
  fill: var(--color-muted);
}
/* 起点は墨で塗る。金は「いま選んでいるもの」の輪に取っておく */
.root .dot {
  fill: var(--color-ink-2);
  stroke: var(--color-ink);
}
.ring {
  fill: none;
  stroke: var(--color-accent);
  stroke-width: 2.5px;
}
.node.dim {
  opacity: 0.3;
}
.label {
  font-family: var(--font-ui);
  fill: var(--color-ink);
  /* 線や点の上でも読めるよう、机の色で縁取る */
  stroke: var(--color-desk);
  paint-order: stroke;
  stroke-linejoin: round;
  pointer-events: none;
}
.selected .label {
  font-weight: var(--weight-ui-strong);
}
</style>
