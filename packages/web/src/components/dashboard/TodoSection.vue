<script setup lang="ts">
import { decisionOverdueDays, DECISION_OVERDUE_DAYS, humanAssigneeTag, humanSlugOf, TODO_DASHBOARD_LIMIT, TODO_STATES, type Actor, type TodoState, type TodoSummary, type TodoView, type UserRecord } from '@synapstor/shared'
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { api } from '@/api'
import TodoItemCard from '@/components/dashboard/TodoItemCard.vue'
import { formatDateTime, relativeTime, TODO_STATE_LABELS } from '@/composables/useFormat'

/**
 * 状況画面の ToDo 欄。終わっていない task を「あなたの番」（人宛て）と「ほかの ToDo」（エージェントの分・
 * 他のメンバー宛て）に分け、それぞれ「保留中 → 作業中 → 未着手」で並べる。ほかの ToDo は畳んでプロジェクトで絞る
 * （全プロジェクトの task が 1 列に積み上がって、自分が動くものが埋もれていたため。2026-12-03）。
 * 完了の累計は出さない（増え続けるだけで次に何をするかを語らない、利用者の判断）。直近 7 日に終わったものだけを畳んで見せる。
 * クイックメモの作成・編集・Undo 付き削除もここ。
 * チーム利用（decisions §30）では `assignee:human:<name>` と `assignee:human`（共通）を区別し、
 * 「あなたの番」に他メンバー個人宛てのタスクを混ぜない。
 */
const props = defineProps<{
  todos: TodoSummary
  now: number
  viewerActor?: Actor | null
  users?: UserRecord[]
  agentSponsors?: Map<string, Actor>
}>()
const emit = defineEmits<{ (e: 'refresh'): void }>()

const TODO_FOLD = 5
/** これより長く動いていない ToDo に「N 日動きなし」を添える。個人運用では 2 週間は普通に寝かせるので 30 日。表示だけで状態は変えない。 */
const STALE_DAYS = 30

const showAllTodo = ref(false)
const showDone = ref(false)
const showOthers = ref(false)
/** ほかの ToDo のプロジェクト絞り込み。'' は project タグなし。 */
const projectFilter = ref<string | null>(null)

const activeUsers = computed(() => (props.users ?? []).filter((u) => u.status === 'active'))
const isTeam = computed(() => activeUsers.value.length > 1)
function userLabel(actor: string): string {
  const found = (props.users ?? []).find((u) => u.actor === actor)
  return found?.display_name ?? humanSlugOf(actor) ?? actor
}
function isForViewer(item: TodoView): boolean {
  if (!item.for_human) return false
  if (!item.assignee || !props.viewerActor) return true
  return item.assignee === props.viewerActor
}
function assigneeBadge(item: TodoView): string | null {
  if (!item.for_human) return null
  if (item.assignee) {
    if (props.viewerActor && item.assignee === props.viewerActor) return isTeam.value ? 'あなた宛て' : 'あなた'
    return `${userLabel(item.assignee)} 宛て`
  }
  return isTeam.value ? '人間共通' : 'あなた'
}

// --- クイックメモ作成 ---
const showAddMemo = ref(false)
const newMemoText = ref('')
const newMemoPrio = ref<'' | 'p0' | 'p1' | 'p2' | 'p3'>('')
const defaultAssignee = () => (props.viewerActor && isTeam.value ? props.viewerActor : 'human')
const newMemoAssignee = ref<string>(defaultAssignee())
const newMemoForHuman = ref(true)
const isSubmittingMemo = ref(false)
const addMemoError = ref<string | null>(null)

watch(
  () => [props.viewerActor, isTeam.value] as const,
  () => {
    if (!showAddMemo.value) newMemoAssignee.value = defaultAssignee()
  },
)

async function submitQuickMemo(): Promise<void> {
  const text = newMemoText.value.trim()
  if (!text) return
  isSubmittingMemo.value = true
  addMemoError.value = null
  try {
    const assignee = isTeam.value ? newMemoAssignee.value : newMemoForHuman.value ? (props.viewerActor ?? 'human') : ''
    await api().createQuickTodo({
      text,
      ...(newMemoPrio.value ? { prio: newMemoPrio.value } : {}),
      for_human: Boolean(assignee),
      ...(assignee ? { assignee } : {}),
    })
    newMemoText.value = ''
    newMemoPrio.value = ''
    newMemoAssignee.value = defaultAssignee()
    showAddMemo.value = false
    emit('refresh')
  } catch (err) {
    addMemoError.value = err instanceof Error ? err.message : String(err)
  } finally {
    isSubmittingMemo.value = false
  }
}

