<script setup lang="ts">
import type { GetNodeResponse } from '@synapstor/shared'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

import ActorLabel from '@/components/common/ActorLabel.vue'
import RenderedMarkdown from '@/components/render/RenderedMarkdown.vue'
import { kindLabel, relativeTime, STATUS_LABELS } from '@/composables/useFormat'

import { paperVars } from '@/render/design'
import { splitSlides } from '@/render/slides'
import { useDesignStore } from '@/stores/design'

/**
 * ナレッジをスライド形式で全画面表示するモーダル（<dialog>）。
 * 1 枚目にノードの表紙（表題・パス・要約）、2 枚目以降に splitSlides() で分けた本文を並べる。
 * 本文の描画は RenderedMarkdown をそのまま使うため、Mermaid・数式・ワイヤーフレーム・添付（画像・動画・音声）も動く。
 */

const props = defineProps<{
  node: GetNodeResponse['node']
  body: string
}>()

const emit = defineEmits<{ close: [] }>()

/** スライドのデザイン（decisions §42）。スライドは独自の大きさで組むので、色と書体だけを当てる。 */
const designs = useDesignStore()
void designs.ensure()
const slideDesign = computed(() => designs.varsFor(props.node.tags, { slide: true }))
/** 表と段落の型（decisions §43）。スライドでは色だけ（RenderedMarkdown の slide）。 */
const slideBlockDesign = computed(() => designs.resolve(props.node.tags).design)

const dialog = ref<HTMLDialogElement | null>(null)
const shell = ref<HTMLElement | null>(null)
const stageBody = ref<HTMLElement | null>(null)
const isOpen = ref(false)
const index = ref(0)
const tocOpen = ref(false)
const isFullscreen = ref(false)
let returnFocus: HTMLElement | null = null

type SlideItem =
  | { kind: 'cover'; title: string }
  | { kind: 'content'; title: string; markdown: string }

const slides = computed<SlideItem[]>(() => {
  const nodeTitle = props.node.title ?? props.node.path
  const cover: SlideItem = { kind: 'cover', title: nodeTitle }
  const chunks = splitSlides(props.body).map((chunk, i) => ({
    kind: 'content' as const,
    title: chunk.title ?? `${nodeTitle} (${i + 1})`,
    markdown: chunk.markdown,
  }))
  return [cover, ...chunks]
})

const currentSlide = computed(() => slides.value[index.value] ?? slides.value[0])

const total = computed(() => slides.value.length)
const statusLabel = computed(() => (props.node.status === 'active' ? null : (STATUS_LABELS[props.node.status] ?? props.node.status)))
const canFullscreen = computed(() => typeof document !== 'undefined' && document.fullscreenEnabled)

function go(next: number): void {
  // 動画・音声は差し替えで DOM から外れると止まるが、止まらないブラウザもあるので明示して止める
  for (const media of Array.from(stageBody.value?.querySelectorAll<HTMLMediaElement>('video, audio') ?? [])) media.pause()
  index.value = Math.max(0, Math.min(total.value - 1, next))
  tocOpen.value = false
  if (stageBody.value) stageBody.value.scrollTop = 0
}

async function open(): Promise<void> {
  if (!dialog.value || dialog.value.open) return
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  index.value = 0
  tocOpen.value = false
  isOpen.value = true
  dialog.value.showModal()
  await nextTick()
  dialog.value.focus()
}

function close(): void {
  const fs = document.fullscreenElement
  if (fs && (fs === shell.value || fs === dialog.value)) {
    void document.exitFullscreen().catch(() => undefined)
  }
  dialog.value?.close()
}

function onClosed(): void {
  isOpen.value = false
  tocOpen.value = false
  returnFocus?.focus()
  returnFocus = null
  emit('close')
}

function onDialogClick(event: MouseEvent): void {
  if (event.target === dialog.value) close()
}

async function toggleFullscreen(): Promise<void> {
  if (!canFullscreen.value) return
  if (document.fullscreenElement) {
    await document.exitFullscreen().catch(() => undefined)
    return
  }
  // showModal() 中の <dialog> 自身への requestFullscreen() はブラウザによって top-layer が競合することがあるため、
  // 内側の .slide-shell を優先して全画面化し、失敗時のみ <dialog> へフォールバックする。
  const target = shell.value ?? dialog.value
  if (!target) return
  try {
    await target.requestFullscreen()
  } catch {
    if (target !== dialog.value && dialog.value) {
      await dialog.value.requestFullscreen().catch(() => undefined)
    }
  }
}

function onFullscreenChange(): void {
  const fs = document.fullscreenElement
  isFullscreen.value = fs !== null && (fs === shell.value || fs === dialog.value)
}

function onSlideContentClick(event: MouseEvent): void {
  const anchor = (event.target as Element | null)?.closest?.('a')
  const href = anchor?.getAttribute('href') ?? ''
  if (href.startsWith('/n/')) close()
}

