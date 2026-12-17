<script setup lang="ts">
import type { DiffResponse, NodeMeta, Revision, RevisionSummary } from '@synapstor/shared'
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import DiffView from '@/components/diff/DiffView.vue'
import MetaChangeList from '@/components/diff/MetaChangeList.vue'
import PaneResizer from '@/components/layout/PaneResizer.vue'
import RenderedMarkdown from '@/components/render/RenderedMarkdown.vue'
import { formatDateTime, relativeTime, REVISION_STATE_LABELS } from '@/composables/useFormat'
import { usePaneWidth, widthVar } from '@/composables/usePaneWidth'

/**
 * 版の一覧（/n/:id/history）。
 *
 * 版は全文スナップショットの追記だけで、消えない（decisions §6）。ここでは
 * 2 つの版を選んで差分を見るか、1 つの版の本文をそのまま読む。
 * 提案・却下の版も並べるのは、「誰が何を変えようとしたか」も履歴の一部だから。
 */

const route = useRoute()

const listEl = ref<HTMLElement | null>(null)
const listWidth = usePaneWidth('history-list', null, { min: 260, max: 640 })
const nodeId = computed(() => String(route.params.id ?? ''))

const node = ref<NodeMeta | null>(null)
const revisions = ref<RevisionSummary[]>([])
const error = ref<string | null>(null)
/** 続きの版を読むときの before_rev。null なら最後まで読んだ。 */
const nextBeforeRev = ref<number | null>(null)
const loadingMore = ref(false)

/** 1 回に読む版の数。API の上限（list_revisions と同じ 50）に合わせる。 */
const PAGE_SIZE = 50

const fromRev = ref<number | null>(null)
const toRev = ref<number | null>(null)
const diff = ref<DiffResponse | null>(null)
const diffError = ref<string | null>(null)

/** 本文を読む版。null なら差分を出す。 */
const reading = ref<Revision | null>(null)