// --- クイックメモ編集モーダル ---
const editingItem = ref<TodoView | null>(null)
const editTitle = ref('')
const editPrio = ref<'' | 'p0' | 'p1' | 'p2' | 'p3'>('')
const editAssignee = ref<string>('')
const editForHuman = ref(false)
const isSavingEdit = ref(false)
const editError = ref<string | null>(null)

function startEditMemo(item: TodoView): void {
  editingItem.value = item
  editTitle.value = item.title ?? item.tldr
  editPrio.value = (item.prio as '' | 'p0' | 'p1' | 'p2' | 'p3') ?? ''
  editForHuman.value = item.for_human
  editAssignee.value = item.assignee ? item.assignee : item.for_human ? 'human' : ''
  editError.value = null
}

function cancelEditMemo(): void {
  editingItem.value = null
}

async function saveEditMemo(): Promise<void> {
  if (!editingItem.value) return
  const id = editingItem.value.id
  const title = editTitle.value.trim()
  if (!title) return
  isSavingEdit.value = true
  editError.value = null
  try {
    const nodeRes = await api().getNode(id)
    const base_rev = nodeRes.node.rev
    // タグ更新: 既存タグから prio, assignee を調整（assignee:human:<name> も含めて外す）
    const existingTags = nodeRes.node.tags.filter((t) => !t.startsWith('prio:') && t !== 'assignee:human' && !t.startsWith('assignee:human:'))
    if (editPrio.value) existingTags.push(`prio:${editPrio.value}`)
    const targetAssignee = isTeam.value ? editAssignee.value : editForHuman.value ? (props.viewerActor ?? 'human') : ''
    if (targetAssignee) existingTags.push(humanAssigneeTag(targetAssignee))

    await api().mutateNode(id, {
      base_rev,
      title,
      tldr: title,
      tags: existingTags,
    })
    editingItem.value = null
    emit('refresh')
  } catch (err) {
    editError.value = err instanceof Error ? err.message : String(err)
  } finally {
    isSavingEdit.value = false
  }
}

// --- クイックメモ削除（5秒 Undo 付き） ---
const pendingDeletes = ref<Set<string>>(new Set())
const undoToast = ref<{ id: string; title: string; timer: ReturnType<typeof setTimeout> } | null>(null)

async function flushUndoToast(): Promise<void> {
  if (!undoToast.value) return
  const targetId = undoToast.value.id
  clearTimeout(undoToast.value.timer)
  undoToast.value = null
  try {
    const nodeRes = await api().getNode(targetId)
    await api().archiveNode(targetId, { base_rev: nodeRes.node.rev, reason: 'クイックメモの削除' })
  } catch {
    // 既に削除済みまたは失敗
  } finally {
    pendingDeletes.value.delete(targetId)
    emit('refresh')
  }
}

function requestDeleteMemo(item: TodoView): void {
  if (undoToast.value) {
    void flushUndoToast()
  }
  pendingDeletes.value.add(item.id)
  const timer = setTimeout(() => {
    void flushUndoToast()
  }, 5000)
  undoToast.value = {
    id: item.id,
    title: item.title ?? item.tldr,
    timer,
  }
}

function cancelDeleteMemo(): void {
  if (!undoToast.value) return
  clearTimeout(undoToast.value.timer)
  pendingDeletes.value.delete(undoToast.value.id)
  undoToast.value = null
}

onBeforeUnmount(() => {
  if (undoToast.value) {
    clearTimeout(undoToast.value.timer)
    void flushUndoToast()
  }
})

