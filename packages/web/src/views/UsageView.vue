<script setup lang="ts">
import { USAGE_WAITING_DAYS, type UsageListName, type UsageResponse } from '@synapstor/shared'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import { relativeTime } from '@/composables/useFormat'

/**
 * 読まれ方（/usage、decisions §57）。誰がどのノードを何回読み・変えたかから、
 * 「あなたが確かめていない」「人の番で止まっている」「誰も読まなくなった」「書かれるだけ」のノードを並べる。
 *
 * 記録を増やすことより、記録が使われているか・人が確かめているかを見るための画面。
 * 並べる順は「放っておくと困る順」にしている（確認待ちはエージェントがよく頼る順）。
 * 一覧の切り替えは URL の query に持つ（スマホで開き直しても同じ一覧に戻るように）。
 */

const route = useRoute()
const router = useRouter()

const LISTS: { value: UsageListName; label: string; why: string; empty: string }[] = [
  {
    value: 'unconfirmed',
    label: '確認待ち',
    why: 'エージェントが最後に書き、あなたがその後に開いていないノードです。エージェントがよく読む順に並べています。間違っていればエージェントの作業に広がるので、上から確かめてください。',
    empty: 'エージェントが書いたものは、すべてその後に開いています。',
  },
  {
    value: 'waiting',
    label: '判断待ち',
    why: `人の番（assignee:human）のタスクで、${USAGE_WAITING_DAYS} 日以上動いていないものです。決めるか、要らなければ引退させると、エージェントが先へ進めます。`,
    empty: `${USAGE_WAITING_DAYS} 日以上止まっている人の番のタスクはありません。`,
  },
  {
    value: 'forgotten',
    label: '忘れられた',
    why: '誰も読まず、誰も変えていないノードです。要らなければ引退、要るならリンクや目次から辿れるようにしてください。',
    empty: '忘れられたノードはありません。',
  },
  {
    value: 'write_only',
    label: '書かれるだけ',
    why: '最近 2 回以上書き換えられたのに、書いた人以外が読んでいないノードです。誰のための記録かを見直す候補です。',
    empty: '書かれるだけのノードはありません。',
  },
  {
    value: 'retired_read',
    label: '引退後も読まれる',
    why: '引退・保管したあとも読まれているノードです。後継への案内が足りないか、戻すべきかもしれません。',
    empty: '引退・保管したあとに読まれたノードはありません。',
  },
  {
    value: 'top',
    label: 'よく読まれる',
    why: '最近よく読まれているノードです。ここにあるものが古いと、多くの作業がそれを前提にします。',
    empty: 'まだ読まれた記録がありません。',
  },
]

const DAY_OPTIONS = [7, 30, 90] as const
const STALE_OPTIONS = [30, 90, 180] as const

function listFromQuery(): UsageListName {
  const raw = route.query.list
  return LISTS.find((l) => l.value === raw)?.value ?? 'unconfirmed'
}
function numberFromQuery(key: string, options: readonly number[], fallback: number): number {
  const n = Number(route.query[key])
  return options.includes(n) ? n : fallback
}

const list = ref<UsageListName>(listFromQuery())
const days = ref<number>(numberFromQuery('days', DAY_OPTIONS, 30))
const staleDays = ref<number>(numberFromQuery('stale', STALE_OPTIONS, 90))
const report = ref<UsageResponse | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)
const now = ref(Date.now())

const current = computed(() => LISTS.find((l) => l.value === list.value) ?? LISTS[0]!)
const items = computed(() => report.value?.lists[list.value].items ?? [])
const total = computed(() => report.value?.lists[list.value].total ?? 0)

