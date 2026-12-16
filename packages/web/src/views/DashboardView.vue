<script setup lang="ts">
import { decisionOverdueDays, humanSlugOf, worktreeHasLocalChanges, type Actor, type DashboardSummary, type UsageResponse, type SessionView, type StatusNodeView, type Worktree } from '@synapstor/shared'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import PinSection from '@/components/dashboard/PinSection.vue'
import SessionCard from '@/components/dashboard/SessionCard.vue'
import TodoSection from '@/components/dashboard/TodoSection.vue'
import { CHANGE_LABELS, formatDateTime, LIFECYCLE_LABELS, relativeTime, STATUS_LABELS } from '@/composables/useFormat'
import { usePins } from '@/composables/usePins'
import { useAuthStore } from '@/stores/auth'

/**
 * 状況ダッシュボード（/dashboard）。スマホで開くことを先に考えて組んでいる（decisions §13）。
 *
 * 読み取り専用の 1 枚。上から「統合シグナルバー → あなたがすること（承認待ち・あなたの ToDo）→
 * ToDo（保留中 → 作業中 → 未着手 → 完了）→ いま動いているもの → 端末 → プロジェクトとアプリ → 最近の変更」
 * の順に並べる。端末を選ぶとセッションをその端末に絞る（?host= に載せるので、端末ごとの画面をホーム画面に置ける）。
 */

const POLL_MS = 30_000

const data = ref<DashboardSummary | null>(null)
const error = ref<string | null>(null)
const mode = ref<'sse' | 'poll' | null>(null)
const now = ref(Date.now())
const showEnded = ref(false)

const pins = usePins()

/**
 * 読まれ方（decisions §57）の数だけを出す。全ノードを数えるので 30 秒ごとの読み直しには乗せず、開いたときに 1 回だけ読む。
 * 人だけが見られる（エージェントのトークンでは断られるので、そのときは出さない）。
 */
const usage = ref<UsageResponse | null>(null)
async function loadUsage(): Promise<void> {
  try {
    usage.value = await api().usage()
  } catch {
    usage.value = null
  }
}
const usageSignals = computed(() => {
  const lists = usage.value?.lists
  if (!lists) return []
  return [
    { key: 'unconfirmed', label: '確認待ち', count: lists.unconfirmed.total },
    { key: 'waiting', label: '判断待ち', count: lists.waiting.total },
    { key: 'forgotten', label: '忘れられた', count: lists.forgotten.total },
  ].filter((s) => s.count > 0)
})

