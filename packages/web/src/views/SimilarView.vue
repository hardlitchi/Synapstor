<script setup lang="ts">
import { createTwoFilesPatch } from '@synapstor/markdown-core'
import type { GetNodeResponse, SimilarPairsResponse } from '@synapstor/shared'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import DiffView from '@/components/diff/DiffView.vue'
import { kindLabel, STATUS_LABELS } from '@/composables/useFormat'
import { LEVEL_LABELS, measureNote, nameOfSimilar } from '@/composables/useSimilarity'

/**
 * 重複の候補（/similar）と、2 つのナレッジを比べる画面（/similar?a=&b=）。decisions §27。
 *
 * 近さの数値は目安でしかないので、ここでは本文を並べて人が決める。決めかたは 3 つだけ:
 *   - まとめる: 残す側に相手の本文を節として足し、相手を保管する（1 操作。途中で片方だけ残る事故を避ける）
 *   - 別物として扱う: 以後この組を候補に出さない（取り消せる）
 *   - 何もしない: 画面を離れるだけ。候補は残る
 * どれもエージェントには出さない（統合・保管は人が決める。adr 0018 のデビルズアドボケイトの条件）。
 */

const route = useRoute()
const router = useRouter()

const aId = computed(() => (typeof route.query.a === 'string' && route.query.a !== '' ? route.query.a : null))
const bId = computed(() => (typeof route.query.b === 'string' && route.query.b !== '' ? route.query.b : null))
const comparing = computed(() => aId.value !== null && bId.value !== null)
const showDismissed = computed(() => route.query.dismissed === '1')

const pairs = ref<SimilarPairsResponse | null>(null)
const error = ref<string | null>(null)
const loading = ref(false)

