<script setup lang="ts">
import { onBeforeUnmount } from 'vue'

import { clampWidth, dragWidth, keyWidth } from '@/layout/paneWidth'

/**
 * ペインの境目に置く、幅を変えるつまみ（WAI-ARIA の window splitter）。
 * 位置（left / right）は置く側のビューが CSS で決める。どこが境目かはビューごとに違うため。
 *
 * - ドラッグ: Pointer Events にしているのは、マウス・タッチ・ペンを 1 本の道で扱えるから。
 *   setPointerCapture で、指やカーソルがつまみから外れても追い続ける。
 * - キー: フォーカスして ← → で 16px、Shift で 64px、Home / End で端まで。
 * - ダブルクリック / Enter: 既定の幅に戻す（null を返す。既定は CSS 側が持つ）。
 *
 * measure は今の実際の幅を返す関数。null（既定のまま）や、器が狭くて保存値まで広がっていないとき、
 * 見えている幅から動かし始めないと「つまみを動かしても何も起きない」区間ができるため。
 */
const props = withDefaults(
  defineProps<{
    modelValue: number | null
    min: number
    max: number
    /** 右へ動かすと広がるなら 1（左のペイン）、狭まるなら -1（右のペイン）。 */
    direction?: 1 | -1
    /**
     * 中央寄せの器は左右に同じだけ広がるので 2。関数なら掴んだ瞬間に決める
     * （器が画面いっぱいで中央寄せの余白が無いときは 1 にしたい、のように見た目で変わるため）。
     */
    scale?: number | (() => number)
    measure: () => number
    label: string
  }>(),
  { direction: 1, scale: 1 },
)
const emit = defineEmits<{ 'update:modelValue': [value: number | null] }>()

let startX = 0
let startWidth = 0
let startScale = 1
let dragging = false

function limits() {
  return { min: props.min, max: props.max }
}

function current(): number {
  return clampWidth(props.modelValue ?? props.measure(), limits())
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  event.preventDefault()
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  startX = event.clientX
  // 器が狭くて保存値まで広がっていないときは、見えている幅から動かす
  startWidth = clampWidth(Math.min(props.modelValue ?? Infinity, props.measure()), limits())
  startScale = typeof props.scale === 'function' ? props.scale() : props.scale
  dragging = true
  // ドラッグ中に本文の文字が選択されたり、カーソルが文字用に戻ったりしないようにする
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
}

function onPointerMove(event: PointerEvent): void {
  if (!dragging) return
  emit('update:modelValue', dragWidth(startWidth, event.clientX - startX, props.direction, startScale, limits()))
}

function stop(): void {
  if (!dragging) return
  dragging = false
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault()
    emit('update:modelValue', null)
    return
  }
  const next = keyWidth(current(), event.key, event.shiftKey, props.direction, limits())
  if (next === null) return
  event.preventDefault()
  emit('update:modelValue', next)
}

onBeforeUnmount(stop)
</script>

<template>
  <div
    class="pane-resizer"
    role="separator"
    aria-orientation="vertical"
    tabindex="0"
    :aria-label="label"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :aria-valuenow="modelValue ?? undefined"
    :title="`${label}（ドラッグで変更・ダブルクリックで元に戻す）`"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="stop"
    @pointercancel="stop"
    @lostpointercapture="stop"
    @dblclick="emit('update:modelValue', null)"
    @keydown="onKey"
  />
</template>

<style scoped>
/*
 * 当たり判定は見た目の線より広くとる（線は 2px、触れるのは 9px、指なら 17px）。
 * 置く側は境目の位置を left で指定する。translateX(-50%) で中心を境目に合わせるので、
 * 置く側は当たり判定の幅を知らなくてよい。
 */
.pane-resizer {
  --pane-resizer-hit: 9px;
  position: absolute;
  top: 0;
  bottom: 0;
  z-index: 5;
  width: var(--pane-resizer-hit);
  transform: translateX(-50%);
  cursor: col-resize;
  touch-action: none;
  outline: none;
}
.pane-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(50% - var(--size-rule-thick) / 2);
  width: var(--size-rule-thick);
  background: transparent;
  transition: background-color var(--dur-2);
}
.pane-resizer:hover::after,
.pane-resizer:active::after,
.pane-resizer:focus-visible::after {
  background: var(--color-accent);
}

@media (pointer: coarse) {
  .pane-resizer {
    --pane-resizer-hit: 17px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .pane-resizer::after {
    transition: none;
  }
}
</style>
