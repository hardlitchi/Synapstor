<script setup lang="ts">
import { validateNodePath, type ImportAction, type ImportConflictMode, type ImportPlan, type ImportStatus } from '@synapstor/shared'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { api, isApiError } from '@/api'
import { formatBytes } from '@/render/attachments'
import { defaultImportPrefix } from '@/render/share'
import { useKnowledgeStore } from '@/stores/knowledge'

/**
 * 取り込む（docs/design/sharing.md §3）。.md と .zip（Synapstor のバンドル）を複数まとめて受ける。
 *
 * 必ず 2 段: ファイルと選択（取り込み先・衝突の扱い・状態）が決まるたびに計画（dry run）を出し、人が読んでから
 * 「取り込む」で実行する。実行には計画の sha256 を expect で付け、計画のあとにファイルか選択が変わっていたら
 * serve が IMPORT_PLAN_STALE で断る（見せた計画と違うものを入れない）。
 *
 * 取り込み先の既定は `/shared/<送り手の表示名の slug>`。計画で送り手が分かってから入れ直す
 * （利用者が自分で書き換えたあとは触らない）。他人のノードが自分の木に混ざらないよう、空にもできるが既定は分ける。
 * 状態の既定は下書き。他人の仕様が「有効」としてエージェントに並ばないように。
 */

const emit = defineEmits<{ close: [] }>()

const knowledge = useKnowledgeStore()
const dialog = ref<HTMLElement | null>(null)
const input = ref<HTMLInputElement | null>(null)

const files = ref<File[]>([])
const prefix = ref(defaultImportPrefix(null))
/** 利用者が取り込み先を書き換えたか。書き換えたら、送り手の名前で入れ直さない。 */
const prefixTouched = ref(false)
const conflict = ref<ImportConflictMode>('skip')
const status = ref<ImportStatus>('draft')

const plan = ref<ImportPlan | null>(null)
const result = ref<ImportPlan | null>(null)
const planning = ref(false)
const applying = ref(false)
const error = ref<string | null>(null)
const dragging = ref(false)

const prefixProblem = computed(() => {
  const value = prefix.value.trim()
  return value ? validateNodePath(value) : null
})

const ACTION_LABELS: Record<ImportAction, string> = {
  create: '作成',
  update: '更新',
  unchanged: '変更なし',
  skip: '飛ばす',
  failed: '失敗',
}
const ACTION_ORDER: ImportAction[] = ['create', 'update', 'unchanged', 'skip', 'failed']

const CONFLICTS: { value: ImportConflictMode; label: string; hint: string }[] = [
  { value: 'skip', label: '飛ばす', hint: '同じパスに既にあるものは入れません' },
  { value: 'rename', label: '名前を変える', hint: '末尾に -2・-3 … を付けて別に作ります' },
  { value: 'update', label: '差し替える', hint: '既にあるものを新しい版で置き換えます（版は残ります）' },
]
const STATUSES: { value: ImportStatus; label: string }[] = [
  { value: 'draft', label: '下書き' },
  { value: 'active', label: '公開' },
]

const writable = computed(() => !!plan.value && plan.value.counts.create + plan.value.counts.update > 0)

function describe(e: unknown): string {
  if (isApiError(e)) return e.shape.hint ? `${e.message} — ${e.shape.hint}` : e.message
  return e instanceof Error ? e.message : String(e)
}

function accept(list: FileList | File[] | null | undefined): void {
  if (!list) return
  const picked = Array.from(list).filter((file) => /\.(md|markdown|zip)$/i.test(file.name))
  const skipped = Array.from(list).length - picked.length
  // 同じ名前・大きさのものは二度入れない（ドラッグを重ねたとき）
  const seen = new Set(files.value.map((file) => `${file.name}:${file.size}`))
  files.value = [...files.value, ...picked.filter((file) => !seen.has(`${file.name}:${file.size}`))]
  error.value = skipped > 0 ? `${skipped} 件は .md か .zip ではないので外しました` : null
  result.value = null
}

