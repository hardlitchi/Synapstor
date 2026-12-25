<script setup lang="ts">
import { humanSlugOf, remoteSessionUrl, worktreeHasLocalChanges, type Actor, type ListWorktreesResponse, type RepoWorkView, type UserSummary, type WorktreeView } from '@synapstor/shared'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import PullLine from '@/components/dashboard/PullLine.vue'
import VendorBadge from '@/components/dashboard/VendorBadge.vue'
import WorktreeLine from '@/components/dashboard/WorktreeLine.vue'
import { formatDateTime, LIVENESS_LABELS } from '@/composables/useFormat'
import { useAuthStore } from '@/stores/auth'

/**
 * リポジトリ（/repos、decisions §29）。リポジトリ → 端末ごとの作業コピー → そこで動いているセッション →
 * そのセッションが担当しているタスク、の縦の束で並べる。スマホで「どこに何が残っていて、どこで何が動いているか」を
 * 1 枚で読めるように、グラフではなく束にした（端末の数だけ節点が増えると読めなくなるため）。
 *
 * 数は端末のフックが最後に報告した時点のもの。PR と CI は、サーバーがフォージ（GitHub など）から定期に写したもの
 * （第 2 段。設定したフォージで、repos に入っているリポジトリだけ）。どちらも「いつの値か」を添えて出す。
 * project との結び付きは、人が project の repos に入れたリポジトリだけ（推測で結ばない、decisions §21）。
 */

type Filter = 'local' | 'live' | 'pulls' | 'all'
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'local', label: '手もとに変更あり' },
  { key: 'live', label: '動いている' },
  { key: 'pulls', label: '開いている PR' },
  { key: 'all', label: 'すべて' },
]

const POLL_MS = 30_000
const data = ref<ListWorktreesResponse | null>(null)
const users = ref<UserSummary[]>([])
const error = ref<string | null>(null)
const now = ref(Date.now())
const busy = ref<string | null>(null)

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const viewerActor = computed(() => auth.me?.actor ?? null)
const activeUsers = computed(() => users.value.filter((u) => u.status === 'active'))
const memberFilter = computed(() => (typeof route.query.member === 'string' && route.query.member !== '' ? route.query.member : null))
const isTeam = computed(() => activeUsers.value.length > 1 || memberFilter.value !== null)
const filter = computed<Filter>(() => (route.query.show === 'live' || route.query.show === 'pulls' || route.query.show === 'all' ? route.query.show : 'local'))
const showGone = computed(() => route.query.gone === '1')
function setQuery(patch: Record<string, string | undefined>): void {
  void router.replace({ query: { ...route.query, ...patch } })
}