function onDialogKey(event: KeyboardEvent): void {
  if (event.metaKey || event.ctrlKey || event.altKey) return
  const target = event.target as Element | null
  if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
  if ((event.key === 'Enter' || event.key === ' ') && target?.closest?.('button')) return
  // 動画・音声の操作（← → でシーク、空白で再生）とぶつけない
  if (target?.closest?.('video, audio')) return

  if (event.key === 'Escape' && tocOpen.value) {
    event.preventDefault()
    tocOpen.value = false
    return
  }
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === ' ') {
    event.preventDefault()
    go(index.value + 1)
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp' || event.key === 'PageUp') {
    event.preventDefault()
    go(index.value - 1)
  } else if (event.key === 'Home') {
    event.preventDefault()
    go(0)
  } else if (event.key === 'End') {
    event.preventDefault()
    go(total.value - 1)
  } else if ((event.key === 'f' || event.key === 'F') && canFullscreen.value) {
    event.preventDefault()
    toggleFullscreen()
  }
}

watch(
  () => props.node.id,
  () => {
    index.value = 0
    tocOpen.value = false
  },
)

if (typeof document !== 'undefined') {
  document.addEventListener('fullscreenchange', onFullscreenChange)
  onBeforeUnmount(() => document.removeEventListener('fullscreenchange', onFullscreenChange))
}

defineExpose({ open, close })
</script>

