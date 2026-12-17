<script setup lang="ts">
import { humanSlugOf, type DiffResponse, type MergePreviewResponse, type ProposalSummary, type RevisionState, type UserSummary } from '@synapstor/shared'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api, isApiError } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import DiffView from '@/components/diff/DiffView.vue'
import MetaChangeList from '@/components/diff/MetaChangeList.vue'
import PaneResizer from '@/components/layout/PaneResizer.vue'
import { formatDateTime, kindLabel, relativeTime, REVISION_STATE_LABELS } from '@/composables/useFormat'
import { usePaneWidth, widthVar } from '@/composables/usePaneWidth'
import { useAuthStore } from '@/stores/auth'
import { useKnowledgeStore } from '@/stores/knowledge'

/**
 * 変更提案の受信箱（/proposals と /proposals/:revisionId）。
 *
 * エージェントが人の spec / adr や保護されたノードを変えようとすると、変更は
 * proposed の版として積まれ、ここに届く（decisions §7）。承認・却下は人だけができ、
 * Web にしか出さない。
 *
 * 広い画面では左に一覧・右に中身、狭い画面では一覧と中身を行き来する（URL で切り替える）。
 *
 * 土台が古い提案は、承認すると今の版と 3 方向マージされる（decisions §33）。人が承認するのは
 * 「マージの結果」なので、その差分（今の版 → マージ後）を既定で見せ、承認には見た head の rev を添える。
 * 見たあとに head が進んでいれば 409 で止まり、結果を読み直す。
 */

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const knowledge = useKnowledgeStore()

const listEl = ref<HTMLElement | null>(null)
const listWidth = usePaneWidth('proposals-list', null, { min: 260, max: 640 })

const filter = ref<RevisionState>('proposed')
const ownerFilter = ref<string>('all')
const users = ref<UserSummary[]>([])
const items = ref<ProposalSummary[]>([])
/** 100 件の先は「さらに読む」で続きを足す。黙って打ち切ると古い提案が見えなくなるため。 */
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const listError = ref<string | null>(null)

const viewerActor = computed(() => auth.me?.actor ?? null)
const activeUsers = computed(() => users.value.filter((u) => u.status === 'active'))
const isTeam = computed(() => activeUsers.value.length > 1)

function isRelatedTo(item: ProposalSummary, actor: string | null): boolean {
  if (!actor) return false
  return (
    item.revision.sponsor === actor ||
    item.revision.author === actor ||
    item.node.sponsor === actor ||
    item.node.created_by === actor ||
    item.node.author === actor
  )
}

const visibleItems = computed(() => {
  if (ownerFilter.value === 'all') return items.value
  if (ownerFilter.value === 'mine') return items.value.filter((item) => isRelatedTo(item, viewerActor.value))
  return items.value.filter((item) => isRelatedTo(item, ownerFilter.value))
})
const mineCount = computed(() => items.value.filter((item) => isRelatedTo(item, viewerActor.value)).length)

const selectedId = computed(() => (typeof route.params.revisionId === 'string' ? route.params.revisionId : null))
const nodeFilter = computed(() => (typeof route.query.node === 'string' ? route.query.node : undefined))
const selected = computed(() => items.value.find((item) => item.revision.id === selectedId.value) ?? null)

type DiffMode = 'merged' | 'proposal' | 'ahead' | 'vs_head'
const diffMode = ref<DiffMode>('proposal')
/** 承認したら head がどうなるか。承認待ちの提案だけ読む。 */
const preview = ref<MergePreviewResponse | null>(null)
const previewError = ref<string | null>(null)
/** マージして取り込める土台の古い提案。主ボタンが「マージして承認」になる。 */
const mergeable = computed(() => !!selected.value?.stale && !!preview.value?.stale && preview.value.mergeable)
const mergeConflicts = computed(() => (selected.value?.stale && preview.value && !preview.value.mergeable ? preview.value.conflicts : []))
const diff = ref<DiffResponse | null>(null)
const diffError = ref<string | null>(null)
const comment = ref('')
const acting = ref<'approve' | 'reject' | null>(null)
/** 承認・却下の結果。成功は黙って、という決まりだが、conflicted は人が次に動く必要があるので出す。 */
const outcome = ref<{ kind: 'applied' | 'rejected' | 'conflicted' | 'merged' | 'error'; text: string } | null>(null)

