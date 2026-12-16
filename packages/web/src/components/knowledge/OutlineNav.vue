<script setup lang="ts">
import type { OutlineEntry } from '@synapstor/shared'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'

/**
 * 右の情報欄の目次。本文の見出しへ飛ぶのと、いま読んでいる節に印を付けるのを受け持つ。
 * 長い文書ほど要るものなので、情報欄の上のほう（タグの下）に置き、長ければ目次の中だけでスクロールさせる。
 */

const props = defineProps<{ outline: OutlineEntry[] }>()

const emit = defineEmits<{
  /** 見出しへ飛ぶ直前。目次をシート（狭い画面の「目次」ボタン）に入れているとき、閉じてから動かすため。 */
  jump: [anchor: string]
}>()

/** 情報欄とシートの 2 か所に同時に出るので、見出しの id は固定にせず振る。 */
const titleId = useId()

/**
 * 本文の題（h1）は本文の上の見出しと同じなので、目次では一番浅い段を左端にそろえるだけにする。
 * 深さの差をそのまま字下げにすると、h3 から始まる文書が最初から右に寄ってしまうため。
 */
const minDepth = computed(() => Math.min(...props.outline.map((entry) => entry.depth)))

const active = ref<string | null>(null)
const listEl = ref<HTMLElement | null>(null)

/** 見出しがこの高さより上に来たら「その節を読んでいる」とみなす。画面の上端ちょうどだと、飛んだ直後に 1 つ前の節が光ることがあるため少し下げる。 */
const READ_LINE = 120

function headingOf(anchor: string): HTMLElement | null {
  return document.getElementById(anchor)
}

/**
 * いまの節を決める。本文は広い画面では本文欄の中で、狭い画面ではページ全体でスクロールするので、
 * どちらのスクロールにも反応できるよう、見出しの画面上の位置だけで決める（スクロールする箱を知らなくてよい）。
 */
function updateActive(): void {
  let current: string | null = null
  for (const entry of props.outline) {
    const el = headingOf(entry.anchor)
    if (!el) continue
    if (el.getBoundingClientRect().top <= READ_LINE) current = entry.anchor
    else break
  }
  active.value = current ?? props.outline[0]?.anchor ?? null
}

let frame = 0
function onScroll(): void {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    updateActive()
  })
}

onMounted(() => {
  // scroll は泡立たないので capture で拾う（本文欄・ページのどちらのスクロールでも届く）
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  window.addEventListener('resize', onScroll, { passive: true })
  void nextTick(updateActive)
})
onBeforeUnmount(() => {
  document.removeEventListener('scroll', onScroll, { capture: true })
  window.removeEventListener('resize', onScroll)
  if (frame) cancelAnimationFrame(frame)
})

// 別のノードへ移ったら本文の描き直しを待ってから見直す
watch(
  () => props.outline,
  () => void nextTick(updateActive),
)

// 目次が長くて中でスクロールしているとき、光っている行を目次の見える範囲に入れておく
watch(active, async (anchor) => {
  await nextTick()
  const list = listEl.value
  const item = anchor ? list?.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(anchor)}"]`) : null
  if (!list || !item || list.scrollHeight <= list.clientHeight) return
  const top = item.offsetTop - list.offsetTop
  if (top < list.scrollTop || top + item.offsetHeight > list.scrollTop + list.clientHeight) {
    list.scrollTop = top - list.clientHeight / 2
  }
})

/**
 * 見出しへ飛ぶ。素の `#anchor` のままだと履歴に 1 件ずつ積まれ、戻るボタンで節を戻ることになるので、
 * URL の # は置き換えにとどめる（共有したときにその節を指せるようには残す）。修飾キー付きはブラウザに任せる。
 */
function jump(event: MouseEvent, anchor: string): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const el = headingOf(anchor)
  if (!el) return
  event.preventDefault()
  emit('jump', anchor)
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })
  history.replaceState(history.state, '', `#${encodeURIComponent(anchor)}`)
  active.value = anchor
}
</script>

<template>
  <nav class="block toc" :aria-labelledby="titleId">
    <h2 :id="titleId" class="kicker">目次</h2>
    <ol ref="listEl" class="outline">
      <li
        v-for="entry in outline"
        :key="entry.anchor"
        :data-anchor="entry.anchor"
        :style="{ paddingLeft: `calc(${entry.depth - minDepth} * var(--space-3))` }"
      >
        <a
          :href="`#${entry.anchor}`"
          class="toc-link"
          :class="{ active: active === entry.anchor }"
          :aria-current="active === entry.anchor ? 'location' : undefined"
          @click="jump($event, entry.anchor)"
        >{{ entry.text }}</a>
      </li>
    </ol>
  </nav>
</template>

<style scoped>
.kicker {
  margin: 0 0 var(--space-2);
}

.outline {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}

.toc-link {
  display: block;
  padding: 2px 0 2px var(--space-2);
  border-left: var(--border-thick) solid transparent;
  color: var(--color-ink-2);
  text-decoration: none;
  line-height: var(--leading-ui);
  overflow-wrap: anywhere;
}
.toc-link:hover {
  color: var(--color-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
/* いま読んでいる節。木の行と同じく左の縦線だけを金にする（design.md 金の用途 1「いま選んでいるもの」）。塗らない */
.toc-link.active {
  color: var(--color-ink);
  border-left-color: var(--color-accent);
}

/* 広い画面では情報欄が本文の横に貼り付く。長い目次で下の欄（つながり・添付）が画面の外へ押し出されないよう、目次の中だけでスクロールさせる */
@media (min-width: 1101px) {
  .outline {
    max-height: 45vh;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
}

/* 指で押す画面では行の高さを取って押し間違いを減らす */
@media (pointer: coarse) {
  .toc-link {
    padding-top: var(--space-2);
    padding-bottom: var(--space-2);
  }
}
</style>