// --- 表示リスト計算 ---
const visible = computed(() => props.todos.items.filter((item) => !pendingDeletes.value.has(item.id)))
const mineItems = computed(() => visible.value.filter((item) => isForViewer(item)))
const otherItems = computed(() => visible.value.filter((item) => !isForViewer(item)))
/** ほかの ToDo に出てくるプロジェクト（件数の多い順）。 */
const projects = computed(() => {
  const counts = new Map<string, number>()
  for (const item of otherItems.value) counts.set(item.project ?? '', (counts.get(item.project ?? '') ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
})
const filteredOthers = computed(() =>
  projectFilter.value === null ? otherItems.value : otherItems.value.filter((item) => (item.project ?? '') === projectFilter.value),
)
const groupsOf = (items: TodoView[]) =>
  TODO_STATES.map((state) => ({ state, items: items.filter((item) => item.state === state) })).filter((group) => group.items.length > 0)
const mineGroups = computed(() => groupsOf(mineItems.value))
const otherGroups = computed(() => groupsOf(filteredOthers.value))
const shown = (state: TodoState, items: TodoView[]) => (state === 'todo' && !showAllTodo.value ? items.slice(0, TODO_FOLD) : items)

/** 人の番の判断が期限（§58）を過ぎた件数。見出しに添えて、止まっている判断があることを開かずに分かるようにする。 */
const overdueCount = computed(() => mineItems.value.filter((item) => decisionOverdueDays(item, props.now) !== null).length)

/** 動いていない日数。優先度 p0 / p1 は寝かせてよいものではないので数えない（目立たせたまま）。 */
function staleDays(item: TodoView): number | null {
  if (item.prio === 'p0' || item.prio === 'p1') return null
  const days = Math.floor((props.now - Date.parse(item.updated_at)) / (24 * 60 * 60 * 1000))
  return days >= STALE_DAYS ? days : null
}
</script>

<template>
  <section id="todos" class="todos" aria-labelledby="h-todos">
    <div class="todos-head">
      <h2 id="h-todos" class="kicker">ToDo</h2>
      <span class="count tnum">
        未完了 {{ todos.open }}
        <template v-if="todos.blocked > 0">
          <span class="sep">·</span>
          <span class="blocked-count">保留 {{ todos.blocked }}</span>
        </template>
      </span>
      <div class="head-actions">
        <button
          type="button"
          class="btn btn-ghost add-memo-btn"
          :class="{ on: showAddMemo }"
          @click="showAddMemo = !showAddMemo"
        >
          {{ showAddMemo ? '閉じる' : '+ メモを追加' }}
        </button>
      </div>
    </div>

    <!-- クイックメモ作成フォーム -->
    <div v-if="showAddMemo" class="quick-memo-form" role="region" aria-label="クイックメモ追加">
      <h3 class="form-title">後でやりたいこと・クイックメモの追加</h3>
      <textarea
        v-model="newMemoText"
        class="input-memo-text"
        rows="3"
        placeholder="メモ内容やタスクの概要を入力（1行目が題名になります）"
        :disabled="isSubmittingMemo"
      />
      <div class="form-options">
        <div class="option-field">
          <label for="memo-prio">優先度:</label>
          <select id="memo-prio" v-model="newMemoPrio" class="select-prio" :disabled="isSubmittingMemo">
            <option value="">通常</option>
            <option value="p0">P0 (最優先)</option>
            <option value="p1">P1 (高)</option>
            <option value="p2">P2 (中)</option>
            <option value="p3">P3 (低)</option>
          </select>
        </div>
        <div v-if="isTeam" class="option-field">
          <label for="memo-assignee">担当:</label>
          <select id="memo-assignee" v-model="newMemoAssignee" class="select-prio" :disabled="isSubmittingMemo">
            <option v-if="viewerActor" :value="viewerActor">自分宛て ({{ userLabel(viewerActor) }})</option>
            <option value="human">人間共通</option>
            <option v-for="u in activeUsers.filter((u) => u.actor !== viewerActor)" :key="u.actor" :value="u.actor">
              {{ u.display_name }} 宛て
            </option>
            <option value="">指定なし</option>
          </select>
        </div>
        <label v-else class="option-checkbox">
          <input v-model="newMemoForHuman" type="checkbox" :disabled="isSubmittingMemo" />
          <span>あなた宛て (assignee:human)</span>
        </label>
        <div class="form-buttons">
          <button type="button" class="btn btn-ghost" :disabled="isSubmittingMemo" @click="showAddMemo = false">
            キャンセル
          </button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="isSubmittingMemo || !newMemoText.trim()"
            @click="submitQuickMemo"
          >
            {{ isSubmittingMemo ? '保存中…' : '追加' }}
          </button>
        </div>
      </div>
      <p v-if="addMemoError" class="error-msg" role="alert">{{ addMemoError }}</p>
    </div>

    <!-- 削除 Undo スナックバー -->
    <div v-if="undoToast" class="undo-snackbar" role="status" aria-live="polite">
      <span class="undo-msg">「{{ undoToast.title }}」を削除しました</span>
      <button type="button" class="btn btn-ghost undo-btn" @click="cancelDeleteMemo">元に戻す</button>
    </div>

    <p v-if="todos.open === 0" class="empty">
      終わっていないタスクはありません。kind task のノードを作ると、<code>state:done</code> のタグが付くまでここに並びます。
    </p>

    <!-- あなたの番: 人宛ての ToDo。いつも開いておく（ここが空なら、あなたが動くことは無い） -->
    <div v-if="todos.open > 0" class="panel mine-panel">
      <h3 class="panel-head">
        あなたの番 <span class="tnum">{{ mineItems.length }}</span>
        <span v-if="overdueCount > 0" class="overdue-count tnum" :title="`${DECISION_OVERDUE_DAYS} 日以上、あなたの判断で止まっている ToDo`">うち {{ overdueCount }} 件が {{ DECISION_OVERDUE_DAYS }} 日以上止まっています</span>
      </h3>
      <p v-if="mineItems.length === 0" class="empty">あなたがやる ToDo はありません。</p>
      <div v-for="group in mineGroups" :key="`mine-${group.state}`" class="group">
        <h4 class="group-head" :class="`state-${group.state}`">
          {{ TODO_STATE_LABELS[group.state] }} <span class="tnum">{{ group.items.length }}</span>
        </h4>
        <ul class="items" role="list">
          <li v-for="item in group.items" :key="item.id">
            <TodoItemCard
              :item="item"
              :now="now"
              :mine="true"
              :badge="assigneeBadge(item)"
              :stale-days="staleDays(item)"
              :overdue-days="decisionOverdueDays(item, now)"
              :holder-sponsor="item.holder ? agentSponsors?.get(item.holder) : undefined"
              @edit="startEditMemo(item)"
              @delete="requestDeleteMemo(item)"
            />
          </li>
        </ul>
      </div>
    </div>

    <!-- ほかの ToDo: エージェントの分・他のメンバー宛て。畳んでおき、開いたらプロジェクトで絞れる -->
    <div v-if="otherItems.length > 0" class="panel">
      <button type="button" class="btn btn-ghost panel-toggle" :aria-expanded="showOthers" @click="showOthers = !showOthers">
        <span class="fold-icon" aria-hidden="true">{{ showOthers ? '▼' : '▶' }}</span>
        <span>ほかの ToDo <span class="tnum">{{ otherItems.length }}</span></span>
        <span class="panel-sub">エージェントの作業・ほかの人宛て</span>
      </button>
      <template v-if="showOthers">
        <div v-if="projects.length > 1" class="chips" role="group" aria-label="プロジェクトで絞る">
          <button type="button" class="chip" :class="{ on: projectFilter === null }" :aria-pressed="projectFilter === null" @click="projectFilter = null">すべて</button>
          <button
            v-for="[project, count] in projects"
            :key="project"
            type="button"
            class="chip"
            :class="{ on: projectFilter === project }"
            :aria-pressed="projectFilter === project"
            @click="projectFilter = projectFilter === project ? null : project"
          >
            {{ project || 'プロジェクトなし' }} <span class="tnum">{{ count }}</span>
          </button>
        </div>
        <div v-for="group in otherGroups" :key="`other-${group.state}`" class="group">
          <h4 class="group-head" :class="`state-${group.state}`">
            {{ TODO_STATE_LABELS[group.state] }} <span class="tnum">{{ group.items.length }}</span>
          </h4>
          <ul class="items" role="list">
            <li v-for="item in shown(group.state, group.items)" :key="item.id">
              <TodoItemCard
                :item="item"
                :now="now"
                :mine="false"
                :badge="assigneeBadge(item)"
                :stale-days="staleDays(item)"
                :holder-sponsor="item.holder ? agentSponsors?.get(item.holder) : undefined"
                @edit="startEditMemo(item)"
                @delete="requestDeleteMemo(item)"
              />
            </li>
          </ul>
          <button
            v-if="group.state === 'todo' && group.items.length > TODO_FOLD"
            type="button"
            class="btn btn-ghost more"
            :aria-expanded="showAllTodo"
            @click="showAllTodo = !showAllTodo"
          >
            {{ showAllTodo ? '畳む' : `ほか ${group.items.length - TODO_FOLD} 件を表示` }}
          </button>
        </div>
      </template>
    </div>
    <p v-if="todos.open > TODO_DASHBOARD_LIMIT" class="empty">先頭の {{ TODO_DASHBOARD_LIMIT }} 件だけを表示しています（全 {{ todos.open }} 件）。</p>

    <!-- 直近 7 日に終わったもの。累計は数えない -->
    <div v-if="todos.recent_done && todos.recent_done.length > 0" class="completed-section">
      <button
        type="button"
        class="btn btn-ghost toggle-done"
        :aria-expanded="showDone"
        @click="showDone = !showDone"
      >
        <span class="done-icon" aria-hidden="true">{{ showDone ? '▼' : '▶' }}</span>
        <span>この 7 日に終わったもの {{ todos.recent_done.length }} 件</span>
      </button>
      <ul v-if="showDone" class="items done-items" role="list">
        <li v-for="item in todos.recent_done" :key="item.id">
          <RouterLink :to="`/n/${item.id}`" class="item-card done-card">
            <span class="item-top">
              <span class="check-mark">✓</span>
              <span class="item-title done-title">{{ item.title ?? item.path }}</span>
              <span v-if="item.is_quick_memo" class="badge memo-badge">メモ</span>
            </span>
            <span class="item-foot tnum">
              <span v-if="item.project">{{ item.project }}</span>
              <span v-if="item.project" class="sep">·</span>
              <span :title="formatDateTime(item.updated_at)">{{ relativeTime(item.updated_at, now) }}に完了</span>
            </span>
          </RouterLink>
        </li>
      </ul>
    </div>

    <!-- 編集モーダルダイアログ -->
    <div v-if="editingItem" class="modal-overlay" @click.self="cancelEditMemo">
      <div class="modal-box" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <h3 id="modal-title" class="modal-title">メモの編集</h3>
        <div class="modal-body">
          <label class="modal-label" for="edit-title">題名・内容</label>
          <input id="edit-title" v-model="editTitle" type="text" class="input-text" :disabled="isSavingEdit" />

          <div class="form-options">
            <div class="option-field">
              <label for="edit-prio">優先度:</label>
              <select id="edit-prio" v-model="editPrio" class="select-prio" :disabled="isSavingEdit">
                <option value="">通常</option>
                <option value="p0">P0 (最優先)</option>
                <option value="p1">P1 (高)</option>
                <option value="p2">P2 (中)</option>
                <option value="p3">P3 (低)</option>
              </select>
            </div>
            <div v-if="isTeam" class="option-field">
              <label for="edit-assignee">担当:</label>
              <select id="edit-assignee" v-model="editAssignee" class="select-prio" :disabled="isSavingEdit">
                <option v-if="viewerActor" :value="viewerActor">自分宛て ({{ userLabel(viewerActor) }})</option>
                <option value="human">人間共通</option>
                <option v-for="u in activeUsers.filter((u) => u.actor !== viewerActor)" :key="u.actor" :value="u.actor">
                  {{ u.display_name }} 宛て
                </option>
                <option value="">指定なし</option>
              </select>
            </div>
            <label v-else class="option-checkbox">
              <input v-model="editForHuman" type="checkbox" :disabled="isSavingEdit" />
              <span>あなた宛て</span>
            </label>
          </div>
          <p v-if="editError" class="error-msg" role="alert">{{ editError }}</p>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-ghost" :disabled="isSavingEdit" @click="cancelEditMemo">
            キャンセル
          </button>
          <button
            type="button"
            class="btn btn-primary"
            :disabled="isSavingEdit || !editTitle.trim()"
            @click="saveEditMemo"
          >
            {{ isSavingEdit ? '保存中…' : '保存' }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.overdue-count {
  margin-left: var(--space-2);
  font-size: var(--text-xs);
  font-weight: normal;
  color: var(--color-rubric);
}
.todos {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
}
.todos-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
}
.kicker {
  margin: 0;
}
.count {
  flex: 1;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.blocked-count {
  color: var(--color-rubric);
}
.sep {
  color: var(--color-rule-2);
  margin: 0 var(--space-1);
}
.head-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.add-memo-btn {
  font-size: var(--text-xs);
  min-height: var(--size-tap);
  border: var(--border-hairline) solid var(--color-rule);
  padding: 0 var(--space-2);
}
.add-memo-btn.on {
  background: var(--color-desk-2);
  border-color: var(--color-control);
}

/* クイックメモ入力フォーム */
.quick-memo-form {
  padding: var(--space-3) var(--space-4);
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.form-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
  color: var(--color-ink);
}
.input-memo-text {
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-2);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-sm);
  background: var(--color-desk);
  color: var(--color-ink);
  font-family: inherit;
  font-size: var(--text-sm);
  resize: vertical;
}
.input-memo-text:focus {
  outline: 2px solid var(--color-focus);
}
.form-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}
.option-field {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.select-prio {
  padding: var(--space-1) var(--space-2);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-sm);
  background: var(--color-desk);
  color: var(--color-ink);
  font-size: var(--text-xs);
}
.option-checkbox {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  cursor: pointer;
}
.form-buttons {
  margin-left: auto;
  display: flex;
  gap: var(--space-2);
}
.btn-primary {
  background: var(--color-ink);
  color: var(--color-desk);
  border: none;
  border-radius: var(--radius-sm);
  padding: 0 var(--space-3);
  min-height: var(--size-tap);
  font-size: var(--text-sm);
  cursor: pointer;
}
.btn-primary:hover:not(:disabled) {
  opacity: 0.9;
}
.btn-primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.error-msg {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-xs);
}

