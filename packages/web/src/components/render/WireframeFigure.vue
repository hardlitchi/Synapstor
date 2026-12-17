<script setup lang="ts">
import { parseWireframe } from '@synapstor/markdown-core'
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'

import ZoomViewer from '@/components/common/ZoomViewer.vue'
import type { Size } from '@/render/panZoom'
import { DEVICE_LABEL, DEVICE_WIDTH, deviceOf, screenName } from '@/render/wireframe'
import WireNode from './WireNode.vue'

/**
 * ```wireframe の図（decisions §25）。
 *
 * 原文を markdown-core の parseWireframe で部品の木にし、WireNode で本物の DOM として組む
 * （SVG や画像にしない）。そのため本文では枠の幅で組み直され、スマホでも文字が縮まずに読める:
 * 横並び（row）は入りきらなければ折り返し、PC 向けの画面も縦に積まれる。
 * 押すと ZoomViewer の全画面で、画面の想定幅（device=、スマホ 375 / PC 1024 など）で組んだものを拡大・移動して見られる。
 * 「PC ではどう並ぶか」をスマホで確かめるのは全画面の役目。
 *
 * 生のマークアップは通さないので sanitize も v-html も無い。中の部品は押せない絵で、指やホイールは奪わない。
 */

const props = withDefaults(
  defineProps<{
    /** ```wireframe の中身 */
    code: string
    withCaption?: boolean
  }>(),
  { withCaption: true },
)

const doc = computed(() => parseWireframe(props.code))
const device = computed(() => deviceOf(doc.value.roots))
const designWidth = computed(() => DEVICE_WIDTH[device.value])
const name = computed(() => screenName(doc.value.roots))
const caption = computed(() => ['ワイヤーフレーム', name.value, DEVICE_LABEL[device.value]].filter(Boolean).join(' ／ '))

// --- 全画面 ------------------------------------------------------------------------

const viewer = ref<InstanceType<typeof ZoomViewer> | null>(null)
const size = ref<Size | null>(null)
/** 想定幅で組んだときの高さを測るための、見えない写し。測る間だけ置く。 */
const measuring = ref(false)
const measure = ref<HTMLElement | null>(null)

async function openViewer(): Promise<void> {
  if (doc.value.roots.length === 0) return
  measuring.value = true
  await nextTick()
  const height = measure.value?.offsetHeight ?? 0
  measuring.value = false
  size.value = { width: designWidth.value, height: Math.max(height, 120) }
  void viewer.value?.open()
}

function onFigureKey(event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  void openViewer()
}

/**
 * 全画面の倍率。ZoomViewer は箱の幅・高さで倍率を効かせる（中身を箱いっぱいに広げる約束）が、
 * DOM の画面は箱を広げると組み直されてしまう。そこで中は常に想定幅で組み、箱の幅との比を CSS の zoom で掛ける
 * （transform の scale と違い、文字は拡大した大きさで描き直されるのでにじまない）。
 */
const zoom = ref(1)
let observer: ResizeObserver | null = null

function watchStage(el: unknown): void {
  observer?.disconnect()
  observer = null
  if (!(el instanceof HTMLElement)) return
  observer = new ResizeObserver(() => {
    zoom.value = el.clientWidth > 0 ? el.clientWidth / designWidth.value : 1
  })
  observer.observe(el)
}

onBeforeUnmount(() => observer?.disconnect())

const warnings = computed(() => doc.value.issues)
</script>

<template>
  <figure class="figure" :class="{ bare: !withCaption }">
    <div v-if="doc.roots.length === 0" class="placeholder error">
      ワイヤーフレームを描けませんでした — 書き方を確かめてください
      <pre class="source">{{ code }}</pre>
    </div>
    <div
      v-else
      class="wf-body inline"
      :class="`wf-device-${device}`"
      :style="{ maxWidth: `${designWidth}px` }"
      title="押すと全画面で拡大して見られます"
      role="button"
      tabindex="0"
      :aria-label="`${name} のワイヤーフレームを全画面で拡大して見る`"
      @click="openViewer"
      @keydown="onFigureKey"
    >
      <WireNode v-for="(root, i) in doc.roots" :key="i" :node="root" />
    </div>

    <!-- 全画面の大きさを決めるため、想定幅で組んだ高さを測る（見えない場所に一瞬だけ置く） -->
    <div v-if="measuring" ref="measure" class="wf-body wf-measure" :style="{ width: `${designWidth}px` }" aria-hidden="true">
      <WireNode v-for="(root, i) in doc.roots" :key="i" :node="root" />
    </div>

    <figcaption v-if="withCaption" class="caption">
      <span>{{ caption }}</span>
      <span v-if="doc.roots.length > 0" class="zoom-hint" aria-hidden="true">押すと拡大</span>
    </figcaption>
    <details v-if="warnings.length > 0 || doc.truncated" class="wf-issues">
      <summary>書き方の注意 {{ warnings.length }} 件{{ doc.truncated ? '（一部を省略して表示）' : '' }}</summary>
      <ul>
        <li v-for="(issue, i) in warnings" :key="i">
          <span v-if="issue.line !== undefined">{{ issue.line }} 行目: </span>{{ issue.message }}
        </li>
      </ul>
    </details>

    <ZoomViewer ref="viewer" :label="caption" :size="size" @close="size = null">
      <div :ref="watchStage" class="wf-stage">
        <div class="wf-body" :class="`wf-device-${device}`" :style="{ width: `${designWidth}px`, zoom }">
          <WireNode v-for="(root, i) in doc.roots" :key="i" :node="root" />
        </div>
      </div>
    </ZoomViewer>
  </figure>
