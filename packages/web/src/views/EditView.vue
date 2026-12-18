<script setup lang="ts">
import { createTwoFilesPatch } from '@synapstor/markdown-core'
import { extractFileIds, type MutateNodeRequest, type NodeMeta, type RevisionConflictDetails } from '@synapstor/shared'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'

import { api, isApiError } from '@/api'
import DiffView from '@/components/diff/DiffView.vue'
import AttachmentPanel from '@/components/editor/AttachmentPanel.vue'
import ConflictPanel from '@/components/editor/ConflictPanel.vue'
import FindReplacePanel from '@/components/editor/FindReplacePanel.vue'
import MetaForm from '@/components/editor/MetaForm.vue'
import PaneResizer from '@/components/layout/PaneResizer.vue'
import { parseRepos, parseTags, type MetaFields } from '@/components/editor/metaFields'
import RenderedMarkdown from '@/components/render/RenderedMarkdown.vue'
import { primeFileMeta } from '@/composables/useFileMeta'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { usePaneWidth, widthVar } from '@/composables/usePaneWidth'
import { joinInsertion } from '@/render/attachments'
import { setBlockStyleMark, styleMarkNotices, type BlockStyleTarget } from '@/render/blockStyleEdit'
import { reorderTableRows, type TableSignature } from '@/render/tableSort'
import { paperVars } from '@/render/design'
import { useDesignStore } from '@/stores/design'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useUiStore } from '@/stores/ui'

/**
 * 分割編集（/n/:id/edit）。左にソース（textarea）、右にプレビュー。
 * WYSIWYG は Phase 2 以降（decisions §3）。保存は常に原文が正。
 *
 * 保存は POST /api/nodes/:id/mutations に replace_body を 1 つ送る。
 * 読み込んだときの rev を base_rev に付け、先に誰かが書いていれば
 * REVISION_CONFLICT（409）が返る。その場合は ConflictPanel で人に選ばせる。
 *
 * 狭い画面ではソース・プレビュー・情報をタブで切り替える（3 つを縦に積むと、
 * 打っている行とプレビューが画面の外に離れてしまうため）。
 *
 * 添付は「ファイルを添付」・ソース欄へのドラッグ＆ドロップ・貼り付けで上げ、返ってきた記法を
 * カーソルの位置に差し込む。上げた時点ではまだ本文に入っていないので、保存するまでノードとは結び付かない。
 */

const route = useRoute()
const router = useRouter()
const knowledge = useKnowledgeStore()
const ui = useUiStore()
const narrow = useMediaQuery('(max-width: 900px)')

/*
 * ソースとプレビューの境目（端末ごとに保存）。null は半々。
 * 書くことに集中したいときと、図や表の見え方を確かめたいときで、欲しい割り振りが違うため。
 */
const sourcePaneEl = ref<HTMLElement | null>(null)
const sourceWidth = usePaneWidth('edit-source', null, { min: 280, max: 2400 })

const nodeId = computed(() => String(route.params.id ?? ''))

const node = ref<NodeMeta | null>(null)
const baseRev = ref(0)
const originalBody = ref('')
const originalMeta = ref<MetaFields | null>(null)

const body = ref('')
const meta = ref<MetaFields>({ title: '', tldr: '', tags: '', status: 'draft', repos: '' })
/** プレビューのデザイン（decisions §42）。欄のタグをそのまま読み、design:<name> を付け替えるとその場で変わる。 */
const designs = useDesignStore()
void designs.ensure()
const previewResolved = computed(() => designs.resolve(parseTags(meta.value.tags)))
const previewDesign = computed(() => previewResolved.value.vars)
/** 型の印（decisions §43）が効いているデザインで引けないもの。プレビューの上に注記する。 */
const styleNotices = computed(() => styleMarkNotices(previewBody.value, previewResolved.value.design))
const reason = ref('')
const tldrAck = ref(false)

const loadError = ref<string | null>(null)
const saving = ref(false)
const saveError = ref<string | null>(null)
const statusText = ref('')
const conflict = ref<{ details: RevisionConflictDetails; message: string; hint: string } | null>(null)
/** 「自分の本文を残して合わせる」を選んだあと、最新の本文と見比べるための材料。 */
const mergeWith = ref<{ rev: number; body: string } | null>(null)

const tab = ref<'source' | 'preview' | 'meta'>('source')
const findOpen = ref(false)
const textarea = ref<HTMLTextAreaElement | null>(null)