/* Undo スナックバー */
.undo-snackbar {
  position: sticky;
  top: var(--space-2);
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  background: var(--color-ink);
  color: var(--color-desk);
  border-radius: var(--radius-md);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  font-size: var(--text-sm);
}
.undo-btn {
  color: var(--color-accent-l);
  font-weight: var(--weight-ui-strong);
  min-height: var(--size-tap);
}

.panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.panel-head {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  color: var(--color-ink);
}
.panel-toggle {
  align-self: stretch;
  display: flex;
  justify-content: flex-start;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
  min-height: var(--size-tap);
  font-size: var(--text-sm);
  color: var(--color-ink-2);
  text-align: left;
}
.panel-sub {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.fold-icon {
  font-size: var(--text-2xs);
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.chip {
  min-height: var(--size-tap);
  padding: 0 var(--space-3);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk);
  color: var(--color-ink-2);
  font: inherit;
  font-size: var(--text-xs);
  cursor: pointer;
}
.chip.on {
  border-color: var(--color-accent);
  color: var(--color-ink);
  background: var(--color-desk-2);
}
.group {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.group-head {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
  color: var(--color-ink-2);
}
.group-head.state-blocked {
  color: var(--color-rubric);
}

.items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-2);
}

.item-card {
  position: relative;
  display: flex;
  align-items: stretch;
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  color: var(--color-ink);
  transition: border-color 0.15s;
}
.item-card:hover {
  border-color: var(--color-control);
}