async function load(): Promise<void> {
  try {
    data.value = await api().dashboard()
    // ピンは状況の応答に入って届く。ノード画面と同じ一覧を見るため、共有の入れ物に写す
    pins.set(data.value.pins ?? [])
    error.value = null
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  now.value = Date.now()
}

let unsubscribe: (() => void) | null = null
let clock: ReturnType<typeof setInterval> | null = null

/** 画面が裏に回っているあいだは読みに行かない（スマホの電池と通信量のため）。戻ったら 1 度読む。 */
function onVisibility(): void {
  if (document.visibilityState === 'visible') void load()
}

onMounted(() => {
  void load()
  void loadUsage()
  unsubscribe = api().subscribe(
    () => {
      if (document.visibilityState === 'visible') void load()
    },
    { pollMs: POLL_MS, onMode: (value) => (mode.value = value) },
  )
  clock = setInterval(() => (now.value = Date.now()), POLL_MS)
  document.addEventListener('visibilitychange', onVisibility)
})

onBeforeUnmount(() => {
  unsubscribe?.()
  if (clock) clearInterval(clock)
  document.removeEventListener('visibilitychange', onVisibility)
})

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const viewerActor = computed(() => auth.me?.actor ?? null)
const teamUsers = computed(() => data.value?.users ?? [])
const activeUsers = computed(() => teamUsers.value.filter((u) => u.status === 'active'))
/** 絞り込み中のメンバー（?member=human:alice）。 */
const memberFilter = computed(() => (typeof route.query.member === 'string' && route.query.member !== '' ? route.query.member : null))
const isTeam = computed(() => activeUsers.value.length > 1 || memberFilter.value !== null)
function selectMember(actor: string | null): void {
  void router.replace({ query: { ...route.query, member: actor ?? undefined } })
}

/** 絞り込み中の端末。'-' は端末不明（host の無い報告）。 */
const hostFilter = computed(() => (typeof route.query.host === 'string' && route.query.host !== '' ? route.query.host : null))
function selectHost(host: string | null): void {
  void router.replace({ query: { ...route.query, host: host ?? undefined } })
}

/** セッション一覧からエージェント actor → スポンサー human:<name> の逆引きを引く。 */
const agentSponsors = computed(() => {
  const map = new Map<string, Actor>()
  for (const session of data.value?.sessions ?? []) {
    if (session.sponsor) map.set(session.actor, session.sponsor)
  }
  return map
})
const worktreeSponsors = computed(() => {
  const map = new Map<string, Set<Actor>>()
  for (const session of data.value?.sessions ?? []) {
    if (!session.worktree_id || !session.sponsor) continue
    const set = map.get(session.worktree_id) ?? new Set<Actor>()
    set.add(session.sponsor)
    map.set(session.worktree_id, set)
  }
  return map
})
function worktreeBelongsTo(worktree: Worktree, target: string): boolean {
  if (worktreeSponsors.value.get(worktree.id)?.has(target as Actor)) return true
  if (worktree.last_actor === target) return true
  return agentSponsors.value.get(worktree.last_actor) === target
}

const matchesHost = (session: SessionView) => hostFilter.value === null || (session.host ?? '-') === hostFilter.value
const matchesMember = (session: SessionView) => memberFilter.value === null || session.sponsor === memberFilter.value
const unknownHostSessions = computed(() => (data.value?.sessions ?? []).filter((session) => !session.host && session.liveness !== 'ended' && matchesMember(session)).length)

const liveSessions = computed(() => (data.value?.sessions ?? []).filter((session) => session.liveness !== 'ended' && matchesHost(session) && matchesMember(session)))
const endedSessions = computed(() => (data.value?.sessions ?? []).filter((session) => session.liveness === 'ended' && matchesHost(session) && matchesMember(session)))
const working = computed(() => liveSessions.value.filter((session) => session.liveness === 'working').length)
const stalled = computed(() => liveSessions.value.filter((session) => session.liveness === 'stalled').length)
const paused = computed(() => liveSessions.value.filter((session) => session.liveness === 'paused').length)
const myPaused = computed(() =>
  isTeam.value && !memberFilter.value && viewerActor.value
    ? liveSessions.value.filter((session) => session.liveness === 'paused' && session.sponsor === viewerActor.value).length
    : paused.value,
)

const allLocalChanges = computed(() => data.value?.local_changes ?? [])
const shownLocalChanges = computed(() => {
  if (memberFilter.value) return allLocalChanges.value.filter((w) => worktreeBelongsTo(w, memberFilter.value!))
  if (isTeam.value && viewerActor.value) return allLocalChanges.value.filter((w) => worktreeBelongsTo(w, viewerActor.value!))
  return allLocalChanges.value
})
const localChanges = computed(() => shownLocalChanges.value.length)
const failingPulls = computed(() => data.value?.failing_pulls ?? 0)
const pausedSessions = computed(() =>
  isTeam.value && !memberFilter.value && viewerActor.value
    ? liveSessions.value.filter((session) => session.liveness === 'paused' && session.sponsor === viewerActor.value)
    : liveSessions.value.filter((session) => session.liveness === 'paused'),
)
const filteredChanges = computed(() => {
  const list = data.value?.recent_changes ?? []
  if (!memberFilter.value) return list
  return list.filter((c) => c.actor === memberFilter.value || agentSponsors.value.get(c.actor) === memberFilter.value)
})

// --- 一言バー ---
/** 「あなたの番」: 承認待ちと自分宛て（と人間共通）の ToDo。ここが 0 なら、あなたが動くことは無い。 */
const myTurn = computed(() => (data.value?.pending_proposals ?? 0) + (data.value?.todos.for_human ?? 0))
/**
 * 停止? のうち、本当に見に行くべきもの。担当のタスク（生きたリース）か手もとだけの変更を抱えたまま止まっている。
 * end を呼ばずに終わるクラウドのセッションは自動終了（2 時間）まで停止? に見え、それで最上段を赤くすると
 * 毎回の「誤報」になって赤が効かなくなるため（2026-12-03 反対役の指摘）。
 */
const holders = computed(() => new Set((data.value?.todos.items ?? []).filter((t) => t.holder).map((t) => t.holder)))
const holdsWork = (session: SessionView) =>
  holders.value.has(session.actor) || Boolean(session.worktree && worktreeHasLocalChanges(session.worktree))
const mySessions = computed(() =>
  isTeam.value && !memberFilter.value && viewerActor.value ? liveSessions.value.filter((session) => session.sponsor === viewerActor.value) : liveSessions.value,
)
const seriousStalled = computed(() => mySessions.value.filter((session) => session.liveness === 'stalled' && holdsWork(session)).length)
const systemSignal = computed<'healthy' | 'warning' | 'danger'>(() => {
  if (seriousStalled.value > 0) return 'danger'
  if (myTurn.value > 0 || myPaused.value > 0) return 'warning'
  return 'healthy'
})
const systemSignalText = computed(() => {
  const parts: string[] = []
  if (myTurn.value > 0) {
    const proposals = data.value?.pending_proposals ?? 0
    const todos = data.value?.todos.for_human ?? 0
    // 期限（§58）を過ぎた人の番の ToDo。一言バーにも出して、開いた数秒で「止めている判断がある」と分かるようにする
    const overdue = (data.value?.todos.items ?? []).filter((t) => (!t.assignee || t.assignee === viewerActor.value) && decisionOverdueDays(t, now.value) !== null).length
    parts.push(`あなたの番 ${myTurn.value} 件（${[proposals ? `承認待ち ${proposals}` : '', todos ? `ToDo ${todos}` : '', overdue ? `うち判断の期限切れ ${overdue}` : ''].filter(Boolean).join('・')}）`)
  }
  if (seriousStalled.value > 0) parts.push(`作業を抱えたまま止まっているかもしれないセッション ${seriousStalled.value} 件`)
  if (myPaused.value > 0) parts.push(`トークン制限で待機中 ${myPaused.value} 件`)
  if (parts.length > 0) return parts.join('・')
  if (working.value > 0) return `順調です。${working.value} 件のセッションが作業中`
  return '順調です。あなたがすることはありません'
})

/** セッションの project_ref（id）を表示名に。project / app の一覧から引く。 */
const nodeNames = computed(() => {
  const map = new Map<string, string>()
  for (const item of [...(data.value?.projects ?? []), ...(data.value?.apps ?? []), ...(data.value?.retired ?? [])]) map.set(item.id, item.title ?? item.path)
  return map
})
const projectName = (id: string | null) => (id ? (nodeNames.value.get(id) ?? null) : null)

function getProjectKindBadge(item: StatusNodeView): string | null {
  const p = item.path.toLowerCase()
  const t = (item.title ?? '').toLowerCase()
  const d = item.tldr.toLowerCase()
  if (p.includes('github') || t.includes('github') || d.includes('github')) return 'GitHub'
  if (p.includes('forgejo') || t.includes('forgejo') || d.includes('forgejo')) return 'Forgejo'
  if (p.includes('claude') || t.includes('claude') || d.includes('claude')) return 'Claude'
  return null
}

const groups = computed<{ key: string; label: string; items: StatusNodeView[] }[]>(() => [
  { key: 'projects', label: 'プロジェクト', items: data.value?.projects ?? [] },
  { key: 'apps', label: 'アプリ', items: data.value?.apps ?? [] },
])
</script>

<template>
  <div class="dashboard">
    <div class="inner">
      <header class="head">
        <div class="head-main">
          <h1 class="title">状況</h1>
          <!-- つないだ後も消さない入口。セッションや端末が並ぶと下の空の案内が消え、別のエージェントを足す道が無くなるため -->
          <RouterLink to="/connect" class="btn btn-ghost add-agent">エージェントをつなぐ</RouterLink>
        </div>
        <p class="updated tnum">
          <template v-if="data">{{ formatDateTime(data.generated_at) }} 時点</template>
          <span class="mode">{{ mode === 'sse' ? 'リアルタイム' : mode === 'poll' ? '30 秒ごとに更新' : '' }}</span>
        </p>
      </header>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <template v-if="data">
        <!-- 一言バー: 開いて数秒で「自分が動くことがあるか」に答える。数の一覧はやめた（2026-12-03） -->
        <div class="system-signal-bar" :class="`signal-${systemSignal}`" role="status">
          <div class="signal-indicator">
            <span class="signal-dot" />
            <span class="signal-text">{{ systemSignalText }}</span>
          </div>
        </div>

        <!-- メンバー絞り込み（チーム利用時のみ表示） -->
        <nav v-if="isTeam" class="member-bar" aria-label="メンバーで絞る">
          <span class="member-label">メンバー</span>
          <div class="seg" role="group" aria-label="メンバー">
            <button type="button" class="seg-opt" :class="{ on: memberFilter === null }" @click="selectMember(null)">すべて</button>
            <button
              v-for="u in activeUsers"
              :key="u.actor"
              type="button"
              class="seg-opt"
              :class="{ on: memberFilter === u.actor }"
              @click="selectMember(memberFilter === u.actor ? null : u.actor)"
            >
              {{ u.actor === viewerActor ? `自分 (@${humanSlugOf(u.actor) ?? u.display_name})` : `@${humanSlugOf(u.actor) ?? u.display_name}` }}
            </button>
          </div>
        </nav>

        <!-- トークン制限待機バナー -->
        <div v-if="pausedSessions.length > 0" class="token-alert-banner" role="alert">
          <div class="banner-top">
            <span class="banner-icon">⏸</span>
            <strong class="banner-title">トークン使用制限により待機中のセッション ({{ pausedSessions.length }} 件)</strong>
          </div>
          <ul class="paused-sessions-list" role="list">
            <li v-for="s in pausedSessions" :key="s.id" class="paused-session-item">
              <span class="paused-title">{{ s.title }}</span>
              <ActorLabel :actor="s.actor" :sponsor="s.sponsor" />
              <span class="badge paused-reason-badge">{{ s.pause_reason ?? 'レート制限' }}</span>
              <template v-if="s.paused_until">
                <span class="sep">·</span>
                <span class="paused-time tnum" :title="formatDateTime(s.paused_until)">
                  {{ relativeTime(s.paused_until, now) }}に再開予定
                </span>
              </template>
            </li>
          </ul>
        </div>

        <PinSection :now="now" />

        <!-- 承認待ちは「あなたの番」の筆頭。0 件なら出さない（0 のタイルを並べても目が滑るだけ） -->
        <RouterLink v-if="data.pending_proposals > 0" to="/proposals" class="awaiting-link">
          <span class="awaiting-num tnum">{{ data.pending_proposals }}</span>
          <span>件の変更提案があなたの承認を待っています</span>
          <span class="awaiting-go" aria-hidden="true">→</span>
        </RouterLink>

        <!-- 読まれ方（§57）: 人が確かめる・決める・片付ける候補。0 件のものは出さない -->
        <RouterLink v-if="usageSignals.length > 0" to="/usage" class="usage-line tnum">
          <span>読まれ方</span>
          <span v-for="sig in usageSignals" :key="sig.key">{{ sig.label }} {{ sig.count }}</span>
          <span class="awaiting-go" aria-hidden="true">→</span>
        </RouterLink>

        <!-- セッションと手もとの変更の数は 1 行に縮める。0 のものは出さない -->
        <p v-if="working > 0 || stalled > 0 || paused > 0 || localChanges > 0 || failingPulls > 0" class="status-line tnum">
          <span v-if="working > 0">作業中 {{ working }}</span>
          <span v-if="stalled > 0" :class="{ alarm: seriousStalled > 0 }" title="15 分報告が無いセッション。担当のタスクか手もとだけの変更を抱えているものだけを赤くする">停止? {{ stalled }}</span>
          <span v-if="paused > 0">待機中 {{ paused }}</span>
          <RouterLink
            v-if="localChanges > 0 || failingPulls > 0"
            :to="memberFilter ? { path: '/repos', query: { member: memberFilter } } : '/repos'"
            class="alarm"
            title="未コミットか、まだ push していない作業コピー（と、検査の落ちた PR）"
          >
            手もとだけの変更 {{ localChanges }}<template v-if="failingPulls > 0"> · 検査 失敗の PR {{ failingPulls }}</template>
          </RouterLink>
        </p>

        <TodoSection :todos="data.todos" :now="now" :viewer-actor="viewerActor" :users="teamUsers" :agent-sponsors="agentSponsors" @refresh="load" />

        <div class="columns">
          <section class="block sessions" aria-labelledby="h-sessions">
            <h2 id="h-sessions" class="kicker">セッション</h2>
            <p v-if="hostFilter" class="filter">
              <span>端末: <strong>{{ hostFilter === '-' ? '端末不明' : hostFilter }}</strong> だけを表示</span>
              <button type="button" class="btn btn-ghost" @click="selectHost(null)">すべて表示</button>
            </p>
            <p v-if="liveSessions.length === 0" class="empty">
              動いているセッションはありません。<RouterLink to="/connect">エージェントのつなぎかた</RouterLink>
            </p>
            <div class="cards">
              <SessionCard v-for="session in liveSessions" :key="session.id" :session="session" :project-name="projectName(session.project_ref)" :now="now" />
            </div>
            <button v-if="endedSessions.length" type="button" class="btn btn-ghost more" :aria-expanded="showEnded" @click="showEnded = !showEnded">
              {{ showEnded ? '終了したセッションを隠す' : `終了したセッション ${endedSessions.length} 件を表示` }}
            </button>
            <div v-if="showEnded" class="cards">
              <SessionCard v-for="session in endedSessions" :key="session.id" :session="session" :project-name="projectName(session.project_ref)" :now="now" />
            </div>
          </section>

          <!-- 端末・プロジェクト・アプリは「何かあったときに見に行く」もの。畳んで件数だけ見せる（スマホで最初に目に入らないように） -->
          <details class="block hosts" :open="hostFilter !== null">
            <summary class="kicker">端末 <span class="tnum">{{ data.hosts.length }}</span></summary>
            <p v-if="data.hosts.length === 0" class="empty">
              端末名の付いた報告はまだありません。<RouterLink to="/connect">端末をつなぐ</RouterLink>と、サーバーや PC ごとに分けて見られます。
            </p>
            <ul class="nodes" role="list">
              <li v-for="item in data.hosts" :key="item.host">
                <button type="button" class="node host-item" :class="{ on: hostFilter === item.host }" :aria-pressed="hostFilter === item.host" @click="selectHost(hostFilter === item.host ? null : item.host)">
                  <span class="node-top">
                    <span class="node-title">{{ item.host }}</span>
                    <span v-if="item.stalled_sessions > 0" class="host-alarm tnum">停止? {{ item.stalled_sessions }}</span>
                  </span>
                  <span class="node-foot tnum">
                    <span v-if="item.working_sessions > 0">作業中 {{ item.working_sessions }}</span>
                    <span v-else-if="item.stalled_sessions === 0">動いているセッションなし</span>
                    <template v-if="item.vendors.length">
                      <span class="sep">·</span>
                      <span>{{ item.vendors.join(' / ') }}</span>
                    </template>
                    <span class="sep">·</span>
                    <span v-if="item.last_seen_at">{{ relativeTime(item.last_seen_at, now) }}に報告</span>
                    <span v-else>つないだが報告なし</span>
                  </span>
                </button>
              </li>
              <li v-if="unknownHostSessions > 0">
                <button type="button" class="node host-item" :class="{ on: hostFilter === '-' }" :aria-pressed="hostFilter === '-'" @click="selectHost(hostFilter === '-' ? null : '-')">
                  <span class="node-top"><span class="node-title muted">端末不明</span></span>
                  <span class="node-foot tnum"><span>作業中のセッション {{ unknownHostSessions }}（端末名なしで報告）</span></span>
                </button>
              </li>
            </ul>
          </details>

          <details v-for="group in groups" :key="group.key" class="block" :class="group.key">
            <summary class="kicker">{{ group.label }} <span class="tnum">{{ group.items.length }}</span></summary>
            <p v-if="group.items.length === 0" class="empty">ありません</p>
            <ul class="nodes" role="list">
              <li v-for="item in group.items" :key="item.id">
                <RouterLink :to="`/n/${item.id}`" class="node">
                  <span class="node-top">
                    <span class="node-title">{{ item.title ?? item.path }}</span>
                    <span v-if="getProjectKindBadge(item)" class="badge repo-badge">{{ getProjectKindBadge(item) }}</span>
                    <span class="node-status" :class="`status-${item.status}`">{{ STATUS_LABELS[item.status] }}</span>
                  </span>
                  <span class="node-tldr">{{ item.tldr }}</span>
                  <span v-if="item.last_message" class="node-last">
                    <span class="msg-quote">💬</span>「{{ item.last_message }}」
                  </span>
                  <span class="node-foot tnum">
                    <span v-if="item.active_sessions > 0">作業中のセッション {{ item.active_sessions }}</span>
                    <span v-else>動いているセッションなし</span>
                    <span class="sep">·</span>
                    <span>{{ relativeTime(item.updated_at, now) }}に更新</span>
                  </span>
                </RouterLink>
              </li>
            </ul>
          </details>

          <!-- 引退したものは現役を埋もれさせないよう畳む。消すと「あったはずのものが無い」と迷うので件数は見せる -->
          <details v-if="(data.retired ?? []).length > 0" class="block retired">
            <summary class="kicker">引退したプロジェクト・アプリ {{ data.retired!.length }} 件</summary>
            <ul class="retired-list" role="list">
              <li v-for="item in data.retired" :key="item.id">
                <RouterLink :to="`/n/${item.id}`" class="retired-link">{{ item.title ?? item.path }}</RouterLink>
                <span v-if="item.lifecycle" class="retired-why">{{ LIFECYCLE_LABELS[item.lifecycle] }}</span>
              </li>
            </ul>
          </details>

          <section class="block changes" aria-labelledby="h-changes">
            <div class="changes-head">
              <h2 id="h-changes" class="kicker">最近の変更</h2>
              <RouterLink to="/activity" class="changes-all">すべて見る</RouterLink>
            </div>
            <ol class="feed" role="list">
              <li v-for="change in filteredChanges.slice(0, 5)" :key="change.seq" class="feed-item">
                <span class="feed-time tnum" :title="formatDateTime(change.at)">{{ relativeTime(change.at, now) }}</span>
                <span class="feed-kind" :class="`kind-${change.kind}`">{{ CHANGE_LABELS[change.kind] }}</span>
                <RouterLink :to="change.kind === 'proposed' && change.revision_id ? `/proposals/${change.revision_id}` : `/n/${change.node_id}`" class="feed-path">{{ change.path }}</RouterLink>
                <ActorLabel class="feed-actor" :actor="change.actor" :sponsor="agentSponsors.get(change.actor)" />
              </li>
            </ol>
          </section>
        </div>
      </template>

      <p v-if="data && pins.items.value.length === 0" class="pin-hint">ノード画面の「ピン止め」で、いま気にしているノードをこの画面のいちばん上に置けます（{{ pins.limit.value }} 件まで）。</p>
      <p v-else-if="!data && !error" class="empty">読み込んでいます…</p>
    </div>
  </div>
</template>

<style scoped>
/*
 * スマホが先。既定の指定は 1 列で、広い画面の並べかたを後から足す。
 * 余白は 360px で本文が窮屈にならない最小（左右 16px）から始める。
 */
.dashboard {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.inner {
  max-width: var(--size-page);
  margin: 0 auto;
  padding: var(--space-4) var(--space-4) var(--space-12);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.head {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.head-main {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}
.title {
  margin: 0;
  font-size: var(--doc-title);
  line-height: var(--leading-title);
  font-weight: var(--weight-ui-strong);
  letter-spacing: var(--tracking-title);
}
.add-agent {
  font-size: var(--text-xs);
  min-height: var(--size-tap);
  align-self: center;
}
.updated {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
  display: flex;
  gap: var(--space-2);
}
.mode {
  color: var(--color-ink-2);
}

/* 統合シグナルバー */
.system-signal-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  border: var(--border-hairline) solid var(--color-rule);
}
.system-signal-bar.signal-healthy {
  background: var(--color-desk-2);
  border-color: var(--color-rule);
}
.system-signal-bar.signal-warning {
  background: var(--color-accent-l);
  border-color: var(--color-accent);
  color: var(--color-accent-d);
}
.system-signal-bar.signal-danger {
  background: var(--color-desk-2);
  border-color: var(--color-rubric);
  color: var(--color-rubric);
}
.signal-indicator {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-weight: var(--weight-ui-strong);
}
.signal-dot {
  width: var(--size-dot);
  height: var(--size-dot);
  border-radius: var(--radius-round);
}
.signal-healthy .signal-dot {
  background: var(--color-ink-2);
}
.signal-warning .signal-dot {
  background: var(--color-accent);
}
.signal-danger .signal-dot {
  background: var(--color-rubric);
}
/* トークン制限アラートバナー */
.token-alert-banner {
  padding: var(--space-3);
  background: var(--color-accent-l);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  color: var(--color-accent-d);
}
.banner-top {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
}
.paused-sessions-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.paused-session-item {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  font-size: var(--text-xs);
}
.paused-title {
  font-weight: var(--weight-ui-strong);
}
.paused-reason-badge {
  font-family: var(--font-mono);
  border-color: var(--color-accent);
  color: var(--color-accent-d);
}

/* 承認待ち = あなたの番です（金の用途 4）。枠と数字だけを金にし、地は塗らない */
.awaiting-link {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-2);
  min-height: var(--size-tap);
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  color: var(--color-ink);
  text-decoration: none;
  font-size: var(--text-sm);
}
.awaiting-num {
  font-size: var(--doc-xl);
  line-height: 1.1;
  font-weight: var(--weight-ui-strong);
  color: var(--color-accent-d);
}
.awaiting-go {
  margin-left: auto;
  color: var(--color-accent-d);
}
.usage-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-1) var(--space-3);
  min-height: var(--size-tap);
  padding: var(--space-2) var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  color: var(--color-ink-2);
  text-decoration: none;
  font-size: var(--text-sm);
}
.usage-line:hover {
  border-color: var(--color-accent);
  color: var(--color-ink);
}
.status-line {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-3);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.status-line .alarm {
  color: var(--color-rubric);
  font-weight: var(--weight-ui-strong);
}
.member-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.member-label {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.member-bar .seg {
  flex-wrap: wrap;
}
.columns {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-6);
}
.block {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
}
.kicker {
  margin: 0;
}
.cards {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.more {
  align-self: flex-start;
  min-height: var(--size-tap);
}

.nodes {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.node {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3) var(--space-4);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  color: var(--color-ink);
  text-decoration: none;
}
.node:hover {
  border-color: var(--color-control);
}
.node-top {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.node-title {
  flex: 1;
  min-width: 0;
  font-weight: var(--weight-ui-strong);
  font-size: var(--text-md);
}
.badge {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--color-ink-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.repo-badge {
  border-color: var(--color-control);
  color: var(--color-control);
}
.node-status {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--color-ink-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.status-draft {
  border-style: dashed;
}
.node-tldr {
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.node-last {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.msg-quote {
  font-size: var(--text-sm);
}
.node-foot {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.sep {
  color: var(--color-rule-2);
}

.filter {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
/* 端末は押すとセッションを絞るボタン。見た目はプロジェクトのカードに揃え、選択中だけ金の枠（.seg と同じ選択の表し方） */
.host-item {
  width: 100%;
  font: inherit;
  text-align: left;
  cursor: pointer;
  min-height: var(--size-tap);
}
.host-item.on {
  border-color: var(--color-accent);
  background: var(--color-accent-l);
}
.host-alarm {
  flex: none;
  font-size: var(--text-xs);
  color: var(--color-rubric);
}
.muted {
  color: var(--color-muted);
}

.changes-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}
.changes-all {
  font-size: var(--text-sm);
}
.feed {
  list-style: none;
  margin: 0;
  padding: 0;
}
.feed-item {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr);
  grid-template-areas:
    'time kind path'
    'time kind actor';
  column-gap: var(--space-2);
  align-items: baseline;
  padding: var(--space-2) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
  font-size: var(--text-sm);
}
.feed-time {
  grid-area: time;
  min-width: var(--size-thumb);
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.feed-kind {
  grid-area: kind;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.kind-proposed {
  color: var(--color-accent-d);
}
.kind-rejected,
.kind-conflicted {
  color: var(--color-rubric);
}
.feed-path {
  grid-area: path;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-ink);
  overflow-wrap: anywhere;
}
.feed-actor {
  grid-area: actor;
  font-size: var(--text-xs);
  color: var(--color-muted);
}

.empty {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-muted);
}
details.block > summary {
  cursor: pointer;
  min-height: var(--size-tap);
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.retired-list {
  list-style: none;
  margin: var(--space-2) 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-sm);
}
.retired-link {
  color: var(--color-muted);
}
.retired-why {
  margin-left: var(--space-2);
  color: var(--color-muted);
  font-size: var(--text-xs);
}
.error {
  margin: 0;
  color: var(--color-rubric);
}
.pin-hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
}

/* 広い画面: セッションを左、プロジェクト・アプリ・変更を右に */
@media (min-width: 900px) {
  .inner {
    padding: var(--space-6) var(--space-6) var(--space-12);
  }
  .columns {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    align-items: start;
  }
  .sessions {
    grid-row: span 5;
  }
}
</style>