async function loadList(): Promise<void> {
  loading.value = true
  try {
    const response = await api().listProposals({ state: filter.value, node_id: nodeFilter.value, limit: 100 })
    items.value = response.items
    nextCursor.value = response.next_cursor
    listError.value = null
  } catch (e) {
    listError.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

async function loadMore(): Promise<void> {
  const cursor = nextCursor.value
  if (!cursor || loadingMore.value) return
  loadingMore.value = true
  try {
    const response = await api().listProposals({ state: filter.value, node_id: nodeFilter.value, limit: 100, cursor })
    // 読み直しと行き違うと同じ版が二重に入るので、id で除く
    const seen = new Set(items.value.map((item) => item.revision.id))
    items.value = [...items.value, ...response.items.filter((item) => !seen.has(item.revision.id))]
    nextCursor.value = response.next_cursor
  } catch (e) {
    listError.value = e instanceof Error ? e.message : String(e)
  } finally {
    loadingMore.value = false
  }
}

async function loadPreview(item: ProposalSummary): Promise<void> {
  preview.value = null
  previewError.value = null
  if (item.revision.state !== 'proposed') return
  try {
    const result = await api().mergePreview(item.revision.id)
    // 読んでいる間に別の提案へ移っていたら捨てる
    if (selected.value?.revision.id === item.revision.id) preview.value = result
  } catch (e) {
    previewError.value = e instanceof Error ? e.message : String(e)
  }
}

async function loadDiff(item: ProposalSummary, mode: DiffMode = diffMode.value): Promise<void> {
  diff.value = null
  diffError.value = null
  if (mode === 'merged') return
  try {
    if (mode === 'ahead') {
      diff.value = await api().diff(item.node.id, item.base_rev, item.node.rev)
    } else if (mode === 'vs_head') {
      diff.value = await api().diff(item.node.id, item.node.rev, item.revision.rev)
    } else {
      // 提案の差分は「土台の版 → 提案の版」。head との差ではない（エージェントが何を変えたかを見せるため）
      diff.value = await api().diff(item.node.id, item.base_rev, item.revision.rev)
    }
  } catch (e) {
    diffError.value = e instanceof Error ? e.message : String(e)
  }
}

watch([filter, nodeFilter], () => void loadList(), { immediate: true })

watch(
  selected,
  (item, before) => {
    // 一覧の読み直しで同じ提案の行が差し替わっただけなら、コメントと見比べ方は保つ
    if (item && before && item.revision.id === before.revision.id) return
    comment.value = ''
    // 土台が古い承認待ちは、承認したら入る中身（マージの結果）を最初に見せる
    const mode: DiffMode = item?.stale && item.revision.state === 'proposed' ? 'merged' : 'proposal'
    diffMode.value = mode
    if (item) {
      void loadPreview(item)
      void loadDiff(item, mode)
    } else {
      diff.value = null
      preview.value = null
    }
  },
  { immediate: true },
)

watch(diffMode, (mode) => {
  if (selected.value) void loadDiff(selected.value, mode)
})

function open(item: ProposalSummary): void {
  outcome.value = null
  void router.push({ path: `/proposals/${item.revision.id}`, query: route.query })
}

function back(): void {
  void router.push({ path: '/proposals', query: route.query })
}

async function review(kind: 'approve' | 'reject'): Promise<void> {
  const item = selected.value
  if (!item || acting.value) return
  acting.value = kind
  try {
    const body = {
      ...(comment.value.trim() ? { comment: comment.value.trim() } : {}),
      // 見たマージ結果の head。進んでいれば承認せずに 409 が返る
      ...(kind === 'approve' && preview.value?.mergeable ? { head_rev: preview.value.head_rev } : {}),
    }
    const result = kind === 'approve' ? await api().approveProposal(item.revision.id, body) : await api().rejectProposal(item.revision.id, body)
    if (result.outcome === 'conflicted') {
      outcome.value = {
        kind: 'conflicted',
        text: `承認しようとしましたが、提案の土台（r${item.base_rev}）のあとに入った変更と重なっていたため「衝突」になりました。最新の本文を開き、差分を見ながら手で合わせてください。`,
      }
    } else if (result.outcome === 'merged') {
      outcome.value = {
        kind: 'merged',
        text: preview.value?.unchanged
          ? '提案の中身はすでに今の版に入っていたので、版は増やさずに承認しました。'
          : `今の版とマージして承認しました。${item.node.path} は r${result.node.rev} になりました。`,
      }
    } else {
      outcome.value = { kind: result.outcome, text: result.outcome === 'applied' ? `承認しました。${item.node.path} は r${result.node.rev} になりました。` : '却下しました。' }
    }
    await Promise.all([loadList(), knowledge.refresh()])
  } catch (e) {
    if (isApiError(e, 'REVISION_CONFLICT')) {
      // 確かめたあとに別の版が入った。黙って承認し直さず、新しいマージ結果を見せ直す
      outcome.value = { kind: 'error', text: '確かめたあとに別の版が入りました。マージの結果を読み直したので、もう一度確かめてから承認してください。' }
      await loadList()
      const current = selected.value
      if (current) {
        diffMode.value = current.stale ? 'merged' : 'proposal'
        await Promise.all([loadPreview(current), loadDiff(current, diffMode.value)])
      }
    } else {
      outcome.value = { kind: 'error', text: isApiError(e) ? `${e.message}（${e.shape.hint}）` : String(e) }
    }
  } finally {
    acting.value = null
  }
}

// 受信箱を開いているあいだは、新しい提案が届いたら一覧を読み直す
let unsubscribe: (() => void) | null = null
onMounted(() => {
  void api()
    .listUsers()
    .then((res) => (users.value = res.items))
    .catch(() => undefined)
  unsubscribe = api().subscribe(() => void loadList(), { pollMs: 30_000 })
})
onBeforeUnmount(() => unsubscribe?.())

const FILTERS: { value: RevisionState; label: string }[] = [
  { value: 'proposed', label: '承認待ち' },
  { value: 'applied', label: '承認済み' },
  { value: 'rejected', label: '却下' },
  { value: 'conflicted', label: '衝突' },
  { value: 'merged', label: 'マージ済み' },
]

/** 衝突の箇所の 1 行。本文なら土台の版の行番号を添える。 */
function conflictText(c: MergePreviewResponse['conflicts'][number], baseRev: number): string {
  if (c.base_from === undefined) return c.message
  const lines = c.base_to !== undefined && c.base_to > c.base_from ? `${c.base_from}〜${c.base_to} 行目` : `${c.base_from} 行目`
  return `${c.message}（r${baseRev} の ${lines}）`
}
</script>

<template>
  <div class="inbox" :class="{ 'has-detail': !!selectedId }" :style="widthVar('--list-w', listWidth)">
    <section ref="listEl" class="list-pane" aria-label="変更提案の一覧">
      <div class="list-head">
        <h1 class="pane-title">変更提案</h1>
        <div class="seg" role="group" aria-label="状態で絞る">
          <button v-for="option in FILTERS" :key="option.value" type="button" class="seg-opt" :class="{ on: filter === option.value }" @click="filter = option.value">
            {{ option.label }}
          </button>
        </div>
        <div v-if="isTeam" class="owner-filter">
          <div class="seg" role="group" aria-label="関係するメンバーで絞る">
            <button type="button" class="seg-opt" :class="{ on: ownerFilter === 'all' }" @click="ownerFilter = 'all'">すべて</button>
            <button type="button" class="seg-opt" :class="{ on: ownerFilter === 'mine' }" @click="ownerFilter = 'mine'">
              あなたに関係 <span class="tnum">{{ mineCount }}</span>
            </button>
          </div>
          <select v-if="activeUsers.length > 1" v-model="ownerFilter" class="input member-select" aria-label="メンバーを選択">
            <option value="all">全メンバー</option>
            <option value="mine">あなたに関係</option>
            <option v-for="u in activeUsers" :key="u.actor" :value="u.actor">
              @{{ humanSlugOf(u.actor) ?? u.display_name }}
            </option>
          </select>
        </div>
        <p v-if="nodeFilter" class="node-filter">
          1 つのノードに絞っています
          <RouterLink to="/proposals" class="clear">すべて表示</RouterLink>
        </p>
      </div>

      <p v-if="listError" class="error">{{ listError }}</p>
      <p v-else-if="!loading && visibleItems.length === 0" class="empty">
        {{ filter === 'proposed' ? '該当する承認待ちはありません。処理した変更提案は「承認済み」「却下」で見られます。' : 'ありません。' }}
      </p>

      <ul class="items" role="list">
        <li v-for="item in visibleItems" :key="item.revision.id">
          <button type="button" class="note-card item" :class="{ sel: item.revision.id === selectedId, awaiting: item.revision.state === 'proposed' }" @click="open(item)">
            <span class="item-top">
              <span class="item-title">{{ item.node.title ?? item.node.path }}</span>
              <span v-if="isTeam && isRelatedTo(item, viewerActor)" class="mine-tag">関係あり</span>
              <span class="item-time tnum">{{ relativeTime(item.revision.created_at) }}</span>
            </span>
            <span class="item-reason">{{ item.revision.message ?? '（理由なし）' }}</span>
            <span class="item-meta">
              <ActorLabel :actor="item.revision.author" :sponsor="item.revision.sponsor" />
              <span class="sep">·</span>
              <span class="mono">{{ item.node.path }}</span>
              <span v-if="item.stale && item.revision.state === 'proposed'" class="stale" title="提案の土台が今の版ではありません。承認すると今の版とマージし、重なっていれば衝突になります">土台が古い</span>
              <span v-if="item.revision.state === 'merged' && item.merged_rev" class="tnum">r{{ item.merged_rev }} にマージ</span>
            </span>
          </button>
        </li>
      </ul>
      <div v-if="nextCursor" class="more">
        <button type="button" class="btn btn-ghost" :disabled="loadingMore" @click="loadMore">{{ loadingMore ? '読み込んでいます…' : 'さらに読む' }}</button>
      </div>
    </section>

    <PaneResizer v-model="listWidth" class="resize-list" :min="260" :max="640" :measure="() => listEl?.offsetWidth ?? 0" label="一覧の幅" />
    <section class="detail-pane" aria-label="変更提案の中身">
      <div v-if="!selected" class="placeholder">
        <button v-if="selectedId" type="button" class="btn btn-ghost back" @click="back">← 一覧へ</button>
        <!-- 承認・却下すると提案は「承認待ち」の一覧から外れるので、結果はここに残す -->
        <p v-if="outcome" class="outcome" :class="outcome.kind" role="status">{{ outcome.text }}</p>
        <p v-else-if="selectedId && !loading" class="hint">この変更提案は一覧にありません（処理済みかもしれません）</p>
        <p v-else-if="!selectedId" class="hint">左の一覧から変更提案を選んでください</p>
      </div>

      <article v-else class="detail">
        <button type="button" class="btn btn-ghost back" @click="back">← 一覧へ</button>

        <header class="detail-head">
          <p class="mono path">
            <RouterLink :to="`/n/${selected.node.id}`" class="path-link">{{ selected.node.path }}</RouterLink>
            <span class="kind">{{ kindLabel(selected.node.kind) }}</span>
          </p>
          <h2 class="detail-title">{{ selected.revision.message ?? '（理由なし）' }}</h2>
          <p class="detail-meta">
            <ActorLabel :actor="selected.revision.author" :sponsor="selected.revision.sponsor" />
            <span>が</span>
            <span class="tnum" :title="formatDateTime(selected.revision.created_at)">{{ relativeTime(selected.revision.created_at) }}</span>
            <span>に提案</span>
            <span class="sep">·</span>
            <span class="tnum">r{{ selected.base_rev }} → r{{ selected.revision.rev }}</span>
            <span class="sep">·</span>
            <span>{{ REVISION_STATE_LABELS[selected.revision.state] }}</span>
            <template v-if="selected.revision.state === 'merged' && selected.merged_rev">
              <span class="sep">·</span>
              <RouterLink :to="`/n/${selected.node.id}/history`" class="tnum">r{{ selected.merged_rev }} にマージ</RouterLink>
            </template>
            <template v-if="selected.node.created_by">
              <span class="sep">·</span>
              <span>作成 <ActorLabel :actor="selected.node.created_by" :sponsor="selected.node.sponsor" /></span>
            </template>
          </p>
        </header>

        <div v-if="selected.stale && selected.revision.state === 'proposed' && mergeable" class="note">
          <p class="warn-text">
            この提案は r{{ selected.base_rev }} を土台にしていますが、いまの版は r{{ selected.node.rev }} です。
            先に入った変更と重ならないので、承認すると今の版とマージして取り込みます。下の「マージの結果」が、承認したら入る中身です。
          </p>
          <ul v-if="preview && preview.warnings.length" class="notes">
            <li v-for="w in preview.warnings" :key="w">{{ w }}</li>
          </ul>
        </div>
        <div v-else-if="selected.stale && selected.revision.state === 'proposed'" class="warn">
          <p class="warn-text">
            この提案は r{{ selected.base_rev }} を土台にしていますが、いまの版は r{{ selected.node.rev }} です。
            <template v-if="preview">先に入った変更と重なるため、承認すると「衝突」になり、本文は変わりません。</template>
            <template v-else>マージできるかを確かめています…</template>
            下の「先に入った変更」や「今の版との差」を確かめてから却下するか、
            <RouterLink :to="`/n/${selected.node.id}/edit`">編集画面で手で合わせる</RouterLink>ことができます。
          </p>
          <template v-if="mergeConflicts.length">
            <h3 class="kicker conflicts-title">重なった箇所</h3>
            <ul class="notes">
              <li v-for="(c, i) in mergeConflicts" :key="i">{{ conflictText(c, selected.base_rev) }}</li>
            </ul>
          </template>
          <p v-if="previewError" class="warn-text">マージの結果を読めませんでした: {{ previewError }}</p>
        </div>

        <p v-if="outcome" class="outcome" :class="outcome.kind" role="status">
          {{ outcome.text }}
          <template v-if="outcome.kind === 'conflicted'">
            <RouterLink :to="`/n/${selected.node.id}/edit`" class="outcome-link">編集画面を開く</RouterLink>
          </template>
        </p>

        <section v-if="diffMode === 'merged' ? preview && preview.meta_changes.length : diff && diff.meta_changes.length" class="section">
          <h3 class="kicker">本文以外の変更</h3>
          <MetaChangeList :changes="diffMode === 'merged' ? (preview?.meta_changes ?? []) : (diff?.meta_changes ?? [])" />
        </section>

        <section class="section">
          <div class="diff-head">
            <h3 class="kicker">本文の差分</h3>
            <div v-if="selected.stale && selected.node.rev > selected.base_rev" class="seg diff-switch" role="group" aria-label="差分の見比べ方">
              <button v-if="mergeable" type="button" class="seg-opt" :class="{ on: diffMode === 'merged' }" @click="diffMode = 'merged'">
                マージの結果 (r{{ selected.node.rev }}→マージ後)
              </button>
              <button type="button" class="seg-opt" :class="{ on: diffMode === 'proposal' }" @click="diffMode = 'proposal'">
                提案 (r{{ selected.base_rev }}→r{{ selected.revision.rev }})
              </button>
              <button type="button" class="seg-opt" :class="{ on: diffMode === 'ahead' }" @click="diffMode = 'ahead'">
                先に入った変更 (r{{ selected.base_rev }}→r{{ selected.node.rev }})
              </button>
              <button type="button" class="seg-opt" :class="{ on: diffMode === 'vs_head' }" @click="diffMode = 'vs_head'">
                今の版との差 (r{{ selected.node.rev }}→r{{ selected.revision.rev }})
              </button>
            </div>
          </div>
          <template v-if="diffMode === 'merged'">
            <p v-if="previewError" class="error">{{ previewError }}</p>
            <p v-else-if="preview && !preview.mergeable" class="empty">重なる変更があるため、マージの結果はありません。ほかの見比べ方を選んでください。</p>
            <p v-else-if="preview && preview.unchanged" class="empty">提案の中身はすでに今の版に入っています。承認しても本文は変わりません。</p>
            <DiffView v-else-if="preview" :diff="preview.merged_diff" :caption="`r${preview.head_rev} → マージ後`" />
            <p v-else class="empty">マージの結果を読み込んでいます…</p>
          </template>
          <template v-else>
            <p v-if="diffError" class="error">{{ diffError }}</p>
            <DiffView v-else-if="diff" :diff="diff.diff" :caption="`r${diff.from_rev} → r${diff.to_rev}`" />
            <p v-else class="empty">差分を読み込んでいます…</p>
          </template>
        </section>

        <section v-if="selected.revision.state === 'proposed'" class="section review">
          <label class="field">
            <span class="kicker">コメント（任意）</span>
            <textarea v-model="comment" class="input" rows="2" placeholder="却下の理由など。提案したエージェントにも見えます" />
          </label>
          <div class="review-actions">
            <button type="button" class="btn btn-primary" :disabled="!!acting" :data-state="acting === 'approve' ? 'loading' : undefined" @click="review('approve')">
              {{ acting === 'approve' ? '承認しています…' : mergeable ? 'マージして承認' : '承認する' }}
            </button>
            <button type="button" class="btn btn-danger" :disabled="!!acting" @click="review('reject')">
              {{ acting === 'reject' ? '却下しています…' : '却下する' }}
            </button>
          </div>
        </section>
      </article>
    </section>
  </div>
</template>

<style scoped>
.inbox {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: var(--list-w, var(--size-picker)) minmax(0, 1fr);
  position: relative;
}
/* 一覧の幅は境目のつまみで変えられる（端末ごとに保存）。狭い画面では一覧と中身を行き来するので出さない */
.resize-list {
  left: var(--list-w, var(--size-picker));
}

.more {
  padding: var(--space-3) var(--space-4);
}
.list-pane {
  overflow-y: auto;
  border-right: var(--border-hairline) solid var(--color-rule-2);
  background: var(--color-desk);
}
.list-head {
  padding: var(--space-4) var(--space-4) var(--space-3);
  border-bottom: var(--border-hairline) solid var(--color-rule);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.pane-title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.seg {
  align-self: flex-start;
  flex-wrap: wrap;
}
.owner-filter {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.member-select {
  width: auto;
  min-width: 0;
  font-size: var(--text-xs);
}
.mine-tag {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--color-accent-d);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.warn-text {
  margin: 0;
}
.outcome-link {
  margin-left: var(--space-2);
  font-weight: var(--weight-ui-label);
}
.diff-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.diff-switch .seg-opt {
  font-size: var(--text-xs);
}
.node-filter {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.clear {
  margin-left: var(--space-2);
  color: var(--color-accent-d);
}

.items {
  list-style: none;
  margin: 0;
  padding: 0;
}
.item {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  width: 100%;
  border: 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
  background: transparent;
  text-align: left;
  font-family: var(--font-ui);
  color: var(--color-ink);
}
.item-top {
  display: flex;
  gap: var(--space-2);
  align-items: baseline;
}
.item-title {
  flex: 1;
  min-width: 0;
  font-weight: var(--weight-ui-label);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.item-time {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.item-reason {
  font-size: var(--text-sm);
  color: var(--color-ink-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.item-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.mono {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.sep {
  color: var(--color-rule-2);
}
.stale {
  font-size: var(--text-2xs);
  color: var(--color-rubric);
  border: var(--border-hairline) solid currentColor;
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}

/* あなたの承認待ち（金の用途 4）。左に細い金の点で示す（選択の縦線とは形を変える） */
.item.awaiting:not(.sel) .item-title::before {
  content: '';
  display: inline-block;
  width: var(--size-dot);
  height: var(--size-dot);
  margin-right: var(--space-2);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-round);
  vertical-align: 2px;
}

.detail-pane {
  overflow-y: auto;
  min-width: 0;
}
.placeholder {
  padding: var(--space-10) var(--space-6);
  color: var(--color-muted);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  max-width: var(--size-dialog-lg);
}
.hint {
  margin: 0;
}
.detail {
  max-width: var(--size-page);
  padding: var(--space-6) var(--space-8) var(--space-12);
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}
.back {
  display: none;
  align-self: flex-start;
}
.detail-head {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.path {
  margin: 0;
  display: flex;
  gap: var(--space-2);
  align-items: baseline;
  flex-wrap: wrap;
}
.path-link {
  color: var(--color-ink-2);
}
.kind {
  font-family: var(--font-ui);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.detail-title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  line-height: var(--leading-ui);
}
.detail-meta {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-muted);
}

.warn,
.outcome {
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
}
.warn,
.outcome.conflicted,
.outcome.error {
  border: var(--border-hairline) solid var(--color-rubric);
  background: var(--color-rubric-l);
  color: var(--color-rubric);
}
.note {
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
  border: var(--border-hairline) solid var(--color-rule-2);
  color: var(--color-ink-2);
}
.notes {
  margin: var(--space-2) 0 0;
  padding-left: var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.conflicts-title {
  margin-top: var(--space-3);
  color: inherit;
}
.outcome.applied,
.outcome.merged,
.outcome.rejected {
  border: var(--border-hairline) solid var(--color-rule-2);
  color: var(--color-ink-2);
}

.section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.kicker {
  margin: 0;
}
.review {
  padding-top: var(--space-4);
  border-top: var(--border-hairline) solid var(--color-rule);
}
.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.field textarea {
  resize: vertical;
  font-family: var(--font-ui);
}
.review-actions {
  display: flex;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.error {
  color: var(--color-rubric);
  font-size: var(--text-sm);
  padding: 0 var(--space-4);
}
.empty {
  color: var(--color-muted);
  font-size: var(--text-sm);
  padding: var(--space-4);
  margin: 0;
}

@media (max-width: 900px) {
  /* 狭い画面では一覧と中身を行き来する。URL に revisionId があれば中身を出す */
  .inbox {
    grid-template-columns: minmax(0, 1fr);
  }
  .inbox.has-detail .list-pane,
  .inbox:not(.has-detail) .detail-pane,
  .resize-list {
    display: none;
  }
  .list-pane {
    border-right: 0;
  }
  .back {
    display: inline-flex;
  }
  .detail {
    padding: var(--space-4) var(--space-4) var(--space-10);
    gap: var(--space-4);
  }
  .review-actions .btn {
    flex: 1;
    min-height: var(--size-tap);
  }
}
</style>