async function load(): Promise<void> {
  try {
    const [wtRes, usersRes] = await Promise.all([
      api().listWorktrees({ include_gone: showGone.value ? 'true' : undefined }),
      api().listUsers().catch(() => null),
    ])
    data.value = wtRes
    if (usersRes) users.value = usersRes.items
    error.value = null
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
  now.value = Date.now()
}

// 片付け済みを含めるかはサーバーで絞るので、切り替えたら読み直す
watch(showGone, () => void load())

let unsubscribe: (() => void) | null = null
function onVisibility(): void {
  if (document.visibilityState === 'visible') void load()
}
onMounted(() => {
  void load()
  unsubscribe = api().subscribe(
    () => {
      if (document.visibilityState === 'visible') void load()
    },
    { pollMs: POLL_MS },
  )
  document.addEventListener('visibilitychange', onVisibility)
})
onBeforeUnmount(() => {
  unsubscribe?.()
  document.removeEventListener('visibilitychange', onVisibility)
})

const isLive = (w: WorktreeView) => w.sessions.some((s) => s.liveness !== 'ended')
const openPulls = (repo: RepoWorkView) => (repo.pulls ?? []).filter((p) => p.state === 'open')
const closedPulls = (repo: RepoWorkView) => (repo.pulls ?? []).filter((p) => p.state !== 'open')
const keep = (w: WorktreeView) => (filter.value === 'local' ? worktreeHasLocalChanges(w) : filter.value === 'live' ? isLive(w) : true)

/** 作業コピーの束と、作業コピーの無い（PR だけの）リポジトリをまとめた全体。 */
const allRepos = computed<RepoWorkView[]>(() => [...(data.value?.repos ?? []), ...(data.value?.remote_only ?? [])])
const agentSponsors = computed(() => {
  const map = new Map<string, Actor>()
  for (const repo of allRepos.value) {
    for (const w of repo.worktrees) {
      for (const s of w.sessions) {
        if (s.sponsor) map.set(s.actor, s.sponsor)
      }
    }
  }
  return map
})
const matchesMember = (w: WorktreeView): boolean => {
  if (!memberFilter.value) return true
  if (w.sessions.some((s) => s.sponsor === memberFilter.value || s.actor === memberFilter.value)) return true
  return w.last_actor === memberFilter.value || agentSponsors.value.get(w.last_actor) === memberFilter.value
}
const repos = computed<RepoWorkView[]>(() => {
  // 読めなかったリポジトリも並べる。PR が 0 件なのか読めていないのかを、ここで見分けられるように
  if (filter.value === 'pulls') return allRepos.value.filter((repo) => openPulls(repo).length > 0 || repo.forge?.error)
  return allRepos.value
    .map((repo) => ({
      ...repo,
      worktrees: repo.worktrees.filter((w) => matchesMember(w) && (filter.value === 'all' || keep(w))),
    }))
    .filter((repo) => repo.worktrees.length > 0)
})
const counts = computed(() => {
  const all = allRepos.value.flatMap((r) => r.worktrees).filter(matchesMember)
  return {
    local: all.filter(worktreeHasLocalChanges).length,
    live: all.filter(isLive).length,
    pulls: allRepos.value.reduce((n, r) => n + openPulls(r).length, 0),
    all: all.length,
  }
})
const forgeErrors = computed(() => allRepos.value.filter((r) => r.forge?.error).length)

/** 見出しの名前。remote の無いリポジトリはフォルダ名で。 */
function repoName(repo: RepoWorkView): string {
  if (!repo.repo_key) return repo.worktrees[0]?.label ?? 'リポジトリ'
  return repo.repo_key.split('/').slice(1).join('/')
}
/** どのフォージか。取り込んでいれば設定の type、無ければ repo_key のホストから決める（題名や説明の文字列から推測しない）。 */
function forgeName(repo: RepoWorkView): string | null {
  if (repo.forge) return repo.forge.label
  const host = repo.repo_key?.split('/')[0]
  if (!host) return null
  if (host === 'github.com') return 'GitHub'
  if (host === 'gitlab.com') return 'GitLab'
  return host
}

const refreshing = ref(false)
const refreshNote = ref<string | null>(null)
async function refresh(): Promise<void> {
  refreshing.value = true
  refreshNote.value = null
  try {
    const result = await api().refreshForge()
    refreshNote.value = result.failed > 0 ? `${result.repos} 件中 ${result.failed} 件を読めませんでした（理由は「開いている PR」に出ます）` : `${result.repos} 件のリポジトリを読み直しました`
    await load()
  } catch (e) {
    refreshNote.value = e instanceof Error ? e.message : String(e)
  } finally {
    refreshing.value = false
  }
}

async function markGone(worktree: WorktreeView): Promise<void> {
  busy.value = worktree.id
  try {
    await api().markWorktreeGone(worktree.id)
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <div class="repos">
    <div class="inner">
      <header class="head">
        <h1 class="title">リポジトリ</h1>
        <p class="lede">
          各端末のフックが送った作業コピーの様子です。数は最後の報告の時点のものです。
          <template v-if="data?.forge_configured">PR と検査（CI）は、サーバーがフォージから定期に読んだものです。</template>
          <template v-if="data">（{{ formatDateTime(data.generated_at) }} 時点）</template>
        </p>
        <div v-if="data?.forge_configured" class="refresh">
          <button type="button" class="btn btn-ghost" :disabled="refreshing" @click="refresh">{{ refreshing ? '読み直しています…' : 'PR を読み直す' }}</button>
          <span v-if="refreshNote" class="muted" role="status">{{ refreshNote }}</span>
          <span v-else-if="forgeErrors > 0" class="warn">{{ forgeErrors }} 件のリポジトリで PR を読めていません（理由は「開いている PR」に出ます）</span>
        </div>
      </header>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <nav v-if="isTeam" class="member-bar" aria-label="メンバーで絞る">
        <span class="member-label">メンバー</span>
        <div class="seg" role="group" aria-label="メンバー">
          <button type="button" class="seg-opt" :class="{ on: memberFilter === null }" @click="setQuery({ member: undefined })">すべて</button>
          <button
            v-for="u in activeUsers"
            :key="u.actor"
            type="button"
            class="seg-opt"
            :class="{ on: memberFilter === u.actor }"
            @click="setQuery({ member: memberFilter === u.actor ? undefined : u.actor })"
          >
            {{ u.actor === viewerActor ? `自分 (@${humanSlugOf(u.actor) ?? u.display_name})` : `@${humanSlugOf(u.actor) ?? u.display_name}` }}
          </button>
        </div>
      </nav>

      <nav class="filters" aria-label="絞り込み">
        <button
          v-for="item in FILTERS"
          :key="item.key"
          type="button"
          class="btn btn-ghost filter"
          :class="{ on: filter === item.key }"
          :aria-pressed="filter === item.key"
          @click="setQuery({ show: item.key === 'local' ? undefined : item.key })"
        >
          {{ item.label }} <span class="tnum">{{ counts[item.key] }}</span>
        </button>
        <label class="gone-toggle">
          <input type="checkbox" :checked="showGone" @change="setQuery({ gone: showGone ? undefined : '1' })" />
          片付け済みも表示
        </label>
      </nav>

      <template v-if="data">
        <p v-if="counts.all === 0 && allRepos.length === 0" class="empty">
          作業コピーの報告はまだありません。<RouterLink to="/connect">端末をつなぐ</RouterLink>とフックが登録され、エージェントを動かしたフォルダの git の様子（ブランチ・未コミット・未 push）が届きます。
        </p>
        <p v-else-if="repos.length === 0" class="empty">
          {{ filter === 'local' ? '手もとにだけ残っている変更はありません。' : filter === 'pulls' ? '開いている PR はありません。' : filter === 'all' ? '条件に合う作業コピーはありません。' : '動いている作業コピーはありません。' }}
          <template v-if="filter === 'pulls' && !data.forge_configured">
            PR を出すには、サーバーにフォージ（GitHub・GitLab・Forgejo）の読み取り専用のトークンを設定します（docs/guide/forges.md）。
          </template>
        </p>

        <section v-for="repo in repos" :key="repo.repo_key ?? repo.worktrees[0]?.id" class="repo" :aria-label="repoName(repo)">
          <header class="repo-head">
            <h2 class="repo-name">{{ repoName(repo) }}</h2>
            <span v-if="forgeName(repo)" class="badge">{{ forgeName(repo) }}</span>
            <span v-else class="badge muted" title="remote（origin）の無いリポジトリ">remote なし</span>
          </header>
          <p class="repo-project">
            <template v-if="repo.project">
              プロジェクト <RouterLink :to="`/n/${repo.project.id}`">{{ repo.project.title ?? repo.project.path }}</RouterLink>
            </template>
            <template v-else-if="repo.repo_key">
              <span class="muted">どのプロジェクトにも結び付いていません。</span>
              <span class="hint">プロジェクトの編集画面で repos に <code>{{ repo.repo_key }}</code> を足すと結び付きます<template v-if="data.forge_configured">（PR も読むようになります）</template>。</span>
            </template>
          </p>

          <div v-if="repo.forge" class="pulls">
            <p v-if="repo.forge.error" class="forge-error" role="status">
              PR を読めませんでした: {{ repo.forge.error }}<template v-if="repo.forge.fetched_at">（下は {{ formatDateTime(repo.forge.fetched_at) }} に読んだもの）</template>
            </p>
            <p v-else-if="!repo.forge.fetched_at" class="muted small">PR はまだ読んでいません（次の取り込みで読みます）</p>
            <ul v-if="openPulls(repo).length" class="pull-list" role="list">
              <li v-for="pull in openPulls(repo)" :key="pull.number"><PullLine :pull="pull" :now="now" show-branch /></li>
            </ul>
            <details v-if="closedPulls(repo).length" class="closed">
              <summary>最近閉じた・取り込み済みの PR {{ closedPulls(repo).length }} 件</summary>
              <ul class="pull-list" role="list">
                <li v-for="pull in closedPulls(repo)" :key="pull.number"><PullLine :pull="pull" :now="now" show-branch /></li>
              </ul>
            </details>
            <p v-if="repo.forge.fetched_at && !repo.forge.error" class="muted small tnum">{{ repo.forge.label }} から {{ formatDateTime(repo.forge.fetched_at) }} に読みました</p>
          </div>
          <p v-if="repo.worktrees.length === 0 && openPulls(repo).length > 0" class="muted small">この PR を手もとで扱っている作業コピーの報告はありません。</p>

          <ul class="worktrees" role="list">
            <li v-for="worktree in repo.worktrees" :key="worktree.id" class="worktree" :class="{ gone: worktree.gone_at }">
              <div class="wt-top">
                <span class="host" title="端末">{{ worktree.host ?? '端末不明' }}</span>
                <span class="sep">·</span>
                <span class="folder" title="フォルダ名">{{ worktree.label }}</span>
                <template v-if="isTeam && worktree.sessions.length === 0">
                  <span class="sep">·</span>
                  <ActorLabel class="wt-actor" :actor="worktree.last_actor" :sponsor="agentSponsors.get(worktree.last_actor)" />
                </template>
                <span class="spacer" />
                <span v-if="worktree.gone_at" class="muted">片付け済み</span>
                <button
                  v-else
                  type="button"
                  class="btn btn-ghost tidy"
                  :disabled="busy === worktree.id"
                  title="もう使わない作業コピーを一覧から外します。また報告が来たら戻ります"
                  @click="markGone(worktree)"
                >
                  片付け済みにする
                </button>
              </div>
              <WorktreeLine :worktree="worktree" :now="now" :show-label="false" />
              <PullLine v-if="worktree.pull" :pull="worktree.pull" :now="now" />
              <ul v-if="worktree.sessions.length" class="sessions" role="list">
                <li v-for="session in worktree.sessions" :key="session.id" class="session" :class="`live-${session.liveness}`">
                  <VendorBadge :vendor="session.vendor" />
                  <ActorLabel class="session-actor" :actor="session.actor" :sponsor="session.sponsor" />
                  <span class="live">{{ LIVENESS_LABELS[session.liveness] }}</span>
                  <span class="session-title">{{ session.title }}</span>
                  <a
                    v-if="remoteSessionUrl(session.remote_session_id)"
                    class="session-open"
                    :href="remoteSessionUrl(session.remote_session_id)!"
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Claude Code のクラウドのセッション"
                    >claude.ai で開く</a
                  >
                </li>
              </ul>
              <ul v-if="worktree.tasks.length" class="tasks" role="list">
                <li v-for="task in worktree.tasks" :key="task.id">
                  <span class="task-kicker">担当のタスク</span>
                  <RouterLink :to="`/n/${task.id}`" :title="task.tldr">{{ task.title ?? task.path }}</RouterLink>
                </li>
              </ul>
            </li>
          </ul>
        </section>
      </template>
    </div>
  </div>
</template>

<style scoped>
.repos {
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
.title {
  margin: 0;
  font-size: var(--doc-title);
  line-height: var(--leading-title);
  font-weight: var(--weight-ui-strong);
}
.lede {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.error {
  color: var(--color-rubric);
}
.refresh {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-2);
  font-size: var(--text-sm);
}
.warn,
.forge-error {
  color: var(--color-rubric);
}
.forge-error {
  margin: 0;
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.small {
  margin: 0;
  font-size: var(--text-xs);
}
.pulls {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.pull-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}
.closed summary {
  font-size: var(--text-xs);
  color: var(--color-muted);
  cursor: pointer;
}
.closed .pull-list {
  margin-top: var(--space-1);
}
.filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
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
.wt-actor,
.session-actor {
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.filter.on {
  border-color: var(--color-accent);
  color: var(--color-accent-d);
  font-weight: var(--weight-ui-strong);
}
.gone-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.empty {
  color: var(--color-ink-2);
  font-size: var(--text-sm);
}
.repo {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  min-width: 0;
}
.repo-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.repo-name {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  overflow-wrap: anywhere;
}
.repo-project {
  margin: 0;
  font-size: var(--text-sm);
}
.hint {
  display: block;
  font-size: var(--text-xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.muted {
  color: var(--color-muted);
}
.badge {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--color-ink-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.worktrees {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.worktree {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-top: var(--space-2);
  border-top: var(--border-hairline) solid var(--color-rule);
  min-width: 0;
}
.worktree.gone {
  color: var(--color-muted);
}
.wt-top {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-sm);
  min-width: 0;
}
.host {
  font-family: var(--font-mono);
  font-weight: var(--weight-ui-strong);
}
.folder {
  overflow-wrap: anywhere;
}
.spacer {
  flex: 1;
}
.sep {
  color: var(--color-rule-2);
}
.tidy {
  font-size: var(--text-xs);
}
.sessions,
.tasks {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--text-xs);
}
.session {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
}
.live {
  color: var(--color-ink-2);
  white-space: nowrap;
}
.live-stalled .live {
  color: var(--color-rubric);
  font-weight: var(--weight-ui-strong);
}
.live-paused .live {
  color: var(--color-accent-d);
}
.session-title {
  /* 狭い画面で題名を細い柱にしない。入りきらなければリンクのほうが次の行へ回る */
  flex: 1 1 12em;
  min-width: 0;
  overflow-wrap: anywhere;
}
.session-open {
  white-space: nowrap;
}
.task-kicker {
  color: var(--color-muted);
  margin-right: var(--space-1);
}
</style>