function onPick(event: Event): void {
  const target = event.target as HTMLInputElement
  accept(target.files)
  // 同じファイルを外してから選び直したときも change が来るように
  target.value = ''
}

function onDrop(event: DragEvent): void {
  dragging.value = false
  accept(event.dataTransfer?.files)
}

function remove(index: number): void {
  files.value = files.value.filter((_, i) => i !== index)
  result.value = null
}

function options() {
  const value = prefix.value.trim().replace(/\/+$/, '')
  return { ...(value ? { prefix: value } : {}), conflict: conflict.value, status: status.value }
}

let seq = 0
async function makePlan(): Promise<void> {
  const mine = ++seq
  plan.value = null
  if (files.value.length === 0 || prefixProblem.value) {
    planning.value = false
    return
  }
  planning.value = true
  try {
    const next = await api().importFiles(files.value, { dryRun: true, ...options() })
    if (mine !== seq) return
    // 送り手が分かったら取り込み先の既定を入れ直す。計画は取り込み先で変わるので、出し直す
    if (!prefixTouched.value && next.exported_by) {
      const suggested = defaultImportPrefix(next.exported_by)
      if (suggested !== prefix.value) {
        prefix.value = suggested
        return
      }
    }
    plan.value = next
    error.value = null
  } catch (e) {
    if (mine !== seq) return
    error.value = describe(e)
  } finally {
    if (mine === seq) planning.value = false
  }
}

let timer: ReturnType<typeof setTimeout> | null = null
function schedulePlan(wait: number): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void makePlan(), wait)
}
watch(files, () => schedulePlan(0))
watch([conflict, status], () => schedulePlan(0))
watch(prefix, () => schedulePlan(400))

async function apply(): Promise<void> {
  const current = plan.value
  if (!current || applying.value) return
  applying.value = true
  error.value = null
  try {
    result.value = await api().importFiles(files.value, { dryRun: false, expect: current.sha256, ...options() })
    plan.value = null
    void knowledge.refresh()
  } catch (e) {
    if (isApiError(e, 'IMPORT_PLAN_STALE')) {
      error.value = '計画を出したあとにファイルか選択が変わりました。新しい計画を確かめてから、もう一度押してください'
      await makePlan()
    } else {
      error.value = describe(e)
    }
  } finally {
    applying.value = false
  }
}

function startOver(): void {
  result.value = null
  files.value = []
}

function close(): void {
  if (!applying.value) emit('close')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') close()
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  await nextTick()
  dialog.value?.focus()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  if (timer) clearTimeout(timer)
})

const shown = computed(() => result.value ?? plan.value)
const linked = computed(() => (result.value ? result.value.items.filter((item) => item.node_id && (item.action === 'create' || item.action === 'update')) : []))
</script>