/** プレビューは打つたびに描き直さず、少し待つ（mermaid と KaTeX の描き直しが重いため）。 */
const previewBody = ref('')
let previewTimer: ReturnType<typeof setTimeout> | null = null
watch(body, (text) => {
  if (previewTimer) clearTimeout(previewTimer)
  previewTimer = setTimeout(() => {
    previewBody.value = text
  }, 250)
})

function toFields(source: NodeMeta): MetaFields {
  return {
    title: source.title ?? '',
    tldr: source.tldr,
    tags: source.tags.join(' '),
    status: source.status === 'archived' ? 'deprecated' : source.status,
    repos: (source.repos ?? []).join('\n'),
  }
}

async function load(): Promise<void> {
  loadError.value = null
  try {
    const response = await api().getNode(nodeId.value)
    node.value = response.node
    baseRev.value = response.node.rev
    originalBody.value = response.body
    body.value = response.body
    previewBody.value = response.body
    originalMeta.value = toFields(response.node)
    meta.value = { ...originalMeta.value }
    reason.value = ''
    tldrAck.value = false
    conflict.value = null
    mergeWith.value = null
    saveError.value = null
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e)
  }
}

watch(nodeId, () => void load(), { immediate: true })

const bodyChanged = computed(() => body.value !== originalBody.value)
const metaChanged = computed(() => !!originalMeta.value && JSON.stringify(meta.value) !== JSON.stringify(originalMeta.value))
const dirty = computed(() => bodyChanged.value || metaChanged.value)
const tldrStale = computed(() => bodyChanged.value && meta.value.tldr.trim() === (originalMeta.value?.tldr ?? '').trim())

/** 送る本文。変わった欄だけを載せる（サーバーで「何を変えたか」が版に正しく残るように）。 */
function buildRequest(): MutateNodeRequest {
  const original = originalMeta.value
  const request: MutateNodeRequest = { base_rev: baseRev.value }
  if (bodyChanged.value) request.ops = [{ op: 'replace_body', text: body.value }]
  if (reason.value.trim()) request.reason = reason.value.trim()
  if (!original) return request
  if (meta.value.title.trim() !== original.title) request.title = meta.value.title.trim()
  if (meta.value.tldr.trim() !== original.tldr.trim()) request.tldr = meta.value.tldr.trim()
  else if (bodyChanged.value && tldrAck.value) request.tldr_unchanged_ack = true
  if (meta.value.tags !== original.tags) request.tags = parseTags(meta.value.tags)
  if (meta.value.status !== original.status) request.status = meta.value.status
  if (meta.value.repos !== original.repos) request.repos = parseRepos(meta.value.repos)
  return request
}

async function save(): Promise<void> {
  if (!dirty.value || saving.value) return
  if (tldrStale.value && !tldrAck.value) {
    saveError.value = '本文を変えたので、要約（tldr）を見直してください。このままでよければ「要約はこのままでよい」を選びます。'
    if (narrow.value) tab.value = 'meta'
    return
  }
  saving.value = true
  saveError.value = null
  try {
    const result = await api().mutateNode(nodeId.value, buildRequest())
    statusText.value =
      result.outcome === 'proposed'
        ? `変更提案として積みました（r${result.revision.rev}）。承認されると反映されます。`
        : `保存しました（r${result.node.rev}）`
    // 保存した内容を新しい土台にする。画面に残っている文字はそのまま
    node.value = result.node
    baseRev.value = result.node.rev
    originalBody.value = body.value
    originalMeta.value = toFields(result.node)
    meta.value = { ...originalMeta.value }
    reason.value = ''
    tldrAck.value = false
    mergeWith.value = null
    void knowledge.refresh()
  } catch (e) {
    if (isApiError(e, 'REVISION_CONFLICT') && e.shape.conflict) {
      conflict.value = { details: e.shape.conflict, message: e.shape.message, hint: e.shape.hint }
    } else if (isApiError(e)) {
      saveError.value = `${e.message}（${e.shape.hint}）`
    } else {
      saveError.value = String(e)
    }
  } finally {
    saving.value = false
  }
}

/** 自分の変更を捨てて、最新の版から始め直す。 */
async function reloadLatest(): Promise<void> {
  await load()
  statusText.value = '最新の版を読み込みました'
}

/**
 * 自分の本文を残し、土台だけを最新の版に付け替える。
 * 最新の本文との差分を出しておき、人が見ながら手で合わせてから保存し直す。
 */
