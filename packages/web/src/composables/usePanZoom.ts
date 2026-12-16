import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

import { clampPan, fitView, pinchStep, wheelFactor, zoomAt, type Point, type Size, type View } from '@/render/panZoom'

/**
 * 枠（viewport）の中の図を、ホイール・ドラッグ・ピンチ・キーで拡大・移動する。
 * 計算は render/panZoom.ts（テスト済み）に任せ、ここはイベントの配線だけを持つ。
 *
 * 使うのは全画面の図だけ。本文の中の図には付けない: 本文でホイールや指を奪うと、
 * スマホで縦に読み進める途中に図へ指が乗っただけでページが止まる（スクロールの閉じ込め）。
 *
 * GraphCanvas の拡大と似ているが共通化はしていない。あちらは viewBox の座標と 3D の回転・
 * 「6px 動かなければ選ぶ」判定が絡んでおり、まとめると両方が壊れやすくなるため。
 */

/** 全体表示の周りに空ける余白（px）。端の図形が枠に貼り付くと、図の終わりが分かりにくい。 */
const FIT_PADDING = 24
/** 全体表示で小さな図をどこまで広げるか。全画面は「大きく見る」ための場所なので等倍を超えてよい。 */
const FIT_MAX_SCALE = 2
/** これより動いたらタップではなくドラッグ。GraphCanvas と同じ値。 */
const TAP_SLOP = 6
/** 2 回のタップをダブルタップとみなす間隔と距離。 */
const DOUBLE_TAP_MS = 300
const DOUBLE_TAP_PX = 30
/** 矢印キー 1 回で動かす量（Shift で 4 倍）。 */
const KEY_PAN = 40