async function loadPairs(): Promise<void> {
  loading.value = true
  try {
    pairs.value = await api().similarPairs({ include_dismissed: showDismissed.value, limit: 100 })
    error.value = null
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

const a = ref<GetNodeResponse | null>(null)
const b = ref<GetNodeResponse | null>(null)
const score = ref<{ score: number; level: string | null; dismissed: boolean } | null>(null)

async function loadPair(): Promise<void> {
  if (!aId.value || !bId.value) return
  loading.value = true
  try {
    const [left, right, near] = await Promise.all([api().getNode(aId.value), api().getNode(bId.value), api().similar(aId.value, { limit: 25 })])
    a.value = left
    b.value = right
    const hit = near.items.find((item) => item.node.id === right.node.id)
    const listed = pairs.value?.items.find((pair) => (pair.a.id === left.node.id && pair.b.id === right.node.id) || (pair.a.id === right.node.id && pair.b.id === left.node.id))
    score.value = hit ? { score: hit.score, level: hit.level, dismissed: listed?.dismissed ?? false } : null
    error.value = null
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

function load(): void {
  outcome.value = null
  confirmKeep.value = null
  if (comparing.value) void loadPair()
  else void loadPairs()
}

watch([aId, bId, showDismissed], load)
onMounted(load)

const diff = computed(() =>
  a.value && b.value ? createTwoFilesPatch(nameOfSimilar(a.value.node), nameOfSimilar(b.value.node), a.value.body, b.value.body, '', '', { context: 2 }) : '',
)

const acting = ref<'merge' | 'dismiss' | null>(null)
const confirmKeep = ref<'a' | 'b' | null>(null)
const reason = ref('')
const outcome = ref<{ kind: 'ok' | 'error'; text: string } | null>(null)

async function merge(): Promise<void> {
  const keep = confirmKeep.value === 'a' ? a.value : b.value
  const drop = confirmKeep.value === 'a' ? b.value : a.value
  if (!keep || !drop) return
  acting.value = 'merge'
  try {
    await api().mergeNodes({
      keep: keep.node.id,
      keep_base_rev: keep.node.rev,
      drop: drop.node.id,
      drop_base_rev: drop.node.rev,
      ...(reason.value.trim() ? { reason: reason.value.trim() } : {}),
    })
    void router.push(`/n/${keep.node.id}`)
  } catch (e) {
    // 版がずれた（誰かが先に書いた）ときは何も書かれていない。読み直してから決め直してもらう
    outcome.value = { kind: 'error', text: e instanceof Error ? e.message : String(e) }
  } finally {
    acting.value = null
  }
}

async function dismiss(undo: boolean): Promise<void> {
  if (!a.value || !b.value) return
  acting.value = 'dismiss'
  try {
    await api().dismissSimilar({ a: a.value.node.id, b: b.value.node.id, ...(undo ? { undo: true } : {}) })
    if (score.value) score.value = { ...score.value, dismissed: !undo }
    outcome.value = { kind: 'ok', text: undo ? 'また重複の候補に出すようにしました。' : 'この組は別物として扱い、重複の候補に出さないようにしました。' }
  } catch (e) {
    outcome.value = { kind: 'error', text: e instanceof Error ? e.message : String(e) }
  } finally {
    acting.value = null
  }
}

function setQuery(patch: Record<string, string | undefined>): void {
  void router.replace({ query: { ...route.query, ...patch } })
}
</script>

<template>
  <div class="similar-view">
    <header class="toolbar">
      <h1 class="title">{{ comparing ? '比べる' : '重複の候補' }}</h1>
      <RouterLink v-if="comparing" to="/similar" class="link">重複の候補へ戻る</RouterLink>
      <RouterLink to="/graph?layout=near" class="link">内容の近さの地図</RouterLink>
    </header>

    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <main v-if="!comparing" class="list" :aria-busy="loading">
      <template v-if="pairs">
        <p class="note">
          内容がとても近いのに、別々に書かれている組です。{{ measureNote(pairs.measure, pairs.model) }}。
          近さは目安なので、本文を比べてから決めてください。
        </p>
        <label class="toggle">
          <input type="checkbox" :checked="showDismissed" @change="setQuery({ dismissed: ($event.target as HTMLInputElement).checked ? '1' : undefined })" />
          別物として扱った組も出す<span v-if="pairs.dismissed" class="tnum">（{{ pairs.dismissed }} 組）</span>
        </label>
        <ul v-if="pairs.items.length" class="pairs">
          <li v-for="pair in pairs.items" :key="`${pair.a.id}-${pair.b.id}`" class="pair" :class="{ dismissed: pair.dismissed }">
            <div class="names">
              <RouterLink :to="`/n/${pair.a.id}`" class="name">{{ nameOfSimilar(pair.a) }}</RouterLink>
              <span class="and" aria-hidden="true">と</span>
              <RouterLink :to="`/n/${pair.b.id}`" class="name">{{ nameOfSimilar(pair.b) }}</RouterLink>
            </div>
            <div class="meta">
              <span class="level" :class="`level-${pair.level}`">{{ LEVEL_LABELS[pair.level] }}</span>
              <span class="tnum muted">{{ pair.score.toFixed(2) }}</span>
              <span v-if="pair.linked" class="muted">リンク済み</span>
              <span v-if="pair.dismissed" class="muted">別物として扱い済み</span>
              <RouterLink :to="{ path: '/similar', query: { a: pair.a.id, b: pair.b.id } }" class="btn btn-secondary">比べる</RouterLink>
            </div>
          </li>
        </ul>
        <p v-else class="empty">いまは重複の候補がありません。</p>
      </template>
    </main>

    <main v-else-if="a && b" class="compare" :aria-busy="loading">
      <p class="note">
        <template v-if="score">
          <span class="level" :class="`level-${score.level}`">{{ score.level ? LEVEL_LABELS[score.level as keyof typeof LEVEL_LABELS] : '遠い' }}</span>
          <span class="tnum muted">（{{ score.score.toFixed(2) }}）</span>
        </template>
        近さは目安です。同じことを書いているなら「まとめる」、別のことなら「別物として扱う」を選んでください。
      </p>

      <div class="sides">
        <section v-for="(side, key) in { a, b }" :key="key" class="side">
          <p class="kicker">{{ key === 'a' ? 'A' : 'B' }} · {{ kindLabel(side.node.kind) }} · {{ STATUS_LABELS[side.node.status] }} · <span class="tnum no-caps">r{{ side.node.rev }}</span></p>
          <h2 class="node-title"><RouterLink :to="`/n/${side.node.id}`">{{ nameOfSimilar(side.node) }}</RouterLink></h2>
          <p class="path mono">{{ side.node.path }}</p>
          <p class="tldr">{{ side.node.tldr }}</p>
          <p class="muted small">{{ side.node.updated_at.slice(0, 10) }} 更新 · リンク元 {{ side.backlinks.length }} 件</p>
        </section>
      </div>

      <div class="decide">
        <template v-if="confirmKeep">
          <p class="confirm">
            「{{ nameOfSimilar((confirmKeep === 'a' ? a : b).node) }}」を残し、「{{ nameOfSimilar((confirmKeep === 'a' ? b : a).node) }}」の本文を末尾に節として足します。
            足したあと、もう片方は保管（削除）します。保管したものは「削除の記録」から戻せます。
          </p>
          <label class="reason">
            <span class="kicker">理由（任意）</span>
            <input v-model="reason" class="input" maxlength="500" placeholder="同じ手順を 2 か所に書いていたため" />
          </label>
          <div class="actions">
            <button type="button" class="btn btn-primary" :disabled="!!acting" :data-state="acting === 'merge' ? 'loading' : undefined" @click="merge">
              {{ acting === 'merge' ? 'まとめています…' : 'まとめる' }}
            </button>
            <button type="button" class="btn btn-ghost" :disabled="!!acting" @click="confirmKeep = null">やめる</button>
          </div>
        </template>
        <div v-else class="actions">
          <button type="button" class="btn btn-secondary" :disabled="!!acting" @click="confirmKeep = 'a'">A にまとめる…</button>
          <button type="button" class="btn btn-secondary" :disabled="!!acting" @click="confirmKeep = 'b'">B にまとめる…</button>
          <button v-if="!score?.dismissed" type="button" class="btn btn-ghost" :disabled="!!acting" @click="dismiss(false)">別物として扱う</button>
          <button v-else type="button" class="btn btn-ghost" :disabled="!!acting" @click="dismiss(true)">別物として扱うのをやめる</button>
        </div>
        <p v-if="outcome" class="outcome" :class="outcome.kind" role="status">{{ outcome.text }}</p>
      </div>

      <DiffView :diff="diff" caption="A → B の本文の違い" />
    </main>
  </div>
</template>

<style scoped>
.similar-view {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background: var(--color-desk);
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2) var(--space-4);
  padding: var(--space-3) var(--space-6);
  border-bottom: var(--border-hairline) solid var(--color-rule-2);
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.link {
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.error {
  margin: var(--space-2) var(--space-6) 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.list,
.compare {
  max-width: var(--size-page);
  margin: 0 auto;
  padding: var(--space-4) var(--space-6) var(--space-8);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  font-size: var(--text-sm);
}
.note {
  margin: 0;
  color: var(--color-ink-2);
  line-height: var(--leading-ui);
}
.toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.pairs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  border-top: var(--border-hairline) solid var(--color-rule-2);
}
.pair {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-4);
  padding: var(--space-3) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule-2);
}
.pair.dismissed {
  opacity: 0.6;
}
.names {
  flex: 1 1 24rem;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.name {
  color: var(--color-ink);
  overflow-wrap: anywhere;
}
.and {
  color: var(--color-muted);
  font-size: var(--text-xs);
}
.meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
}
.level {
  color: var(--color-ink-2);
}
.level-very_close {
  color: var(--color-accent);
  font-weight: var(--weight-ui-strong);
}
.muted {
  color: var(--color-muted);
}
.small {
  font-size: var(--text-xs);
}
.empty {
  color: var(--color-muted);
}
.sides {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-4);
}
.side {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  min-width: 0;
}
.side p,
.side h2 {
  margin: 0;
}
.node-title {
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  overflow-wrap: anywhere;
}
.node-title a {
  color: var(--color-ink);
}
.path {
  font-size: var(--text-xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.mono {
  font-family: var(--font-mono);
}
.tldr {
  line-height: var(--leading-ui);
}
.decide {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.confirm {
  margin: 0;
  line-height: var(--leading-ui);
}
.reason {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  max-width: var(--size-dialog);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.outcome {
  margin: 0;
  font-size: var(--text-xs);
}
.outcome.error {
  color: var(--color-rubric);
}

@media (max-width: 720px) {
  .toolbar,
  .list,
  .compare {
    padding-left: var(--space-4);
    padding-right: var(--space-4);
  }
  .sides {
    grid-template-columns: minmax(0, 1fr);
  }
  .actions .btn {
    min-height: var(--size-tap);
  }
}
</style>
