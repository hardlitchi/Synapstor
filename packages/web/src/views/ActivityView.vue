<script setup lang="ts">
import { ACTIVITY_GROUPS, type ActivityGroup, type ActivityItem } from '@synapstor/shared'
import { onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import ActivityList from '@/components/activity/ActivityList.vue'
import MemberFilter from '@/components/common/MemberFilter.vue'
import { ACTIVITY_GROUP_LABELS } from '@/composables/useFormat'
import { memberFromQuery } from '@/composables/useMemberQuery'

/**
 * 最近の更新（/activity、decisions §34）。最近の操作を振り返り、そのナレッジへ飛ぶための画面。
 *
 * 既定は「ナレッジごと」: 同じノードを何度も直すと操作ごとの一覧ではそのノードで埋まり、
 * 「最近どれが変わったか」が見えにくいため、ノードごとに最新の 1 件だけにする。
 * 「すべての操作」は 1 件ずつ、続きから読める。ノードごとに続きが無いのは、集約したうえで続きを読むと
 * 読む間の書き込みで重複・欠落するため（古いものはすべての操作で遡る）。
 *
 * 絞り込みは URL の query に持つ。スマホで開き直したり、リンクを渡したりしても同じ見え方にするため。
 * タスクの担当（claim / release）は中身が変わらないので既定で外す。
 */

const route = useRoute()
const router = useRouter()

type View = 'node' | 'all'
const VIEWS: { value: View; label: string }[] = [
  { value: 'node', label: 'ナレッジごと' },
  { value: 'all', label: 'すべての操作' },
]
const DEFAULT_GROUPS: ActivityGroup[] = ['edit', 'review', 'retire']
const NODE_LIMIT = 50
const PAGE_SIZE = 50

function viewFromQuery(): View {
  return route.query.view === 'all' ? 'all' : 'node'
}
function groupsFromQuery(): ActivityGroup[] {
  const raw = typeof route.query.groups === 'string' ? route.query.groups.split(',') : null
  const picked = raw ? ACTIVITY_GROUPS.filter((group) => raw.includes(group)) : DEFAULT_GROUPS
  return picked.length > 0 ? picked : DEFAULT_GROUPS
}

const view = ref<View>(viewFromQuery())
const groups = ref<ActivityGroup[]>(groupsFromQuery())
/** その人か、その人のエージェントの操作だけ（decisions §61）。 */
const member = ref<string | null>(memberFromQuery(route.query.member))
const items = ref<ActivityItem[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref<string | null>(null)
const now = ref(Date.now())

// 絞り込みを続けて変えたとき、遅れて届いた前の条件の返事（続きの読み込みも）を混ぜない
let loadSeq = 0

async function load(): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  error.value = null
  now.value = Date.now()
  try {
    const page = await api().listActivity({ view: view.value, groups: groups.value, limit: view.value === 'node' ? NODE_LIMIT : PAGE_SIZE, member: member.value ?? undefined })
    if (seq !== loadSeq) return
    items.value = page.items
    nextCursor.value = page.next_cursor
  } catch (e) {
    if (seq === loadSeq) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

async function loadMore(): Promise<void> {
  if (!nextCursor.value || loadingMore.value) return
  const seq = loadSeq
  loadingMore.value = true
  try {
    const page = await api().listActivity({ view: 'all', groups: groups.value, limit: PAGE_SIZE, cursor: nextCursor.value, member: member.value ?? undefined })
    if (seq !== loadSeq) return
    items.value = [...items.value, ...page.items]
    nextCursor.value = page.next_cursor
  } catch (e) {
    if (seq === loadSeq) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loadingMore.value = false
  }
}

function setView(next: View): void {
  if (view.value === next) return
  view.value = next
  syncQuery()
}

function toggleGroup(group: ActivityGroup): void {
  const on = groups.value.includes(group)
  // 全部外すと何も出ないので、最後の 1 つは外せない
  if (on && groups.value.length === 1) return
  groups.value = on ? groups.value.filter((g) => g !== group) : ACTIVITY_GROUPS.filter((g) => g === group || groups.value.includes(g))
  syncQuery()
}

function setMember(next: string | null): void {
  member.value = next
  syncQuery()
}

function syncQuery(): void {
  const isDefaultGroups = groups.value.length === DEFAULT_GROUPS.length && DEFAULT_GROUPS.every((g) => groups.value.includes(g))
  void router.replace({ query: { ...(view.value === 'all' ? { view: 'all' } : {}), ...(isDefaultGroups ? {} : { groups: groups.value.join(',') }), ...(member.value ? { member: member.value } : {}) } })
}

watch([view, groups, member], () => void load())
onMounted(() => void load())
</script>

<template>
  <div class="activity-view">
    <div class="inner">
      <h1 class="title">最近の更新</h1>
      <p class="note">人とエージェントが最近どのナレッジを作り、直し、動かしたかを新しい順に並べます。押すとそのナレッジ（変更提案ならその提案）を開きます。</p>

      <div class="controls">
        <div class="seg" role="radiogroup" aria-label="並べかた">
          <button
            v-for="option in VIEWS"
            :key="option.value"
            type="button"
            role="radio"
            class="seg-opt"
            :class="{ on: view === option.value }"
            :aria-checked="view === option.value"
            @click="setView(option.value)"
          >
            {{ option.label }}
          </button>
        </div>
        <MemberFilter :model-value="member" label="操作した人で絞る" @update:model-value="setMember" />
        <div class="groups" role="group" aria-label="操作の種類">
          <button
            v-for="group in ACTIVITY_GROUPS"
            :key="group"
            type="button"
            class="chip"
            :class="{ on: groups.includes(group) }"
            :aria-pressed="groups.includes(group)"
            @click="toggleGroup(group)"
          >
            {{ ACTIVITY_GROUP_LABELS[group] }}
          </button>
        </div>
      </div>

      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-else-if="loading && items.length === 0" class="note">読み込んでいます…</p>
      <p v-else-if="items.length === 0" class="note">{{ member ? 'この人の、この種類の操作はありません。' : 'まだこの種類の操作はありません。' }}</p>

      <ActivityList :items="items" :now="now" />

      <div v-if="nextCursor" class="more">
        <button type="button" class="btn btn-ghost" :disabled="loadingMore" @click="loadMore">{{ loadingMore ? '読み込んでいます…' : 'さらに読む' }}</button>
      </div>
      <p v-else-if="view === 'node' && items.length >= NODE_LIMIT" class="note more-note">
        新しい {{ NODE_LIMIT }} 件までです。それより前は「すべての操作」で遡れます。
      </p>
    </div>
  </div>
</template>

<style scoped>
.activity-view {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.inner {
  max-width: var(--size-page);
  margin: 0 auto;
  padding: var(--space-4) var(--space-4) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}
.groups {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}
/* 押せる幅を保ちつつ、選んでいるものは金の枠と文字だけで示す（塗りは .seg の選択と同じ淡い金） */
.chip {
  min-height: var(--size-control-sm);
  padding: 0 var(--space-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-paper);
  color: var(--color-ink-2);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  cursor: pointer;
}
.chip.on {
  border-color: var(--color-accent-d);
  color: var(--color-accent-d);
  background: var(--color-accent-l);
}
.more {
  display: flex;
  justify-content: center;
}
.more-note {
  text-align: center;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
</style>