.item-top {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
}
.item-title {
  flex: 1 1 12em;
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
.memo-badge {
  border-color: var(--color-control);
  color: var(--color-control);
}
.item-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  font-size: var(--text-xs);
  color: var(--color-muted);
}


/* 完了タスク一覧 */
.completed-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
.toggle-done {
  align-self: flex-start;
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-muted);
  min-height: var(--size-tap);
}
.toggle-done:hover {
  color: var(--color-ink);
}
.done-icon {
  font-size: var(--text-2xs);
}
.done-items {
  opacity: 0.85;
}
.done-card {
  padding: var(--space-2) var(--space-4);
  background: var(--color-desk);
  border: var(--border-hairline) dashed var(--color-rule);
  text-decoration: none;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.done-card:hover {
  border-color: var(--color-rule-2);
}
.check-mark {
  color: var(--color-muted);
  font-weight: bold;
}
.done-title {
  text-decoration: line-through;
  color: var(--color-muted);
}

/* モーダル */
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(0, 0, 0, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}
.modal-box {
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  max-width: 480px;
  width: 100%;
  display: flex;
  flex-direction: column;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
}
.modal-title {
  margin: 0;
  padding: var(--space-3) var(--space-4);
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.modal-body {
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.modal-label {
  font-size: var(--text-xs);
  font-weight: var(--weight-ui-strong);
  color: var(--color-ink-2);
}
.input-text {
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-2);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-sm);
  background: var(--color-desk);
  color: var(--color-ink);
  font-size: var(--text-sm);
}
.input-text:focus {
  outline: 2px solid var(--color-focus);
}
.modal-foot {
  padding: var(--space-3) var(--space-4);
  border-top: var(--border-hairline) solid var(--color-rule);
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}

.more {
  align-self: flex-start;
  min-height: var(--size-tap);
}
.empty {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-muted);
}

@media (min-width: 900px) {
  .items {
    grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--size-menu-lg)), 1fr));
  }
}
</style>
