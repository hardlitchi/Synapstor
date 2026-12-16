<script setup lang="ts">
import { computed, nextTick, ref, toRef } from 'vue'

import { usePanZoom } from '@/composables/usePanZoom'
import type { Size } from '@/render/panZoom'

/**
 * 中身を全画面で拡大・移動して見る枠（<dialog>）。mermaid の図のほか、画像など
 * 「本来の大きさ（size）を持ち、幅・高さを変えれば描き直せるもの」ならスロットで差し替えて使える。
 *
 * - 中身はスロットで受け取り、開いている間だけ描く（閉じている図の分まで DOM を二重に持たない）。
 * - 倍率はスロットを包む箱の幅・高さで効かせ、位置だけを transform で動かす。中身は箱いっぱいに
 *   広がるように作る（SVG なら width/height 100%、画像なら object-fit: contain）。CSS の scale() で
 *   拡大すると Safari などで文字がビットマップのまま引き伸ばされてにじむため。
 * - 拡大・移動は全画面の中だけで受ける。本文の中の図や画像でホイールや指を奪うと、スマホで読み進める
 *   途中に指が乗っただけでページが止まる（スクロールの閉じ込め）。呼ぶ側は「押したら open()」だけにする。
 * - 動画・PDF のように自分で操作を持つものは、拡大・移動を切って（pan-zoom を false）入れる。
 *   中身が枠いっぱいに広がり、ホイールや指は中身（PDF のビューアなど）がそのまま受ける
 *   （こちらで受けると、ドラッグで再生位置やページ送りと取り合うため）。見た目と閉じかたは揃えたいので部品は共用する。
 * - 上の帯の「閉じる」の前に、呼ぶ側の操作（新しいタブで開く・ダウンロード）を actions スロットで足せる。
 */

const props = withDefaults(
  defineProps<{
    /** 上の帯に出す名前（「mermaid ／ flowchart」など）。読み上げのラベルにも使う */
    label: string
    /** 中身の本来の大きさ（px）。全体表示・等倍の基準になる。分からないうちは null（pan-zoom が false なら使わない） */
    size: Size | null
    /** 拡大・移動を使うか。false なら中身を枠いっぱいに置くだけ（PDF の iframe など、自分で操作を持つもの） */
    panZoom?: boolean
  }>(),
  { panZoom: true },
)

const emit = defineEmits<{ close: [] }>()

const dialog = ref<HTMLDialogElement | null>(null)
const viewport = ref<HTMLElement | null>(null)
const isOpen = ref(false)
/** 開く前にフォーカスがあった要素。閉じたらそこへ戻す（押した図やボタンに戻れるように）。 */
let returnFocus: HTMLElement | null = null

const { view, dragging, fit, zoomBy, zoomTo, onWheel, onPointerDown, onPointerMove, onPointerUp, onKey } = usePanZoom(
  viewport,
  toRef(props, 'size'),
)

const stageStyle = computed(() => {
  const size = props.size
  if (!size) return undefined
  return {
    width: `${size.width * view.value.scale}px`,
    height: `${size.height * view.value.scale}px`,
    transform: `translate(${view.value.x}px, ${view.value.y}px)`,
  }
})

const percent = computed(() => `${Math.round(view.value.scale * 100)}%`)

async function open(): Promise<void> {
  if (!dialog.value || dialog.value.open) return
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  isOpen.value = true
  dialog.value.showModal()
  await nextTick()
  // 枠の大きさは開いて配置が決まってから測る
  if (props.panZoom) requestAnimationFrame(() => fit())
}

function close(): void {
  dialog.value?.close()
}

/** Esc・閉じるボタン・背景のどれで閉じても、ここを通る（<dialog> の close イベント）。 */
function onClosed(): void {
  isOpen.value = false
  returnFocus?.focus()
  returnFocus = null
  emit('close')
}

/** 中身の外（::backdrop）を押したら閉じる。<dialog> 自身が押されたときだけが背景。 */
function onDialogClick(event: MouseEvent): void {
  if (event.target === dialog.value) close()
}

function onDialogKey(event: KeyboardEvent): void {
  // ボタンの上の Enter・Space はボタンに任せる
  if ((event.key === 'Enter' || event.key === ' ') && (event.target as Element | null)?.closest?.('button')) return
  if (props.panZoom && onKey(event)) event.preventDefault()
}