</template>

<style scoped>
.figure {
  margin: var(--space-4) 0;
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  padding: var(--space-4);
}
.figure.bare {
  margin: 0;
  border: 0;
  padding: 0;
}

.placeholder.error {
  font-size: var(--text-sm);
  color: var(--color-rubric);
}
.source {
  margin: var(--space-2) 0 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  white-space: pre-wrap;
}

.caption {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding-top: var(--space-2);
  border-top: var(--border-hairline) solid var(--color-rule);
  font-size: var(--text-2xs);
  letter-spacing: 0.1em;
  color: var(--color-muted);
}
.zoom-hint {
  letter-spacing: normal;
  flex-shrink: 0;
}

.wf-issues {
  margin-top: var(--space-2);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.wf-issues ul {
  margin: var(--space-1) 0 0;
  padding-left: var(--space-4);
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}

/*
 * 図の本体。本文の文字組み（.prose）を受け継がないよう、書体と大きさをここで決め直す。
 * contain で枠の外へ描かせない（部品は位置指定を持たないが、念のため）。
 */
.wf-body {
  margin: 0 auto;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  line-height: var(--leading-ui);
  color: var(--color-ink);
  contain: layout paint;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.wf-body.inline {
  cursor: zoom-in;
  border-radius: var(--radius-md);
}
/* 中の部品は押せない絵。押したら図全体（全画面を開く）に届くように */
.wf-body.inline > * {
  pointer-events: none;
}
.wf-body.inline:focus-visible {
  outline: var(--border-thick) solid var(--color-focus);
  outline-offset: var(--space-1);
}
.wf-measure {
  position: absolute;
  left: -100000px;
  top: 0;
  visibility: hidden;
}
.wf-stage {
  overflow: hidden;
  background: var(--color-desk);
}

/* --- 部品（WireNode の中なので :deep で当てる） -------------------------------- */

.wf-body :deep(.wf-screen) {
  border: var(--border-thick) solid var(--color-rule-2);
  border-radius: var(--radius-lg);
  background: var(--color-paper);
  overflow: hidden;
}
.wf-device-mobile :deep(.wf-screen) {
  border-radius: var(--radius-2xl);
}
.wf-body :deep(.wf-screen + .wf-screen) {
  margin-top: var(--space-4);
}
.wf-body :deep(.wf-screen-title) {
  padding: var(--space-1) var(--space-3);
  border-bottom: var(--border-hairline) solid var(--color-rule);
  background: var(--color-desk-2);
  font-size: var(--text-2xs);
  color: var(--color-muted);
  text-align: center;
}
.wf-body :deep(.wf-screen-body) {
  padding: var(--space-3);
}

.wf-body :deep(.wf-stack) {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}
/* 横並び。入りきらなければ折り返す（スマホで横にはみ出さない）。箱は 14rem までは伸び縮み、それより狭いと次の行へ */
.wf-body :deep(.wf-row),
.wf-body :deep(.wf-bar),
.wf-body :deep(.wf-tabs) {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.wf-body :deep(.wf-row > .wf-group),
.wf-body :deep(.wf-row > .wf-table-wrap) {
  flex: 4 1 14rem;
  align-self: stretch;
}
/* 横に並んだサイドバーは細く。折り返したら（スマホ）幅いっぱい */
.wf-body :deep(.wf-row > .wf-k-sidebar) {
  flex: 1 1 10rem;
}
.wf-body :deep(.wf-row > .wf-image) {
  flex: 1 1 10rem;
}
/* 縦に積んだ中の小さな部品は、幅いっぱいに引き伸ばさない */
.wf-body :deep(.wf-stack > .wf-badge),
.wf-body :deep(.wf-stack > .wf-check),
.wf-body :deep(.wf-stack > .wf-link),
.wf-body :deep(.wf-stack > .wf-icon),
.wf-body :deep(.wf-stack > .wf-avatar),
.wf-body :deep(.wf-stack > .wf-tab) {
  align-self: flex-start;
}
.wf-body :deep(.wf-bar) {
  padding: var(--space-2) var(--space-3);
  margin: calc(-1 * var(--space-3)) calc(-1 * var(--space-3)) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
  background: var(--color-desk);
}
.wf-body :deep(.wf-footer) {
  margin: 0 calc(-1 * var(--space-3)) calc(-1 * var(--space-3));
  border-top: var(--border-hairline) solid var(--color-rule);
  border-bottom: 0;
}
/* 画面の直下でないヘッダ・ナビは、帯ではなくただの横並び */
.wf-body :deep(.wf-group .wf-bar),
.wf-body :deep(.wf-row .wf-bar) {
  margin: 0;
  border-radius: var(--radius-sm);
}
.wf-body :deep(.wf-bar .wf-bar) {
  margin: 0;
  padding: 0;
  border: 0;
  background: none;
}
.wf-body :deep(.wf-bar-label) {
  font-weight: var(--weight-ui-strong);
  margin-right: auto;
}

.wf-body :deep(.wf-group) {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}
.wf-body :deep(.wf-card),
.wf-body :deep(.wf-list),
.wf-body :deep(.wf-modal),
.wf-body :deep(.wf-box) {
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}
.wf-body :deep(.wf-modal) {
  box-shadow: var(--shadow-md);
}
.wf-body :deep(.wf-box) {
  border-style: dashed;
}
.wf-body :deep(.wf-k-sidebar) {
  padding-right: var(--space-3);
  border-right: var(--border-hairline) solid var(--color-rule);
}
.wf-body :deep(.wf-tag) {
  align-self: flex-start;
  padding: 0 var(--space-1);
  border-radius: var(--radius-sm);
  background: var(--color-desk-2);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.wf-body :deep(.wf-heading) {
  font-weight: var(--weight-ui-strong);
}
.wf-body :deep(.wf-grid-body) {
  display: grid;
  gap: var(--space-2);
  /* 列数は gridCols で 1〜6 に丸めた数。狭い枠では 8rem を下回らないよう列を減らす */
  grid-template-columns: repeat(auto-fill, minmax(max(8rem, calc(100% / var(--wf-cols) - var(--space-2))), 1fr));
}

.wf-body :deep(.wf-list > .wf-stack) {
  gap: 0;
}
.wf-body :deep(.wf-item) {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.wf-body :deep(.wf-item:last-child) {
  border-bottom: 0;
}
.wf-body :deep(.wf-item-label) {
  margin-right: auto;
}

.wf-body :deep(.wf-title) {
  font-family: var(--font-heading);
  font-size: var(--text-md);
  font-weight: var(--font-heading-weight);
}
.wf-body :deep(.wf-text) {
  margin: 0;
  color: var(--color-ink-2);
}

.wf-body :deep(.wf-field) {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}
/* 横並びの中の入力欄は伸び縮みさせる（縦に積んだ中で flex-basis を付けると高さになってしまう） */
.wf-body :deep(.wf-row > .wf-field) {
  flex: 1 1 10rem;
}
.wf-body :deep(.wf-field-label) {
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.wf-body :deep(.wf-required) {
  color: var(--color-rubric);
}
.wf-body :deep(.wf-input) {
  display: flex;
  align-items: center;
  min-height: var(--size-control);
  padding: 0 var(--space-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  background: var(--color-paper);
}
.wf-body :deep(.wf-input-textarea) {
  align-items: flex-start;
  min-height: calc(var(--size-control) * 2.5);
  padding-top: var(--space-1);
}
.wf-body :deep(.wf-input.is-placeholder) {
  color: var(--color-muted);
}
.wf-body :deep(.wf-input-text) {
  flex: 1;
}

.wf-body :deep(.wf-check) {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}
.wf-body :deep(.wf-glyph) {
  font-family: var(--font-mono);
  color: var(--color-ink-2);
}

/* ボタンは絵。アプリのボタン（.btn）とは見分けがつくよう、線を破線にする */
.wf-body :deep(.wf-button) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  min-height: var(--size-control);
  padding: 0 var(--space-3);
  border: var(--border-hairline) dashed var(--color-ink-2);
  border-radius: var(--radius-sm);
  font-weight: var(--weight-ui-label);
}
.wf-body :deep(.wf-button.is-primary) {
  border-style: solid;
  border-color: var(--color-accent);
  background: var(--color-accent);
  color: var(--color-paper);
}
.wf-body :deep(.wf-button.is-danger) {
  border-color: var(--color-rubric);
  color: var(--color-rubric);
}
.wf-body :deep(.wf-button.is-primary.is-danger) {
  background: var(--color-rubric);
  color: var(--color-paper);
}
.wf-body :deep(.is-disabled) {
  opacity: 0.45;
}
/* 縦に積んだ中のボタンは幅いっぱい（スマホの画面でよくある形） */
.wf-body :deep(.wf-stack > .wf-button) {
  align-self: stretch;
}

.wf-body :deep(.wf-link) {
  color: var(--color-accent);
  text-decoration: underline;
}

.wf-body :deep(.wf-image) {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  aspect-ratio: 16 / 9;
  min-width: 6rem;
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  background:
    linear-gradient(to top right, transparent calc(50% - 0.5px), var(--color-rule-2) 50%, transparent calc(50% + 0.5px)),
    linear-gradient(to top left, transparent calc(50% - 0.5px), var(--color-rule-2) 50%, transparent calc(50% + 0.5px)),
    var(--color-desk-2);
}
.wf-body :deep(.wf-image-label) {
  padding: 0 var(--space-1);
  background: var(--color-desk-2);
  font-size: var(--text-xs);
  color: var(--color-muted);
}

.wf-body :deep(.wf-icon),
.wf-body :deep(.wf-avatar) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-icon-lg);
  height: var(--size-icon-lg);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  font-size: var(--text-2xs);
  color: var(--color-ink-2);
  overflow: hidden;
}
.wf-body :deep(.wf-avatar) {
  border-radius: var(--radius-round);
  background: var(--color-desk-2);
}
.wf-body :deep(.wf-icon-inline) {
  font-size: var(--text-xs);
}
.wf-body :deep(.wf-badge) {
  display: inline-block;
  padding: 0 var(--space-1);
  border-radius: var(--radius-round);
  background: var(--color-accent-100);
  color: var(--color-accent-800);
  font-size: var(--text-2xs);
}
.wf-body :deep(.wf-badge.is-danger) {
  background: var(--color-rubric-l);
  color: var(--color-rubric);
}

.wf-body :deep(.wf-divider) {
  width: 100%;
  height: 0;
  margin: var(--space-1) 0;
  background: none;
  border: 0;
  border-top: var(--border-hairline) solid var(--color-rule);
}
.wf-body :deep(.wf-spacer) {
  flex: 1;
  min-height: var(--space-3);
}

/* 注釈は画面の部品ではなく、図への書き込み。付箋のように枠の色を変える */
.wf-body :deep(.wf-note) {
  display: flex;
  gap: var(--space-2);
  padding: var(--space-2);
  border: var(--border-hairline) dashed var(--color-accent);
  border-radius: var(--radius-sm);
  background: var(--color-accent-l);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.wf-body :deep(.wf-note-mark) {
  flex-shrink: 0;
  font-weight: var(--weight-ui-strong);
  color: var(--color-accent);
}

.wf-body :deep(.wf-tabs) {
  gap: 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.wf-body :deep(.wf-tab) {
  padding: var(--space-1) var(--space-3);
  color: var(--color-muted);
}
.wf-body :deep(.wf-tab.is-active) {
  margin-bottom: calc(-1 * var(--border-hairline));
  border-bottom: var(--border-thick) solid var(--color-accent);
  color: var(--color-ink);
}

.wf-body :deep(.wf-table-wrap) {
  min-width: 0;
  overflow: hidden;
}
/* 本文の .prose table（block・横送り・余白）を受け継がないよう、表の組みかたを決め直す */
.wf-body :deep(.wf-table) {
  display: table;
  width: 100%;
  margin: 0;
  border-collapse: collapse;
  font-size: var(--text-xs);
  table-layout: fixed;
}
.wf-body :deep(.wf-table th),
.wf-body :deep(.wf-table td) {
  padding: var(--space-1) var(--space-2);
  border-bottom: var(--border-hairline) solid var(--color-rule);
  text-align: left;
  white-space: normal;
  overflow-wrap: anywhere;
}
.wf-body :deep(.wf-table th) {
  background: var(--color-desk-2);
  font-weight: var(--weight-ui-strong);
}
</style>