/** 計測を始めてから日が浅いと、それより前に読まれていた分は数えていない。忘れられたの判断が早すぎることを伝える。 */
const trackingNote = computed(() => {
  const since = report.value?.tracking_since
  if (!since) return '読んだ回数はまだ記録がありません。エージェントが fetch_node で読むか、ナレッジ画面でノードを開くと数え始めます。'
  const ageDays = Math.floor((now.value - Date.parse(since)) / 86_400_000)
  if (ageDays < staleDays.value) return `読んだ回数は ${relativeTime(since, now.value)}から数えています。それより前に読まれていた分は入っていないので、「忘れられた」は多めに出ます。`
  return null
})

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  now.value = Date.now()
  try {
    report.value = await api().usage({ days: days.value, stale_days: staleDays.value })
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

function syncQuery(): void {
  void router.replace({
    query: {
      ...(list.value === 'unconfirmed' ? {} : { list: list.value }),
      ...(days.value === 30 ? {} : { days: String(days.value) }),
      ...(staleDays.value === 90 ? {} : { stale: String(staleDays.value) }),
    },
  })
}

function setList(next: UsageListName): void {
  list.value = next
  syncQuery()
}

watch([days, staleDays], () => {
  syncQuery()
  void load()
})
onMounted(() => void load())

function nodeLabel(item: { title: string | null; path: string }): string {
  return item.title || item.path
}
</script>

<template>
  <div class="usage-view">
    <div class="inner">
      <h1 class="title">読まれ方</h1>
      <p class="note">
        誰がどのナレッジを何回読み、変えたかから、確かめていないもの・止まっているもの・使われていないものを並べます。
        読んだ回数は、エージェントの fetch_node と、ナレッジ画面でノードを開いたときだけを数えます（30 分以内の読み直しは数えません）。
      </p>

      <div class="controls">
        <label class="pick">
          最近 =
          <select v-model.number="days" class="input select">
            <option v-for="d in DAY_OPTIONS" :key="d" :value="d">{{ d }} 日</option>
          </select>
        </label>
        <label class="pick">
          忘れられた =
          <select v-model.number="staleDays" class="input select">
            <option v-for="d in STALE_OPTIONS" :key="d" :value="d">{{ d }} 日 誰も触れていない</option>
          </select>
        </label>
      </div>

      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-else-if="loading && !report" class="note">読み込んでいます…</p>

      <template v-if="report">
        <p v-if="trackingNote" class="note caution">{{ trackingNote }}</p>

        <section class="actors" aria-label="読み手・書き手ごと">
          <h2 class="sub">最近 {{ report.days }} 日の読み手・書き手</h2>
          <table v-if="report.actors.length > 0 || report.others" class="actor-table">
            <thead>
              <tr><th scope="col">だれ</th><th scope="col" class="num">読んだ</th><th scope="col" class="num">変えた</th><th scope="col">最後に読んだ</th></tr>
            </thead>
            <tbody>
              <tr v-for="a in report.actors" :key="a.actor">
                <td><ActorLabel :actor="a.actor" /></td>
                <td class="num tnum">{{ a.reads_recent }}</td>
                <td class="num tnum">{{ a.edits_recent }}</td>
                <td class="muted">{{ a.last_read_at ? relativeTime(a.last_read_at, now) : '—' }}</td>
              </tr>
              <tr v-if="report.others">
                <td>ほかの人（{{ report.others.people }} 人）</td>
                <td class="num tnum">{{ report.others.reads_recent }}</td>
                <td class="num tnum">{{ report.others.edits_recent }}</td>
                <td class="muted">—</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="note">この期間に読んだ・変えた記録はありません。</p>
        </section>

        <div class="tabs" role="tablist" aria-label="一覧">
          <button
            v-for="l in LISTS"
            :key="l.value"
            type="button"
            role="tab"
            class="chip"
            :class="{ on: list === l.value }"
            :aria-selected="list === l.value"
            @click="setList(l.value)"
          >
            {{ l.label }} <span class="tnum count">{{ report.lists[l.value].total }}</span>
          </button>
        </div>

        <p class="note why">{{ current.why }}</p>
        <p v-if="items.length === 0" class="note">{{ current.empty }}</p>

        <ul class="rows">
          <li v-for="item in items" :key="item.id" class="row">
            <RouterLink :to="`/n/${item.id}`" class="row-link">
              <span class="row-title">{{ nodeLabel(item) }}</span>
              <span class="row-path">{{ item.path }}</span>
              <span class="row-tldr">{{ item.tldr }}</span>
            </RouterLink>
            <span class="row-meta">
              <span>{{ item.kind }}</span>
              <span v-if="item.lifecycle || item.status !== 'active'">{{ item.lifecycle ?? item.status }}</span>
              <span>最後に書いた: <ActorLabel :actor="item.author" /> {{ relativeTime(item.updated_at, now) }}</span>
              <span class="tnum">読まれた: 最近 {{ item.reads_recent }} 回（エージェント {{ item.agent_reads_recent }}・人 {{ item.human_reads_recent }}）</span>
              <span v-if="item.edits_recent > 0" class="tnum">変更: 最近 {{ item.edits_recent }} 回</span>
              <span>最後に読まれた: {{ item.last_read_at ? relativeTime(item.last_read_at, now) : '記録なし' }}</span>
              <span>あなた: {{ item.my_last_read_at ? relativeTime(item.my_last_read_at, now) : '未読' }}</span>
            </span>
          </li>
        </ul>
        <p v-if="total > items.length" class="note more-note">ほかに {{ total - items.length }} 件あります（上から {{ items.length }} 件を表示）。</p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.usage-view {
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
.sub {
  margin: 0 0 var(--space-2);
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
}
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.caution {
  color: var(--color-accent-d);
}
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.controls {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}
.pick {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.select {
  width: auto;
}
.actor-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.actor-table th,
.actor-table td {
  text-align: left;
  padding: var(--space-1) var(--space-2);
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.actor-table th {
  font-weight: var(--weight-ui-strong);
  color: var(--color-ink-2);
}
.num {
  text-align: right;
}
.muted {
  color: var(--color-muted);
}
.tabs {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}
/* 選んでいる一覧は金の枠と文字だけで示す（最近の更新の絞り込みと同じ見た目） */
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
.count {
  margin-left: var(--space-1);
}
.why {
  font-size: var(--text-xs);
}
.rows {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}
.row {
  padding: var(--space-2) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.row-link {
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: inherit;
  text-decoration: none;
}
.row-title {
  font-weight: var(--weight-ui-strong);
  color: var(--color-ink);
}
.row-link:hover .row-title {
  color: var(--color-accent-d);
}
.row-path {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.row-tldr {
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.row-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-3);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.more-note {
  text-align: center;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
</style>