<template>
  <dialog
    ref="dialog"
    class="slide-viewer"
    aria-label="スライド表示"
    tabindex="-1"
    @close="onClosed"
    @click="onDialogClick"
    @keydown="onDialogKey"
  >
    <div v-if="isOpen && currentSlide" ref="shell" class="slide-shell" :class="{ 'is-fullscreen': isFullscreen }">
      <div class="slide-stage">
        <article
          ref="stageBody"
          class="slide-card"
          :class="{ 'is-cover': currentSlide.kind === 'cover' }"
          :style="paperVars(slideDesign)"
          @click="onSlideContentClick"
        >
          <template v-if="currentSlide.kind === 'cover'">
            <div class="cover-inner">
              <p class="cover-path">{{ node.path }}</p>
              <h1 class="display cover-title">{{ currentSlide.title }}</h1>
              <p class="cover-byline">
                <span>{{ kindLabel(node.kind) }}</span>
                <span v-if="statusLabel">· {{ statusLabel }}</span>
                <span class="tnum">· r{{ node.rev }}</span>
                <span>·</span>
                <ActorLabel :actor="node.author" />
                <span class="tnum">· {{ relativeTime(node.updated_at) }}</span>
              </p>
              <p v-if="node.tldr" class="cover-tldr">{{ node.tldr }}</p>
            </div>
          </template>
          <template v-else>
            <div class="slide-body">
              <RenderedMarkdown
                :body="currentSlide.markdown"
                :base-path="node.path"
                :design-vars="slideDesign"
                :design="slideBlockDesign"
                slide
              />
            </div>
          </template>
          <footer class="slide-foot">
            <span class="foot-path">{{ node.path }}</span>
            <span class="tnum">{{ index + 1 }} / {{ total }}</span>
          </footer>
        </article>
      </div>

      <nav v-if="tocOpen" class="slide-toc" aria-label="スライド一覧">
        <ol>
          <li v-for="(item, i) in slides" :key="i">
            <button type="button" class="toc-item" :class="{ active: i === index }" @click="go(i)">
              <span class="toc-num tnum">{{ i + 1 }}</span>
              <span class="toc-label">{{ item.title }}</span>
            </button>
          </li>
        </ol>
      </nav>

      <div class="slide-bar" role="toolbar" aria-label="スライド操作">
        <button type="button" class="bar-btn" :disabled="index === 0" @click="go(index - 1)">前へ</button>
        <span class="bar-count tnum" aria-live="polite">{{ index + 1 }} / {{ total }}</span>
        <button type="button" class="bar-btn" :disabled="index === total - 1" @click="go(index + 1)">次へ</button>
        <span class="bar-sep" aria-hidden="true" />
        <button type="button" class="bar-btn" :aria-expanded="tocOpen" @click="tocOpen = !tocOpen">目次</button>
        <button v-if="canFullscreen" type="button" class="bar-btn" @click="toggleFullscreen">
          {{ isFullscreen ? '全画面を解除' : '全画面' }}
        </button>
        <button type="button" class="bar-btn" @click="close">閉じる</button>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.slide-viewer {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100dvh;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: var(--color-scrim-strong);
  color: var(--color-ink);
  font-family: var(--font-ui);
}
.slide-viewer:focus {
  outline: none;
}
.slide-viewer::backdrop {
  background: var(--color-scrim-strong);
}
.slide-shell {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  padding: var(--space-4) var(--space-4) var(--space-12);
  box-sizing: border-box;
}
.slide-stage {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.slide-card {
  display: flex;
  flex-direction: column;
  width: min(var(--size-slide), 100%);
  height: 100%;
  background: var(--design-paper, var(--color-paper));
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  border-top: var(--border-band) solid var(--color-accent);
  padding: clamp(24px, 3.5vh, 56px) clamp(24px, 4.5vw, 88px);
  box-sizing: border-box;
  overflow-y: auto;
}
.slide-shell.is-fullscreen,
.slide-shell:fullscreen,
.slide-viewer:fullscreen .slide-shell {
  background: var(--color-scrim-strong);
  padding: 0 0 var(--space-12);
}
.slide-shell.is-fullscreen .slide-card,
.slide-shell:fullscreen .slide-card,
.slide-viewer:fullscreen .slide-card {
  width: 100%;
  height: 100%;
  max-width: none;
  border-radius: 0;
  box-shadow: none;
}
.slide-card.is-cover {
  border-bottom: var(--border-band) solid var(--color-accent);
}
.cover-inner {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
}
.cover-path {
  margin: 0 0 var(--space-2);
  font-family: var(--font-mono);
  font-size: clamp(12px, 10px + 0.25vw, 15px);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.cover-title {
  margin: 0 0 clamp(12px, 1.5vh, 24px);
  font-size: clamp(32px, 20px + 2vw, 60px);
  line-height: var(--leading-display);
  overflow-wrap: anywhere;
}
.cover-byline {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin: 0 0 clamp(16px, 2vh, 32px);
  font-size: clamp(12px, 10px + 0.25vw, 15px);
  color: var(--color-muted);
}
.cover-tldr {
  margin: 0;
  font-family: var(--font-body);
  font-size: clamp(16.5px, 12px + 0.5vw, 24px);
  line-height: 1.55;
  color: var(--color-ink-2);
  border-left: var(--border-marker) solid var(--color-accent);
  padding-left: var(--space-4);
}
.slide-body {
  flex: 1;
}
/* スライド表示では読み物（1.9）より行間を締め、画面幅に応じて本文・見出しを拡大する */
.slide-body :deep(.prose) {
  font-size: clamp(16.5px, 12px + 0.5vw, 24px);
  line-height: 1.55;
}
.slide-body :deep(.prose h2) {
  font-size: clamp(24px, 16px + 1vw, 36px);
  line-height: 1.25;
  margin: 1.1em 0 0.45em;
}
.slide-body :deep(.prose h3) {
  font-size: clamp(20px, 14px + 0.7vw, 28px);
  line-height: 1.3;
  margin: 0.9em 0 0.4em;
}
.slide-body :deep(.prose h4) {
  font-size: clamp(17px, 13px + 0.5vw, 23px);
  line-height: 1.35;
  margin: 0.8em 0 0.35em;
}
.slide-body :deep(.prose > :first-child) {
  margin-top: 0;
}
.slide-body :deep(.prose p),
.slide-body :deep(.prose ul),
.slide-body :deep(.prose ol) {
  margin-bottom: 0.65em;
}
.slide-body :deep(.prose li) {
  margin: 0.25em 0;
}
.slide-body :deep(.prose blockquote) {
  margin: 0.75em 0;
  padding: 0.4em 0 0.4em 1em;
}
.slide-body :deep(.prose pre) {
  font-size: 0.85em;
  line-height: 1.5;
  margin: 0.75em 0;
  padding: 0.75em 1em;
}
.slide-body :deep(.prose table) {
  font-size: 0.9em;
  margin: 0.75em 0;
}
.slide-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-4);
  margin-top: clamp(16px, 2vh, 32px);
  padding-top: var(--space-3);
  border-top: var(--border-hairline) solid var(--color-rule);
  font-size: clamp(11px, 10px + 0.15vw, 14px);
  color: var(--color-muted);
}
.foot-path {
  font-family: var(--font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.slide-bar {
  position: fixed;
  left: 50%;
  bottom: var(--space-4);
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-2xl);
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  box-shadow: var(--shadow-md);
}
.bar-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: var(--weight-ui-label);
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-md);
  cursor: pointer;
}
.bar-btn:hover:not(:disabled) {
  background: var(--color-desk-3);
}
.bar-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.bar-count {
  font-size: var(--text-xs);
  color: var(--color-muted);
  padding: 0 var(--space-1);
}
.bar-sep {
  width: var(--size-hairline);
  height: var(--size-icon-sm);
  background: var(--color-rule-2);
}
.slide-toc {
  position: fixed;
  left: 50%;
  bottom: 56px;
  transform: translateX(-50%);
  width: min(440px, calc(100vw - 32px));
  max-height: 60dvh;
  overflow-y: auto;
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  padding: var(--space-2);
}
.slide-toc ol {
  margin: 0;
  padding: 0;
  list-style: none;
}
.toc-item {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  width: 100%;
  text-align: left;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  padding: var(--space-2);
  border-radius: var(--radius-md);
  cursor: pointer;
}
.toc-item:hover {
  background: var(--color-desk-3);
}
.toc-item.active {
  background: var(--color-accent-l);
  color: var(--color-accent-d);
  font-weight: var(--weight-ui-strong);
}
.toc-num {
  color: var(--color-muted);
  flex: none;
}
.toc-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (max-width: 720px) {
  .slide-shell {
    padding: var(--space-2) var(--space-2) var(--space-12);
  }
  .slide-card {
    height: 100%;
    padding: var(--space-6) var(--space-4);
  }
}
</style>
