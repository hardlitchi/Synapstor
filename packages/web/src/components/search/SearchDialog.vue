<script setup lang="ts">
import type { NodeSummary } from '@synapstor/shared'
import { nextTick, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'

import { api } from '@/api'
import { kindLabel, STATUS_LABELS } from '@/composables/useFormat'
import { useUiStore } from '@/stores/ui'

/**
 * ⌘K の検索ダイアログ。ナレッジ全体を search API（GET /api/nodes?query=）でさがす。
 *
 * 検索そのものはサーバーの仕事（FTS5 trigram、decisions §17）。画面は打つたびに
 * 少し待ってから問い合わせるだけで、手もとで絞り込み直さない。サーバーと
 * エージェントの search_index が同じ結果を返すことを、人の画面でも崩さないため。
 */

const emit = defineEmits<{ close: [] }>()

const router = useRouter()
const ui = useUiStore()

const query = ref(ui.searchSeed)
const results = ref<NodeSummary[]>([])
const active = ref(0)
const loading = ref(false)
const error = ref<string | null>(null)
const input = ref<HTMLInputElement | null>(null)

let timer: ReturnType<typeof setTimeout> | null = null
let ticket = 0

/** 打つたびに投げると、遅れて返った古い結果で上書きされうる。番号で最新だけを採る。 */
async function search(text: string): Promise<void> {
  const mine = ++ticket
  if (!text.trim()) {
    results.value = []
    loading.value = false
    return
  }
  loading.value = true
  try {
    const response = await api().listNodes({ query: text.trim(), limit: 20 })
    if (mine !== ticket) return
    results.value = response.items
    active.value = 0
    error.value = null
  } catch (e) {
    if (mine !== ticket) return
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (mine === ticket) loading.value = false
  }
}

watch(query, (text) => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void search(text), 180)
}, { immediate: true })

onMounted(async () => {
  await nextTick()
  input.value?.focus()
  input.value?.select()
})

function go(item: NodeSummary | undefined): void {
  if (!item) return
  emit('close')
  void router.push(`/n/${item.id}`)
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    active.value = Math.min(active.value + 1, results.value.length - 1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    active.value = Math.max(active.value - 1, 0)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    go(results.value[active.value])
  } else if (event.key === 'Escape') {
    emit('close')
  }
}
</script>

<template>
  <div class="dialog-backdrop backdrop" @click.self="emit('close')">
    <div class="dialog search" role="dialog" aria-modal="true" aria-label="ナレッジをさがす">
      <div class="field-row">
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></svg>
        <input
          ref="input"
          v-model="query"
          class="query"
          type="search"
          placeholder="パス・表題・要約・本文・タグでさがす"
          spellcheck="false"
          @keydown="onKey"
        />
        <span class="kbd">Esc</span>
      </div>

      <p v-if="error" class="note error">{{ error }}</p>
      <p v-else-if="query.trim() && !loading && results.length === 0" class="note">見つかりません</p>
      <p v-else-if="!query.trim()" class="note">2 文字以上で全文をさがします。↑↓ で選び、Enter で開きます。</p>

      <ul v-if="results.length" class="results" role="listbox">
        <li v-for="(item, index) in results" :key="item.id" role="option" :aria-selected="index === active">
          <button type="button" class="row-item result" :class="{ sel: index === active }" @mouseenter="active = index" @click="go(item)">
            <span class="result-main">
              <span class="result-title">{{ item.title ?? item.path }}</span>
              <span class="result-path">{{ item.path }}</span>
              <span class="result-tldr">{{ item.tldr }}</span>
            </span>
            <span class="result-side">
              <span>{{ kindLabel(item.kind) }}</span>
              <span v-if="item.status !== 'active'">{{ STATUS_LABELS[item.status] }}</span>
            </span>
          </button>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
/* 結果が増えても入力欄の位置が動かないよう、中央ではなく上寄せにする */
.backdrop {
  place-items: start center;
  padding-top: 12vh;
}

.search {
  width: min(var(--size-dialog-lg), calc(100vw - 2 * var(--space-4)));
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  max-height: 70vh;
}

.field-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-bottom: var(--border-hairline) solid var(--color-rule-2);
}
.field-row svg {
  width: var(--size-icon);
  height: var(--size-icon);
  fill: none;
  stroke: var(--color-muted);
  stroke-width: 1.5;
  stroke-linecap: round;
  flex: none;
}
/* type=search の既定の消去ボタン（ブラウザの青い ×）は机の色に合わないので消す。Esc で閉じられる */
.query::-webkit-search-cancel-button {
  appearance: none;
}
.query {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  font-family: var(--font-ui);
  font-size: var(--text-md);
  color: var(--color-ink);
  outline: none;
}

.note {
  margin: 0;
  padding: var(--space-3) var(--space-4);
  font-size: var(--text-sm);
  color: var(--color-muted);
}
.note.error {
  color: var(--color-rubric);
}

.results {
  list-style: none;
  margin: 0;
  padding: var(--space-1);
  overflow-y: auto;
}
.result {
  align-items: flex-start;
  padding: var(--space-2) var(--space-3);
}
.result-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.result-title {
  font-weight: var(--weight-ui-label);
}
.result-path {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.result-tldr {
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  font-weight: var(--weight-body);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.result-side {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  font-size: var(--text-2xs);
  color: var(--color-muted);
  font-weight: var(--weight-body);
}

@media (max-width: 720px) {
  .backdrop {
    padding-top: var(--space-4);
  }
  .search {
    max-height: calc(100dvh - 2 * var(--space-4));
  }
}
</style>