export function usePanZoom(viewport: Ref<HTMLElement | null>, content: Ref<Size | null>) {
  const view = ref<View>({ x: 0, y: 0, scale: 1 })
  /** 利用者が動かしたか。動かす前は、枠の大きさが変わるたび（画面の回転など）全体表示に合わせ直す。 */
  let touched = false

  function viewportSize(): Size | null {
    const element = viewport.value
    if (!element || element.clientWidth === 0 || element.clientHeight === 0) return null
    return { width: element.clientWidth, height: element.clientHeight }
  }

  function apply(next: View): void {
    const size = viewportSize()
    view.value = size && content.value ? clampPan(next, content.value, size) : next
  }

  function fitScale(): number {
    const size = viewportSize()
    return size && content.value ? fitView(content.value, size, FIT_PADDING, FIT_MAX_SCALE).scale : 1
  }

  function fit(): void {
    const size = viewportSize()
    if (!size || !content.value) return
    view.value = fitView(content.value, size, FIT_PADDING, FIT_MAX_SCALE)
    touched = false
  }

  function center(): Point {
    const size = viewportSize()
    return size ? { x: size.width / 2, y: size.height / 2 } : { x: 0, y: 0 }
  }

  /** 枠の中央を動かさずに倍率を変える（ボタンとキー）。 */
  function zoomBy(factor: number): void {
    touched = true
    apply(zoomAt(view.value, center(), factor))
  }

  /** 指定の倍率にする（「100%」）。 */
  function zoomTo(scale: number): void {
    zoomBy(scale / view.value.scale)
  }

  /** clientX/Y を枠の中の座標に。 */
  function local(clientX: number, clientY: number): Point {
    const rect = viewport.value?.getBoundingClientRect()
    return rect ? { x: clientX - rect.left, y: clientY - rect.top } : { x: clientX, y: clientY }
  }

  function onWheel(event: WheelEvent): void {
    event.preventDefault()
    touched = true
    apply(zoomAt(view.value, local(event.clientX, event.clientY), wheelFactor(event.deltaY, event.deltaMode)))
  }

  // --- 指とマウス -------------------------------------------------------------------

  const pointers = new Map<number, Point>()
  const dragging = ref(false)
  let downAt: Point | null = null
  let moved = false
  let lastTap: { at: number; point: Point } | null = null

  function onPointerDown(event: PointerEvent): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    viewport.value?.setPointerCapture(event.pointerId)
    const point = local(event.clientX, event.clientY)
    pointers.set(event.pointerId, point)
    if (pointers.size === 1) {
      downAt = point
      moved = false
    } else {
      // 2 本目が来たらタップではない
      moved = true
    }
    dragging.value = true
  }

  function onPointerMove(event: PointerEvent): void {
    const last = pointers.get(event.pointerId)
    if (!last) return
    const current = local(event.clientX, event.clientY)

    if (pointers.size >= 2) {
      const [a, b] = [...pointers.entries()]
      const before: [Point, Point] = [a![1], b![1]]
      pointers.set(event.pointerId, current)
      const after: [Point, Point] = [pointers.get(a![0])!, pointers.get(b![0])!]
      touched = true
      apply(pinchStep(view.value, before, after))
      return
    }

    pointers.set(event.pointerId, current)
    if (downAt && Math.hypot(current.x - downAt.x, current.y - downAt.y) > TAP_SLOP) moved = true
    if (!moved) return
    touched = true
    apply({ ...view.value, x: view.value.x + current.x - last.x, y: view.value.y + current.y - last.y })
  }

  function onPointerUp(event: PointerEvent): void {
    const point = pointers.get(event.pointerId)
    pointers.delete(event.pointerId)
    if (pointers.size > 0) return
    dragging.value = false
    if (event.type === 'pointercancel' || moved || !point) {
      lastTap = null
      return
    }
    // ダブルタップ・ダブルクリック: その点を中心に 2 倍、すでに拡大していれば全体表示へ戻す。
    // dblclick を使わないのは、iOS の古い Safari で指のダブルタップに dblclick が来ないため（指もマウスも同じ道にする）
    const now = event.timeStamp
    if (lastTap && now - lastTap.at < DOUBLE_TAP_MS && Math.hypot(point.x - lastTap.point.x, point.y - lastTap.point.y) < DOUBLE_TAP_PX) {
      lastTap = null
      if (view.value.scale > fitScale() * 1.05) fit()
      else {
        touched = true
        apply(zoomAt(view.value, point, 2))
      }
      return
    }
    lastTap = { at: now, point }
  }

  // --- キー ---------------------------------------------------------------------------

  /** 処理したら true（呼ぶ側は既定の動きを止める）。 */
  function onKey(event: KeyboardEvent): boolean {
    if (event.ctrlKey || event.metaKey || event.altKey) return false
    const step = event.shiftKey ? KEY_PAN * 4 : KEY_PAN
    switch (event.key) {
      case '+':
      case '=':
        zoomBy(1.25)
        return true
      case '-':
      case '_':
        zoomBy(1 / 1.25)
        return true
      case '0':
        fit()
        return true
      case '1':
        zoomTo(1)
        return true
      case 'ArrowLeft':
        pan(step, 0)
        return true
      case 'ArrowRight':
        pan(-step, 0)
        return true
      case 'ArrowUp':
        pan(0, step)
        return true
      case 'ArrowDown':
        pan(0, -step)
        return true
      default:
        return false
    }
  }

  /** 矢印の向きに「見る場所」を動かす（図はその逆へ動く）。 */
  function pan(dx: number, dy: number): void {
    touched = true
    apply({ ...view.value, x: view.value.x + dx, y: view.value.y + dy })
  }

  // --- 枠の大きさ ---------------------------------------------------------------------

  let observer: ResizeObserver | null = null
  watch(
    viewport,
    (element) => {
      observer?.disconnect()
      observer = null
      if (!element || typeof ResizeObserver === 'undefined') return
      observer = new ResizeObserver(() => {
        if (!touched) fit()
        else apply(view.value)
      })
      observer.observe(element)
    },
    { immediate: true },
  )
  onBeforeUnmount(() => observer?.disconnect())

  return { view, dragging, fit, zoomBy, zoomTo, onWheel, onPointerDown, onPointerMove, onPointerUp, onKey }
}