async function load(): Promise<void> {
  error.value = null
  try {
    const [nodeResponse, list] = await Promise.all([api().getNode(nodeId.value), api().listRevisions(nodeId.value, { limit: PAGE_SIZE })])
    node.value = nodeResponse.node
    revisions.value = list.items
    nextBeforeRev.value = list.next_before_rev
    // 既定は「いちばん新しい版（提案を含む）と、その前の適用済みの版」。
    // 適用済みが 1 つしかないノードでも、積まれている変更提案の中身がすぐ見えるように
    const newest = list.items[0]
    const before = newest ? list.items.find((rev) => rev.rev < newest.rev && rev.state === 'applied') : undefined
    toRev.value = newest?.rev ?? null
    fromRev.value = before?.rev ?? newest?.rev ?? null
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

watch(nodeId, () => void load(), { immediate: true })

/** 古い版の続き。版の多いノードで最初の表示を重くしないよう、ページごとに読む。 */
async function loadMore(): Promise<void> {
  if (nextBeforeRev.value === null || loadingMore.value) return
  loadingMore.value = true
  try {
    const list = await api().listRevisions(nodeId.value, { limit: PAGE_SIZE, before_rev: nextBeforeRev.value })
    revisions.value = [...revisions.value, ...list.items]
    nextBeforeRev.value = list.next_before_rev
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loadingMore.value = false
  }
}

watch([fromRev, toRev], async ([from, to]) => {
  diff.value = null
  diffError.value = null
  if (from === null || to === null) return
  try {
    diff.value = await api().diff(nodeId.value, Math.min(from, to), Math.max(from, to))
  } catch (e) {
    diffError.value = e instanceof Error ? e.message : String(e)
  }
})

/**
 * 行の「比べる」: 押した版を新しい側にして、その 1 つ前の版と比べる。
 * 2 つの番号を別々に選ばせるより、ほとんどの用途（この版で何が変わったか）に 1 押しで届く。
 */
function compareWithPrevious(rev: RevisionSummary): void {
  reading.value = null
  const older = revisions.value.filter((candidate) => candidate.rev < rev.rev && candidate.state === 'applied')[0]
  toRev.value = rev.rev
  fromRev.value = older?.rev ?? rev.rev
}

async function read(rev: RevisionSummary): Promise<void> {
  const response = await api().getRevision(rev.id)
  reading.value = response.revision
}

const revOptions = computed(() => revisions.value.map((rev) => rev.rev))
</script>

<template>
  <div class="history">
    <header class="head">
      <RouterLink :to="`/n/${nodeId}`" class="btn btn-ghost">← 本文へ</RouterLink>
      <div class="titles">
        <h1 class="title">版</h1>
        <p v-if="node" class="mono">{{ node.path }} <span class="muted">· いまは r{{ node.rev }}</span></p>
      </div>
    </header>

    <p v-if="error" class="error">{{ error }}</p>

    <div v-else class="body" :style="widthVar('--list-w', listWidth)">
      <section ref="listEl" class="list" aria-label="版の一覧">
        <ol class="revs" role="list">
          <li v-for="rev in revisions" :key="rev.id" class="rev" :class="[`state-${rev.state}`, { sel: rev.rev === toRev && !reading, current: node && rev.id === node.head_revision_id }]">
            <div class="rev-top">
              <span class="rev-no tnum">r{{ rev.rev }}</span>
              <span class="rev-state">{{ REVISION_STATE_LABELS[rev.state] }}</span>
              <span v-if="node && rev.id === node.head_revision_id" class="rev-head">いまの版</span>
              <span class="spacer" />
              <span class="rev-time tnum" :title="formatDateTime(rev.created_at)">{{ relativeTime(rev.created_at) }}</span>
            </div>
            <p class="rev-message">{{ rev.message ?? '（理由なし）' }}</p>
            <div class="rev-foot">
              <ActorLabel :actor="rev.author" :sponsor="rev.sponsor" />
              <span class="source">{{ rev.source }}</span>
              <span class="spacer" />
              <button type="button" class="btn btn-ghost small" @click="compareWithPrevious(rev)">比べる</button>
              <button type="button" class="btn btn-ghost small" @click="read(rev)">読む</button>
            </div>
          </li>
        </ol>
        <button v-if="nextBeforeRev !== null" type="button" class="btn btn-ghost more" :disabled="loadingMore" @click="loadMore">
          {{ loadingMore ? '読んでいます…' : 'もっと古い版' }}
        </button>
      </section>

      <PaneResizer v-model="listWidth" class="resize-list" :min="260" :max="640" :measure="() => listEl?.offsetWidth ?? 0" label="版の一覧の幅" />
      <section class="view">
        <template v-if="reading">
          <div class="view-head">
            <span class="kicker no-caps">r{{ reading.rev }} の本文</span>
            <button type="button" class="btn btn-ghost small" @click="reading = null">差分に戻る</button>
          </div>
          <article class="sheet reading">
            <RenderedMarkdown :body="reading.body" :base-path="reading.path" />
          </article>
        </template>

        <template v-else>
          <div class="view-head">
            <label class="pick">
              <span class="kicker">古い版</span>
              <select v-model.number="fromRev" class="input select">
                <option v-for="rev in revOptions" :key="rev" :value="rev">r{{ rev }}</option>
              </select>
            </label>
            <span class="arrow" aria-hidden="true">→</span>
            <label class="pick">
              <span class="kicker">新しい版</span>
              <select v-model.number="toRev" class="input select">
                <option v-for="rev in revOptions" :key="rev" :value="rev">r{{ rev }}</option>
              </select>
            </label>
          </div>
          <p v-if="diffError" class="error">{{ diffError }}</p>
          <template v-else-if="diff">
            <MetaChangeList :changes="diff.meta_changes" />
            <DiffView :diff="diff.diff" :caption="`r${diff.from_rev} → r${diff.to_rev}`" />
          </template>
          <p v-else-if="fromRev === null" class="muted">版がありません</p>
        </template>
      </section>
    </div>
  </div>
</template>

<style scoped>
.history {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.head {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-6);
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.head .btn {
  text-decoration: none;
}
.titles {
  min-width: 0;
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.mono {
  margin: 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.muted {
  color: var(--color-muted);
  font-family: var(--font-ui);
}

.body {
  display: grid;
  grid-template-columns: var(--list-w, var(--size-picker)) minmax(0, 1fr);
  gap: var(--space-6);
  padding: var(--space-6);
  align-items: start;
  position: relative;
}
/* 一覧の幅は境目（gap の真ん中）のつまみで変えられる（端末ごとに保存）。1 列になる狭い画面では出さない */
.resize-list {
  left: calc(var(--space-6) + var(--list-w, var(--size-picker)) + var(--space-6) / 2);
}

.more {
  margin: var(--space-3) auto;
  display: block;
}
.revs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}
.rev {
  padding: var(--space-3);
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.rev.sel {
  background: var(--color-accent-l);
  box-shadow: inset var(--border-thick) 0 0 var(--color-accent);
}
.rev-top,
.rev-foot {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.rev-no {
  font-family: var(--font-mono);
  color: var(--color-ink);
  font-weight: var(--weight-ui-strong);
}
.state-proposed .rev-state {
  color: var(--color-accent-d);
}
.state-rejected .rev-state,
.state-conflicted .rev-state {
  color: var(--color-rubric);
}
.rev-head {
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.rev-message {
  margin: var(--space-1) 0;
  font-size: var(--text-sm);
}
.source {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
}
.small {
  font-size: var(--text-xs);
  padding: 0 var(--space-2);
  min-height: var(--size-control-xs);
}

.view {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-width: 0;
}
.view-head {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  flex-wrap: wrap;
}
.pick {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.select {
  min-width: var(--size-field);
}
.arrow {
  padding-bottom: var(--space-2);
  color: var(--color-muted);
}
.reading {
  padding: var(--space-8);
}

.error {
  color: var(--color-rubric);
  padding: var(--space-4) var(--space-6);
}

@media (max-width: 900px) {
  .body {
    grid-template-columns: minmax(0, 1fr);
    padding: var(--space-4);
  }
  .resize-list {
    display: none;
  }
  .head {
    padding: var(--space-3) var(--space-4);
  }
  .reading {
    padding: var(--space-4);
  }
}
</style>