<template>
  <div class="dialog-backdrop" @click.self="close">
    <div ref="dialog" class="dialog import" role="dialog" aria-modal="true" aria-labelledby="import-title" tabindex="-1">
      <h2 id="import-title" class="dialog-title">取り込む</h2>
      <p class="hint">
        ほかの Synapstor から書き出した <code>.md</code> と <code>.synapstor.zip</code> を取り込みます。HTML と PDF は取り込めません
        （PDF は書き出しの画面で作ります。ブラウザの印刷の画面で「PDF に保存」を選びます）。
        取り込んだノードには <code>source:import</code> のタグが付き、作者はあなたになります。取り込んだタスクは状況画面の ToDo には出ません。
      </p>

      <template v-if="!result">
        <div
          class="drop"
          :class="{ over: dragging }"
          @dragover.prevent="dragging = true"
          @dragleave="dragging = false"
          @drop.prevent="onDrop"
        >
          <p class="drop-text">ここにファイルを落とすか</p>
          <button type="button" class="btn btn-secondary" @click="input?.click()">ファイルを選ぶ</button>
          <input ref="input" class="file-input" type="file" multiple accept=".md,.markdown,.zip,text/markdown,application/zip" @change="onPick" />
        </div>

        <ul v-if="files.length > 0" class="files">
          <li v-for="(file, i) in files" :key="`${file.name}:${file.size}`">
            <span class="file-name">{{ file.name }}</span>
            <span class="file-size tnum">{{ formatBytes(file.size) }}</span>
            <button type="button" class="btn btn-ghost remove" :aria-label="`${file.name} を外す`" @click="remove(i)">外す</button>
          </li>
        </ul>

        <div class="options">
          <div class="field">
            <label for="import-prefix">取り込み先</label>
            <input
              id="import-prefix"
              v-model="prefix"
              class="input mono"
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              :aria-invalid="prefixProblem ? 'true' : undefined"
              placeholder="空ならバンドルのパスのまま"
              @input="prefixTouched = true"
            />
            <span v-if="prefixProblem" class="error">{{ prefixProblem }}</span>
            <span v-else class="hint">送り手のパスの前に付けます（例: <code>{{ prefix || '' }}/projects/x</code>）</span>
          </div>

          <fieldset class="group">
            <legend class="legend">同じパスに既にあるとき</legend>
            <div class="seg" role="radiogroup" aria-label="同じパスに既にあるとき">
              <button
                v-for="option in CONFLICTS"
                :key="option.value"
                type="button"
                role="radio"
                class="seg-opt"
                :class="{ on: conflict === option.value }"
                :aria-checked="conflict === option.value"
                @click="conflict = option.value"
              >
                {{ option.label }}
              </button>
            </div>
            <span class="hint">{{ CONFLICTS.find((option) => option.value === conflict)?.hint }}</span>
          </fieldset>

          <fieldset class="group">
            <legend class="legend">取り込んだノードの状態</legend>
            <div class="seg" role="radiogroup" aria-label="取り込んだノードの状態">
              <button
                v-for="option in STATUSES"
                :key="option.value"
                type="button"
                role="radio"
                class="seg-opt"
                :class="{ on: status === option.value }"
                :aria-checked="status === option.value"
                @click="status = option.value"
              >
                {{ option.label }}
              </button>
            </div>
            <span class="hint">下書きにしておくと、確かめるまでエージェントの検索で「公開」の仕様として並びません</span>
          </fieldset>
        </div>
      </template>

      <section v-if="planning || shown" class="plan" aria-live="polite" aria-labelledby="import-plan-title">
        <h3 id="import-plan-title" class="kicker">{{ result ? '取り込みました' : '計画' }}</h3>
        <p v-if="planning" class="hint">ファイルを読んでいます…</p>
        <template v-else-if="shown">
          <p class="counts tnum">
            <span v-for="action in ACTION_ORDER" :key="action" class="count" :class="{ [`count-${action}`]: shown.counts[action] > 0 }">
              {{ ACTION_LABELS[action] }} {{ shown.counts[action] }}
            </span>
          </p>
          <p class="hint tnum">
            添付 {{ shown.files.count }} 件（{{ formatBytes(shown.files.bytes) }}<template v-if="shown.files.reused > 0">、うち {{ shown.files.reused }} 件は既にあります</template>）
            <template v-if="shown.exported_by"> · 送り手 {{ shown.exported_by }}</template>
          </p>
          <ul v-if="shown.warnings.length > 0" class="warnings">
            <li v-for="(warning, i) in shown.warnings" :key="i">
              {{ warning.message }}<span v-if="warning.path" class="mono"> {{ warning.path }}</span>
            </li>
          </ul>
          <ol class="items">
            <li v-for="(item, i) in shown.items" :key="`${item.file}:${i}`" :class="`item-${item.action}`">
              <span class="action">{{ ACTION_LABELS[item.action] }}</span>
              <span class="item-main">
                <RouterLink v-if="result && item.node_id && item.action !== 'failed' && item.action !== 'skip'" :to="`/n/${item.node_id}`" class="mono" @click="emit('close')">
                  {{ item.path }}
                </RouterLink>
                <span v-else class="mono">{{ item.path ?? item.source_path ?? item.file }}</span>
                <span v-if="item.source_path && item.path && item.source_path !== item.path" class="from mono">← {{ item.source_path }}</span>
                <span class="from">{{ item.file }}</span>
                <span v-for="(note, n) in item.notes" :key="n" class="note">{{ note }}</span>
              </span>
            </li>
          </ol>
        </template>
      </section>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <div class="dialog-actions">
        <template v-if="result">
          <button type="button" class="btn btn-ghost" @click="startOver">ほかのファイルを取り込む</button>
          <RouterLink v-if="linked[0]?.node_id" :to="`/n/${linked[0].node_id}`" class="btn btn-secondary" @click="emit('close')">最初のノードを開く</RouterLink>
          <button type="button" class="btn btn-primary" @click="close">閉じる</button>
        </template>
        <template v-else>
          <button type="button" class="btn btn-ghost" :disabled="applying" @click="close">やめる</button>
          <button type="button" class="btn btn-primary" :disabled="!writable || planning || applying" @click="apply">
            {{ applying ? '取り込んでいます…' : plan ? `取り込む（${plan.counts.create + plan.counts.update} 件）` : '取り込む' }}
          </button>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.import {
  width: min(var(--size-dialog-lg), 100%);
  max-height: calc(100dvh - 2 * var(--space-4));
  overflow-y: auto;
  font-family: var(--font-ui);
  color: var(--color-ink);
}
.import:focus {
  outline: none;
}
.hint {
  margin: 0;
  font-size: var(--text-xs);
  line-height: var(--leading-ui);
  color: var(--color-ink-2);
}
code,
.mono {
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}