async function keepMineAndMerge(): Promise<void> {
  const details = conflict.value?.details
  if (!details) return
  const latest = await api().getNode(nodeId.value)
  mergeWith.value = { rev: latest.node.rev, body: latest.body }
  baseRev.value = latest.node.rev
  node.value = latest.node
  originalBody.value = latest.body
  originalMeta.value = toFields(latest.node)
  conflict.value = null
  statusText.value = `土台を r${latest.node.rev} に付け替えました。差分を見て合わせてから保存してください。`
}

const mergeDiff = computed(() =>
  mergeWith.value ? createTwoFilesPatch(`r${mergeWith.value.rev}`, 'あなたの本文', mergeWith.value.body, body.value, '', '', { context: 2 }) : '',
)

function onKey(event: KeyboardEvent): void {
  const mod = event.metaKey || event.ctrlKey
  if (mod && event.key.toLowerCase() === 's') {
    event.preventDefault()
    void save()
  } else if (mod && event.key.toLowerCase() === 'f' && (!narrow.value || tab.value === 'source')) {
    event.preventDefault()
    findOpen.value = true
  }
}

/** 保存していない変更を、うっかり閉じて失わないように。 */
function onBeforeUnload(event: BeforeUnloadEvent): void {
  if (dirty.value) event.preventDefault()
}

onMounted(() => {
  window.addEventListener('keydown', onKey)
  window.addEventListener('beforeunload', onBeforeUnload)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('beforeunload', onBeforeUnload)
  if (previewTimer) clearTimeout(previewTimer)
})

onBeforeRouteLeave(() => {
  if (!dirty.value) return true
  return window.confirm('保存していない変更があります。破棄して移動しますか？')
})

// --- 添付 ----------------------------------------------------------------------

interface UploadItem {
  key: number
  name: string
  state: 'uploading' | 'error'
  message?: string
}

const uploads = ref<UploadItem[]>([])
const fileInput = ref<HTMLInputElement | null>(null)
/**
 * 本文の添付の一覧（置き換え・外す、decisions §38）。読む画面の「このノードの添付」から ?attachments=1 で開いて来る。
 * 既定で閉じておくのは、ふだんの編集ではソース欄の高さを取らないため。
 */
const attachmentsOpen = ref(route.query.attachments === '1')
const attachmentCount = computed(() => extractFileIds(body.value).length)
const dragging = ref(false)
let uploadSeq = 0

/** 記法をソース欄のカーソルの位置に差し込み、カーソルをその後ろに置く（続けて打てるように）。 */
async function insertAtCursor(snippets: string[]): Promise<void> {
  const el = textarea.value
  const start = el ? el.selectionStart : body.value.length
  const end = el ? el.selectionEnd : body.value.length
  const before = body.value.slice(0, start)
  const after = body.value.slice(end)
  const text = joinInsertion(before, after, snippets)
  if (!text) return
  body.value = before + text + after
  await nextTick()
  const caret = start + text.length
  el?.setSelectionRange(caret, caret)
}

/**
 * 1 つずつ順に上げる。並べて送ると、大きな動画が何本も同時にプロキシと /data の空きを取り合い、
 * どれも途中で 413・507 になりやすいため。上がったものから差し込むので、順番は選んだ順のまま。
 */
async function uploadFiles(files: File[]): Promise<void> {
  if (files.length === 0) return
  const items = files.map((file): UploadItem => ({ key: (uploadSeq += 1), name: file.name || 'file', state: 'uploading' }))
  uploads.value.push(...items)
  for (const [index, file] of files.entries()) {
    const item = items[index]!
    try {
      const result = await api().uploadFile(file, item.name)
      // プレビューがメタを問い合わせ直さずに描けるように
      primeFileMeta(result.file)
      uploads.value = uploads.value.filter((entry) => entry.key !== item.key)
      await insertAtCursor([result.markdown])
    } catch (e) {
      // 受けない種類（HEIC など）は hint に理由が入る（415）。そのまま見せる
      const message = isApiError(e) ? `${e.message}（${e.shape.hint}）` : e instanceof Error ? e.message : String(e)
      uploads.value = uploads.value.map((entry) => (entry.key === item.key ? { ...entry, state: 'error', message } : entry))
    }
  }
}

function dismissUpload(key: number): void {
  uploads.value = uploads.value.filter((entry) => entry.key !== key)
}