defineExpose({ open, close })
</script>

<template>
  <dialog
    ref="dialog"
    class="viewer"
    :aria-label="panZoom ? `${label}を拡大して見る` : `${label}を見る`"
    @close="onClosed"
    @click="onDialogClick"
    @keydown="onDialogKey"
  >
    <div class="viewer-bar">
      <span class="viewer-title">{{ label }}</span>
      <span v-if="panZoom" class="viewer-hint">ドラッグで移動・ホイールやピンチで拡大</span>
      <div class="viewer-tools">
        <template v-if="panZoom">
          <button type="button" class="btn btn-secondary btn-icon" aria-label="縮小" @click="zoomBy(1 / 1.25)">−</button>
          <button type="button" class="btn btn-secondary zoom-level" aria-label="等倍で表示" title="等倍で表示" @click="zoomTo(1)">
            <span aria-live="polite">{{ percent }}</span>
          </button>
          <button type="button" class="btn btn-secondary btn-icon" aria-label="拡大" @click="zoomBy(1.25)">＋</button>
          <button type="button" class="btn btn-secondary" @click="fit()">全体</button>
        </template>
        <slot name="actions" />
        <button type="button" class="btn btn-secondary" @click="close">閉じる</button>
      </div>
    </div>
    <!-- 拡大・移動なし: 中身を枠いっぱいに置き、操作は中身に任せる -->
    <div v-if="!panZoom" class="viewer-viewport plain">
      <div v-if="isOpen" class="viewer-fill">
        <slot />
      </div>
    </div>
    <!-- 矢印キー・+/- で操作できるよう枠にフォーカスを置く（開いたときもここへ） -->
    <div
      v-else
      ref="viewport"
      class="viewer-viewport"
      :class="{ dragging }"
      tabindex="0"
      autofocus
      role="group"
      aria-roledescription="拡大表示"
      :aria-label="`${label}。ドラッグで移動、+ と - で拡大縮小、0 で全体、1 で等倍`"
      @wheel="onWheel"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
    >
      <div v-if="isOpen && size" class="viewer-stage" :style="stageStyle">
        <slot />
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.viewer {
  /* <dialog> の既定の枠・余白・最大幅を外して、画面いっぱいにする */
  width: 100vw;
  height: 100dvh;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: var(--color-desk);
  color: var(--color-ink);
}
.viewer[open] {
  display: flex;
  flex-direction: column;
}
.viewer::backdrop {
  background: var(--color-scrim-strong);
}

.viewer-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-3);
  padding: var(--space-2) var(--space-3);
  /* iPhone の切り欠き・角丸に操作が隠れないように */
  padding-top: max(var(--space-2), env(safe-area-inset-top));
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.viewer-title {
  font-size: var(--text-2xs);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--color-muted);
}
.viewer-hint {
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.viewer-tools {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin-left: auto;
}
.zoom-level {
  min-width: 4.5em;
  font-variant-numeric: tabular-nums;
}
@media (pointer: coarse) {
  .viewer-tools .btn {
    min-width: var(--size-tap);
    min-height: var(--size-tap);
  }
}
@media (max-width: 640px) {
  .viewer-hint {
    display: none;
  }
}

.viewer-viewport {
  position: relative;
  flex: 1;
  overflow: hidden;
  /* 指の操作はすべてこちらで受ける（ブラウザのページ拡大・スクロールと取り合わない） */
  touch-action: none;
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
}
.viewer-viewport.dragging {
  cursor: grabbing;
}
.viewer-viewport:focus-visible {
  /* 枠が画面いっぱいなので、外側のリングは画面の外に出て見えない。内側に描く */
  outline: var(--border-thick) solid var(--color-focus);
  outline-offset: calc(-1 * var(--border-thick));
}

.viewer-stage {
  position: absolute;
  top: 0;
  left: 0;
}
/* 拡大・移動なしの枠。指もホイールも中身に渡す */
.viewer-viewport.plain {
  touch-action: auto;
  cursor: auto;
  user-select: auto;
  -webkit-user-select: auto;
}
.viewer-fill {
  position: absolute;
  inset: 0;
}
/* 中身は箱いっぱいに広げる（倍率は箱の大きさで効かせるため） */
.viewer-fill > :slotted(*),
.viewer-stage > :slotted(*) {
  width: 100%;
  height: 100%;
}
</style>