.drop {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  padding: var(--space-6) var(--space-4);
  border: var(--border-thick) dashed var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk);
  text-align: center;
}
/* 落とせる場所の上にいる（金の用途 1: いま選んでいるもの） */
.drop.over {
  border-color: var(--color-accent);
  background: var(--color-accent-l);
}
.drop-text {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.file-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.files {
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: var(--text-sm);
}
.files li {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.file-name {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.file-size {
  flex: none;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.remove {
  flex: none;
}

.options {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.options .field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.options .field > label {
  margin: 0;
}
.group {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.legend {
  padding: 0;
  margin-bottom: var(--space-1);
  font-size: var(--text-xs);
  font-weight: var(--weight-ui-label);
  color: var(--color-ink-2);
}
.seg {
  align-self: flex-start;
  max-width: 100%;
}

.plan {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: var(--border-hairline) solid var(--color-rule-2);
}
.plan .kicker {
  margin: 0;
}
.counts {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}
.count {
  padding: 0 var(--space-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.count-create,
.count-update {
  color: var(--color-ink);
  border-color: var(--color-accent);
}
.count-failed {
  color: var(--color-rubric);
  border-color: var(--color-rubric);
}
.warnings {
  margin: 0;
  padding: var(--space-2) var(--space-3) var(--space-2) var(--space-6);
  border-left: var(--border-marker) solid var(--color-rubric);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.items {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: var(--size-terminal);
  overflow-y: auto;
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk);
  font-size: var(--text-sm);
}
.items li {
  display: flex;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-2);
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.items li:last-child {
  border-bottom: 0;
}
.action {
  flex: none;
  min-width: 4.5em;
  font-size: var(--text-xs);
  font-weight: var(--weight-ui-label);
  color: var(--color-ink-2);
}
.item-failed .action {
  color: var(--color-rubric);
}
.item-skip,
.item-unchanged {
  color: var(--color-muted);
}
.item-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.from,
.note {
  font-size: var(--text-2xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.item-failed .note {
  color: var(--color-rubric);
}
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.dialog-actions {
  flex-wrap: wrap;
}
.dialog-actions .btn {
  text-decoration: none;
}
@media (max-width: 720px) {
  .import {
    padding: var(--space-4);
  }
  .input {
    font-size: var(--doc-base);
  }
}
</style>