function onFilePicked(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  // 同じファイルを続けて選んでも change が鳴るように空にしておく
  input.value = ''
  void uploadFiles(files)
}

const hasFiles = (transfer: DataTransfer | null): boolean => !!transfer && Array.from(transfer.types).includes('Files')

function onDragOver(event: DragEvent): void {
  if (!hasFiles(event.dataTransfer)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  dragging.value = true
}

function onDrop(event: DragEvent): void {
  dragging.value = false
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (files.length === 0) return
  // 既定のままだと、ブラウザがファイルを開いて編集中の画面から離れてしまう
  event.preventDefault()
  void uploadFiles(files)
}

/**
 * 貼り付けにファイルが入っていれば上げる。ただし HTML も一緒に入っているとき（表計算・ワープロ・
 * ブラウザからのコピー）は文字の貼り付けを優先する。そうした場面は表の画像も添えて渡すので、
 * ファイルを優先すると、文字を貼りたいだけなのに画像が上がってしまう。
 */
function onPaste(event: ClipboardEvent): void {
  const data = event.clipboardData
  const files = Array.from(data?.files ?? [])
  if (files.length === 0 || data?.types.includes('text/html')) return
  event.preventDefault()
  void uploadFiles(files)
}

function widen(pattern: string): void {
  ui.openSearch(pattern)
}

function cancel(): void {
  void router.push(`/n/${nodeId.value}`)
}

/**
 * プレビューの表で並べた順を本文に書き戻す（decisions §41）。行を入れ替えるだけで、保存はふつうの編集と同じ。
 * 原文の中で表を突き合わせられなければ何もしない（false）。
 */
/**
 * プレビューの「この表の見た目」「この段落の見た目」（decisions §43）。表・段落の真上の印の行を置く・差し替える・外す。
 * 保存はふつうの編集と同じ（本文を書き換えるだけ）。原文の中で見つけられなければ何もしない（false）。
 */
function applyBlockStyle(target: BlockStyleTarget, name: string | null): boolean {
  const next = setBlockStyleMark(body.value, target, name)
  if (next === null) return false
  body.value = next
  previewBody.value = next
  return true
}

/** 型を作る・直す先。タグで選んだデザインがあればそれ、無ければ全体の既定（無ければ新しく作る）。 */
function manageBlockStyles(): void {
  const name = previewResolved.value.applied ?? 'default'
  void router.push(designs.byName.has(name) ? `/settings/design/${name}#h-block-styles` : `/settings/design/${name}?new=1#h-block-styles`)
}

function applyTableOrder(sig: TableSignature, order: number[]): boolean {
  const next = reorderTableRows(body.value, sig, order)
  if (next === null) return false
  body.value = next
  previewBody.value = next
  return true
}
</script>

<template>
  <div class="edit">
    <header class="bar">
      <button type="button" class="btn btn-ghost" @click="cancel">← 本文へ</button>
      <div class="where">
        <span class="kicker">編集</span>
        <span class="path">{{ node?.path }}</span>
        <span v-if="node" class="rev tnum">r{{ baseRev }} を土台に</span>
      </div>
      <span class="spacer" />
      <span class="state" role="status">
        <template v-if="saving">保存しています…</template>
        <template v-else-if="dirty">保存していない変更があります</template>
        <template v-else>{{ statusText }}</template>
      </span>
      <input v-model="reason" class="input reason" placeholder="変更の理由（任意）" :maxlength="500" />
      <button type="button" class="btn btn-primary" :disabled="!dirty || saving" :data-state="saving ? 'loading' : undefined" @click="save">
        {{ saving ? '保存しています…' : '保存する' }}
      </button>
    </header>

    <p v-if="loadError" class="error">{{ loadError }}</p>

    <template v-else>
      <div class="notices">
        <ConflictPanel v-if="conflict" :conflict="conflict.details" :message="conflict.message" :hint="conflict.hint" @reload="reloadLatest" @merge="keepMineAndMerge" />
        <p v-if="saveError" class="error-box" role="alert">{{ saveError }}</p>
        <ul v-if="uploads.length" class="uploads" aria-label="添付">
          <li v-for="item in uploads" :key="item.key" :class="['upload', item.state]" :role="item.state === 'error' ? 'alert' : 'status'">
            <span class="upload-name">{{ item.name }}</span>
            <template v-if="item.state === 'uploading'"><span class="upload-state">上げています…</span></template>
            <template v-else>
              <span class="upload-state">{{ item.message }}</span>
              <button type="button" class="btn btn-ghost upload-dismiss" @click="dismissUpload(item.key)">閉じる</button>
            </template>
          </li>
        </ul>
        <section v-if="mergeWith" class="merge">
          <div class="merge-head">
            <span class="kicker no-caps">最新の版（r{{ mergeWith.rev }}）とあなたの本文の違い</span>
            <button type="button" class="btn btn-ghost" @click="mergeWith = null">閉じる</button>
          </div>
          <DiffView :diff="mergeDiff" :caption="`r${mergeWith.rev} → あなたの本文`" />
        </section>
      </div>

      <div class="seg tabs" role="tablist" aria-label="表示">
        <button type="button" role="tab" class="seg-opt" :class="{ on: tab === 'source' }" :aria-selected="tab === 'source'" @click="tab = 'source'">ソース</button>
        <button type="button" role="tab" class="seg-opt" :class="{ on: tab === 'preview' }" :aria-selected="tab === 'preview'" @click="tab = 'preview'">プレビュー</button>
        <button type="button" role="tab" class="seg-opt" :class="{ on: tab === 'meta' }" :aria-selected="tab === 'meta'" @click="tab = 'meta'">情報</button>
      </div>

      <div class="panes" :class="[`show-${tab}`, { sized: sourceWidth !== null }]" :style="widthVar('--source-w', sourceWidth)">
        <section class="pane meta-pane" aria-label="情報">
          <MetaForm v-model="meta" v-model:ack="tldrAck" :tldr-stale="tldrStale" :show-repos="node?.kind === 'project' || node?.kind === 'app'" />
        </section>

        <section ref="sourcePaneEl" class="pane source-pane" aria-label="ソース">
          <PaneResizer
            v-if="!narrow"
            v-model="sourceWidth"
            class="resize-source"
            :min="280"
            :max="2400"
            :measure="() => sourcePaneEl?.offsetWidth ?? 0"
            label="ソース欄の幅"
          />
          <FindReplacePanel v-if="findOpen" v-model:source="body" :textarea="textarea" :open="findOpen" @close="findOpen = false" @widen="widen" />
          <div class="source-tools">
            <button type="button" class="btn btn-secondary" @click="fileInput?.click()">ファイルを添付</button>
            <button v-if="attachmentCount > 0 || attachmentsOpen" type="button" class="btn btn-ghost" :aria-expanded="attachmentsOpen" @click="attachmentsOpen = !attachmentsOpen">
              本文の添付（{{ attachmentCount }}）{{ attachmentsOpen ? 'を閉じる' : 'の置き換え・外す' }}
            </button>
            <span class="source-hint">ソース欄へのドラッグや貼り付けでも添付できます</span>
            <input ref="fileInput" type="file" multiple class="file-input" tabindex="-1" aria-hidden="true" @change="onFilePicked" />
          </div>
          <!-- 保存して版が進んだら作り直す（「保存すると反映されます」の知らせを残さないため） -->
          <AttachmentPanel v-if="attachmentsOpen" :key="baseRev" v-model="body" class="attachment-panel" @changed="tldrAck = true" />
          <textarea
            ref="textarea"
            v-model="body"
            class="source"
            :class="{ dropping: dragging }"
            spellcheck="false"
            aria-label="Markdown のソース"
            @dragover="onDragOver"
            @dragleave="dragging = false"
            @drop="onDrop"
            @paste="onPaste"
          />
        </section>

        <section class="pane preview-pane" aria-label="プレビュー">
          <ul v-if="styleNotices.length" class="style-notices" role="status">
            <li v-for="notice in styleNotices" :key="`${notice.line}-${notice.name}`">
              {{ notice.line }} 行目の型「{{ notice.name }}」は{{ notice.reason === 'kind' ? '種類が違うため当たりません（表の型と段落の型を取り違えています）' : '見つかりません。標準の見た目で描いています' }}
            </li>
          </ul>
          <div class="sheet preview" :style="paperVars(previewDesign)">
            <RenderedMarkdown
              :body="previewBody"
              :base-path="node?.path"
              :apply-table-order="applyTableOrder"
              :design-vars="previewDesign"
              :design="previewResolved.design"
              :apply-block-style="applyBlockStyle"
              :manage-block-styles="manageBlockStyles"
            />
          </div>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.edit {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.bar {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-4);
  border-bottom: var(--border-hairline) solid var(--color-rule-2);
  flex-wrap: wrap;
}
.where {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.path {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.rev {
  font-size: var(--text-2xs);
  color: var(--color-muted);
  white-space: nowrap;
}
.state {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.reason {
  width: var(--size-menu);
}

.notices {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: 0 var(--space-4);
}
.notices:not(:empty) {
  padding-top: var(--space-3);
}
/* 衝突の差分が長くても、ソース欄が押し潰されないよう上半分で止めてスクロールさせる */
.notices {
  max-height: 50vh;
  overflow-y: auto;
  flex: none;
}
.error-box {
  margin: 0;
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rubric);
  border-radius: var(--radius-md);
  background: var(--color-rubric-l);
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.uploads {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.upload {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  padding: var(--space-2) var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
}
.upload.error {
  border-color: var(--color-rubric);
  background: var(--color-rubric-l);
  color: var(--color-rubric);
}
.upload-name {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.upload-state {
  flex: 1;
  min-width: 0;
}
.upload.uploading .upload-state {
  color: var(--color-muted);
}
.upload-dismiss {
  margin-left: auto;
}

.source-tools {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  margin-bottom: var(--space-2);
}
.attachment-panel {
  margin-bottom: var(--space-2);
}
.source-hint {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
/* 見た目はボタンに任せ、選ぶ窓を開くだけに使う */
.file-input {
  display: none;
}

.merge {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  max-height: 40vh;
  overflow-y: auto;
}
.merge-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.tabs {
  display: none;
}

.panes {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  gap: var(--space-3) var(--space-4);
  padding: var(--space-3) var(--space-4) var(--space-4);
}
/* プレビューが読めなくなるほど狭めない（右に --size-col-lg は残す） */
.panes.sized {
  grid-template-columns: min(var(--source-w), calc(100% - var(--size-col-lg))) minmax(0, 1fr);
}
.meta-pane {
  grid-column: 1 / -1;
}
.pane {
  min-width: 0;
  min-height: 0;
}

.source-pane {
  display: flex;
  flex-direction: column;
  position: relative;
}
/* プレビューとの間（gap の真ん中） */
.resize-source {
  left: calc(100% + var(--space-4) / 2);
}
/* ソース欄は机の上の入力欄。紙の色は使わない（紙はプレビューの側） */
.source {
  flex: 1;
  min-height: var(--size-figure-min);
  width: 100%;
  padding: var(--space-4);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.7;
  color: var(--color-ink);
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  resize: none;
  tab-size: 2;
}
.source:focus-visible {
  border-color: var(--color-accent-d);
  outline-offset: 0;
}
/* ファイルを持ってきている間は、ここに落とせることを点線の枠で示す（金は主ボタンと選択に取っておく） */
.source.dropping {
  border-style: dashed;
  border-color: var(--color-ink-2);
  background: var(--color-desk-3);
}

.preview-pane {
  overflow-y: auto;
}
.preview {
  padding: var(--space-6) var(--space-8);
  min-height: 100%;
  /* 狭い画面ではプレビューの欄が縦の flex になる。縮むと紙が欄の高さで切れ、本文だけがはみ出して見えるので縮ませない */
  flex-shrink: 0;
}
.style-notices {
  margin: 0;
  padding: var(--space-2) var(--space-4) var(--space-2) var(--space-8);
  border-bottom: var(--border-hairline) solid var(--color-rubric);
  font-size: var(--text-xs);
  color: var(--color-ink);
  background: var(--color-desk);
}

.error {
  color: var(--color-rubric);
  padding: var(--space-6);
}

@media (max-width: 900px) {
  .bar {
    padding: var(--space-2) var(--space-3);
    gap: var(--space-2);
  }
  .where {
    order: 2;
    flex-basis: 100%;
  }
  .reason {
    order: 3;
    flex: 1;
    width: auto;
  }
  .bar .btn-primary {
    order: 4;
  }
  .state {
    display: none;
  }

  .tabs {
    display: inline-flex;
    margin: var(--space-3) var(--space-3) 0;
    align-self: flex-start;
  }
  .panes,
  .panes.sized {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    padding: var(--space-3);
  }
  .panes .pane {
    display: none;
  }
  .panes.show-source .source-pane,
  .panes.show-preview .preview-pane,
  .panes.show-meta .meta-pane {
    display: flex;
    flex-direction: column;
  }
  .meta-pane {
    overflow-y: auto;
  }
  .preview {
    padding: var(--space-4);
  }
}
</style>
