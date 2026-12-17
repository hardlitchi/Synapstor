<script setup lang="ts">
import type { ExportPreview } from '@synapstor/shared'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { api, isApiError } from '@/api'
import { FILE_KIND_LABELS, kindLabel, splitActor, STATUS_LABELS } from '@/composables/useFormat'
import { formatBytes } from '@/render/attachments'
import { exportFileName, exportRequestOf, exportTitle, withinDepth, type ShareScope } from '@/render/share'
import { estimateExportBytes, planEmbedding } from '@/render/shareHtml'
import { buildExportHtml, buildExportSlidesHtml, printHtml, saveBlob, type ExportMediaMode } from '@/share/exportHtml'
import { buildExportMarkdown } from '@/share/exportMarkdown'
import { useAuthStore } from '@/stores/auth'

/**
 * 書き出す（docs/design/sharing.md §2・§4）。
 *
 * 出す前に必ず下見（POST /api/export の preview）を見せる: 何件・どのノード・添付の合計・警告（範囲の外のリンク、
 * 秘密らしい文字列）。共有は手元の外へ出す操作で、取り消せないため。警告は止めない（読んだうえで出してよい）。
 *
 * 形式:
 *   Markdown — 1 件なら .md、複数なら .synapstor.zip（添付も入る）。相手の Synapstor で取り込める。serve が作る。
 *   Markdown（1 ファイル）— 選んだノードを見出しでつないだ 1 つの .md（読む用）。HTML と同じく画面で組む
 *              （share/exportMarkdown.ts）。添付は入らず、取り込むと 1 つのノードになる。
 *   HTML     — 読むだけの 1 ファイル。ブラウザで画面と同じ描画を通して組む（share/exportHtml.ts）。
 *   PDF      — HTML と同じ文書を印刷で「PDF に保存」してもらう（サーバーでは作らない §1）。
 */

const props = defineProps<{ scope: ShareScope; label: string }>()
const emit = defineEmits<{ close: [] }>()

type Format = 'markdown' | 'combined' | 'html' | 'slides' | 'pdf'

const auth = useAuthStore()
const dialog = ref<HTMLElement | null>(null)

const format = ref<Format>('markdown')
const includeDrafts = ref(false)
// 既定はログイン中の人の名前（actor の名前の部分だけ。`human:` やホスト名は出さない §1）
const exportedBy = ref(auth.me ? splitActor(auth.me.actor).name : '')
/** 段（「このノード以下」）を選んでいれば深さを変えられる。2 つ以上でも各段に同じ深さを当てる。空 = 全部の子孫。 */
const hasPrefixes = computed(() => props.scope.prefixes.length > 0)
const depthText = ref(props.scope.depth !== undefined ? String(props.scope.depth) : '')
const depth = computed<number | undefined>(() => {
  const n = Number.parseInt(depthText.value, 10)
  return Number.isFinite(n) && n >= 0 ? n : undefined
})

const preview = ref<ExportPreview | null>(null)
const previewIds = ref<string[]>([])
const loading = ref(false)
const error = ref<string | null>(null)
const busy = ref(false)
const progress = ref<string | null>(null)
const done = ref<string | null>(null)
/** PDF の印刷に使った HTML（「もう一度印刷」で組み直さないように持っておく）。 */
const printed = ref<string | null>(null)

/**
 * 入れる添付（decisions §38）。既定は全部入れる（これまでのバンドルと同じ）。外したものだけを覚えるので、
 * 範囲を変えて下見し直しても、外していない新しい添付は入る側に入る。
 */
const excludedFiles = ref(new Set<string>())
const fileItems = computed(() => preview.value?.files.items ?? [])
const selectedFiles = computed(() => fileItems.value.filter((file) => !excludedFiles.value.has(file.id)))
const selectedBytes = computed(() => selectedFiles.value.reduce((sum, file) => sum + file.size, 0))
/** 読む用の 1 ファイル（HTML・スライド・PDF）。中に入れられるのは画像と、選んだときの動画・音声（decisions §39）。 */
const embedsImagesOnly = computed(() => format.value === 'html' || format.value === 'slides' || format.value === 'pdf')
/**
 * 動画・音声も中に入れるか（HTML とスライドだけ）。既定は入れない: 動画・音声は位置情報を剥がせず（§22）、
 * 重い（1 本でできあがりが数十 MB になる）ので、送り手が選んだときだけにする。PDF は再生できないので常に名前だけ。
 */
const embedMedia = ref(false)
const canEmbedMedia = computed(() => format.value === 'html' || format.value === 'slides')
const mediaMode = computed<ExportMediaMode>(() => (format.value === 'pdf' ? 'print' : canEmbedMedia.value && embedMedia.value ? 'embed' : 'names'))
const selectedMedia = computed(() => selectedFiles.value.filter((file) => file.kind === 'video' || file.kind === 'audio'))
const selectedNonImages = computed(
  () => selectedFiles.value.filter((file) => file.kind !== 'image' && !(mediaMode.value === 'embed' && (file.kind === 'video' || file.kind === 'audio'))).length,
)
/** できあがりの大きさの見込みと、上限で入らない添付（組み立てと同じ上限。render/shareHtml.ts の planEmbedding）。 */
const plan = computed(() => planEmbedding(selectedFiles.value, mediaMode.value))
const leftOut = computed(() => new Set(plan.value.left))
const estimatedBytes = computed(() => estimateExportBytes(plan.value.bytes, preview.value?.nodes.length ?? 0))
/** メールに添えられる大きさの目安（多くのメールの上限）。超えたら一言だけ添える。 */
const MAIL_LIMIT_BYTES = 25 * 1024 * 1024
function toggleFile(id: string, on: boolean): void {
  const next = new Set(excludedFiles.value)
  if (on) next.delete(id)
  else next.add(id)
  excludedFiles.value = next
}
function selectAllFiles(on: boolean): void {
  excludedFiles.value = on ? new Set() : new Set(fileItems.value.map((file) => file.id))
}
/** 1 件でも添付を入れるなら、.md 1 つでは運べないのでバンドルにする（相手の Synapstor でそのまま取り込める）。 */
const singleAsBundle = computed(() => selectedFiles.value.length > 0)
const markdownName = computed(() =>
  preview.value && preview.value.nodes.length === 1 && !singleAsBundle.value ? '.md（1 件）' : '.synapstor.zip（バンドル）',
)
const draftCount = computed(() => preview.value?.nodes.filter((node) => node.status === 'draft').length ?? 0)

function describe(e: unknown): string {
  if (isApiError(e)) return e.shape.hint ? `${e.message} — ${e.shape.hint}` : e.message
  return e instanceof Error ? e.message : String(e)
}

/**
 * 段を 2 つ以上選んだときの残りの段を id に開く（REST の prefix は 1 つだけ）。
 * 一覧は 100 件ずつなので next_cursor で辿る。数千件を超えたらサーバーの上限（413）に任せる。
 * 深さは 1 つ目の段（serve が見る）と同じ数えかたで、各段からの段数で絞る。
 */
async function expandPrefixes(prefixes: string[], within: number | undefined): Promise<string[]> {
  const ids: string[] = []
  const status = includeDrafts.value ? (['draft', 'active', 'deprecated'] as const) : (['active', 'deprecated'] as const)
  for (const prefix of prefixes) {
    let cursor: string | undefined
    do {
      const page = await api().listNodes({ path_prefix: prefix, status: [...status], limit: 100, ...(cursor ? { cursor } : {}) })
      ids.push(...page.items.filter((item) => withinDepth(item.path, prefix, within)).map((item) => item.id))
      cursor = page.next_cursor ?? undefined
    } while (cursor && ids.length <= 2000)
  }
  return ids
}

async function requestFor(fmt: 'md' | 'bundle') {
  const scope: ShareScope = { ...props.scope }
  if (depth.value !== undefined) scope.depth = depth.value
  else delete scope.depth
  const { request, expand } = exportRequestOf(scope, { format: fmt, includeDrafts: includeDrafts.value, exportedBy: exportedBy.value })
  if (expand.length > 0) {
    const more = await expandPrefixes(expand, scope.depth)
    request.ids = [...new Set([...(request.ids ?? []), ...more])]
  }
  return request
}

let seq = 0
async function loadPreview(): Promise<void> {
  const mine = ++seq
  loading.value = true
  error.value = null
  done.value = null
  try {
    const result = await api().exportPreview(await requestFor('bundle'))
    if (mine !== seq) return
    preview.value = result
    previewIds.value = result.nodes.map((node) => node.id)
  } catch (e) {
    if (mine !== seq) return
    preview.value = null
    error.value = describe(e)
  } finally {
    if (mine === seq) loading.value = false
  }
}

let timer: ReturnType<typeof setTimeout> | null = null
watch([includeDrafts, depth], () => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void loadPreview(), 250)
})

async function run(): Promise<void> {
  const current = preview.value
  if (!current || busy.value || current.nodes.length === 0) return
  busy.value = true
  error.value = null
  done.value = null
  try {
    if (format.value === 'markdown') {
      const single = current.nodes.length === 1 && !singleAsBundle.value
      progress.value = 'サーバーで組み立てています…'
      // 下見で決まった id で出す（下見のあとに木が変わっても、見せたものと出すものを揃える）。添付も選んだものだけ
      const request = { ...(await requestFor(single ? 'md' : 'bundle')), ids: previewIds.value, file_ids: selectedFiles.value.map((file) => file.id) }
      delete request.prefix
      delete request.depth
      const { blob, filename } = await api().exportDownload(request)
      saveBlob(blob, filename)
      done.value = `${filename} を保存しました`
    } else if (format.value === 'combined') {
      const result = await buildExportMarkdown({
        nodes: current.nodes,
        exportedBy: exportedBy.value,
        onProgress: ({ done: n, total }) => (progress.value = `本文を読んでいます… ${n} / ${total}`),
      })
      const filename = exportFileName(result.title, 'md')
      saveBlob(new Blob([result.text], { type: 'text/markdown;charset=utf-8' }), filename)
      done.value = `${filename} を保存しました`
    } else if (format.value === 'slides') {
      const result = await buildExportSlidesHtml({
        nodes: current.nodes,
        exportedBy: exportedBy.value,
        files: new Set(selectedFiles.value.map((file) => file.id)),
        media: mediaMode.value,
        onProgress: ({ done: n, total }) => (progress.value = `本文を読んでいます… ${n} / ${total}`),
      })
      const filename = exportFileName(result.title, 'slides.html')
      saveBlob(new Blob([result.html], { type: 'text/html' }), filename)
      done.value = `${filename} を保存しました`
    } else {
      const result = await buildExportHtml({
        nodes: current.nodes,
        exportedBy: exportedBy.value,
        files: new Set(selectedFiles.value.map((file) => file.id)),
        media: mediaMode.value,
        onProgress: ({ done: n, total }) => (progress.value = `本文を読んでいます… ${n} / ${total}`),
      })
      progress.value = null
      if (format.value === 'html') {
        const filename = exportFileName(result.title, 'html')
        saveBlob(new Blob([result.html], { type: 'text/html' }), filename)
        done.value = `${filename} を保存しました`
      } else {
        printed.value = result.html
        progress.value = '印刷の画面を開いています…'
        await printHtml(result.html)
        done.value = '印刷の画面で「PDF に保存」を選んでください'
      }
    }
  } catch (e) {
    error.value = describe(e)
  } finally {
    busy.value = false
    progress.value = null
  }
}

async function printAgain(): Promise<void> {
  if (printed.value) await printHtml(printed.value)
}

function close(): void {
  if (!busy.value) emit('close')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') close()
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  await nextTick()
  dialog.value?.focus()
  await loadPreview()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  if (timer) clearTimeout(timer)
})

const FORMATS: { value: Format; label: string }[] = [
  { value: 'markdown', label: 'Markdown' },
  { value: 'combined', label: 'Markdown（1 ファイル・読む用）' },
  { value: 'html', label: 'HTML' },
  { value: 'slides', label: 'スライド（HTML）' },
  { value: 'pdf', label: 'PDF' },
]
const runLabel = computed(() => {
  if (busy.value) return '書き出しています…'
  if (format.value === 'pdf') return '印刷して PDF に保存'
  return '書き出す'
})
const titlePreview = computed(() => (preview.value ? exportTitle(preview.value.nodes) : ''))
</script>

<template>
  <div class="dialog-backdrop" @click.self="close">
    <div ref="dialog" class="dialog export" role="dialog" aria-modal="true" aria-labelledby="export-title" tabindex="-1">
      <h2 id="export-title" class="dialog-title">書き出す <span class="scope">{{ label }}</span></h2>

      <fieldset class="group">
        <legend class="legend">形式</legend>
        <div class="seg" role="radiogroup" aria-label="形式">
          <button
            v-for="option in FORMATS"
            :key="option.value"
            type="button"
            role="radio"
            class="seg-opt"
            :class="{ on: format === option.value }"
            :aria-checked="format === option.value"
            @click="format = option.value"
          >
            {{ option.label }}
          </button>
        </div>
        <p class="hint">
          <template v-if="format === 'markdown'">{{ markdownName }}。相手の Synapstor で取り込めます<template v-if="selectedFiles.length > 0">（選んだ添付も入ります）</template>。</template>
          <template v-else-if="format === 'combined'">選んだノードを見出しでつないだ 1 つの .md（読む用）です。添付（画像・ファイル）は入りません。相手の Synapstor で取り込むと 1 つのノードになります（ノードごとに取り込んでほしいときは「Markdown」）。</template>
          <template v-else-if="format === 'html'">読むための 1 ファイル（図・構成図・数式・画像を中に入れます。選べば動画・音声も）。取り込みはできません。PDF にしたいときは「PDF」を選びます。</template>
          <template v-else-if="format === 'slides'">スライド形式の 1 ファイル（図・構成図・数式・画像を中に入れます。選べば動画・音声も）。矢印キーやボタンでめくれ、印刷で PDF にもできます。取り込みはできません。</template>
          <template v-else>HTML と同じ文書（図・構成図・数式・画像入り。動画・音声は名前だけ）をブラウザの印刷の画面で開きます。送り先（プリンター）で「PDF に保存」を選んでください。取り込みはできません。</template>
        </p>
      </fieldset>

      <div class="options">
        <label class="check">
          <input v-model="includeDrafts" type="checkbox" />
          下書きを含める
        </label>
        <div v-if="hasPrefixes" class="field depth">
          <label for="export-depth">深さ</label>
          <input id="export-depth" v-model="depthText" class="input tnum" type="number" min="0" max="16" inputmode="numeric" placeholder="全部" />
          <span class="hint">空なら下を全部。0 はこのノードだけ、1 は直下の子まで<template v-if="scope.prefixes.length > 1">（選んだ段それぞれに当てます）</template></span>
        </div>
        <div class="field">
          <label for="export-by">送り手の表示名</label>
          <input id="export-by" v-model="exportedBy" class="input" type="text" maxlength="80" autocomplete="nickname" placeholder="例: たろう" />
          <span class="hint">受け手に見える名前です。ログインの名前やホスト名は入れません</span>
        </div>
      </div>

      <section class="preview" aria-live="polite" aria-labelledby="export-preview-title">
        <h3 id="export-preview-title" class="kicker">出すもの</h3>
        <p v-if="loading" class="note">数えています…</p>
        <template v-else-if="preview">
          <p class="summary tnum">
            <strong>{{ preview.nodes.length }} 件</strong>
            <span v-if="draftCount > 0">（下書き {{ draftCount }}）</span>
            <span>· 添付 {{ selectedFiles.length }} 件（{{ formatBytes(selectedBytes) }}）<template v-if="fileItems.length > selectedFiles.length"> / 候補 {{ fileItems.length }} 件</template></span>
            <span v-if="preview.outside_links > 0">· 範囲の外へのリンク {{ preview.outside_links }}</span>
          </p>
          <p v-if="format !== 'markdown' && titlePreview" class="note">表題: {{ titlePreview }}</p>
          <p v-if="format === 'combined' && preview.files.count > 0" class="note">添付 {{ preview.files.count }} 件はこの .md に入りません（本文のリンクは相手の手元では開けません）。</p>
          <fieldset v-if="fileItems.length > 0 && format !== 'combined'" class="files">
            <legend class="legend">入れる添付</legend>
            <div class="files-bulk">
              <button type="button" class="btn btn-ghost" @click="selectAllFiles(true)">すべて入れる</button>
              <button type="button" class="btn btn-ghost" @click="selectAllFiles(false)">すべて外す</button>
            </div>
            <ul class="file-list">
              <li v-for="file in fileItems" :key="file.id">
                <label class="check">
                  <input type="checkbox" :checked="!excludedFiles.has(file.id)" @change="toggleFile(file.id, ($event.target as HTMLInputElement).checked)" />
                  <span class="mono file-name">{{ file.name }}</span>
                  <span class="file-meta tnum">{{ FILE_KIND_LABELS[file.kind] }} · {{ formatBytes(file.size) }}<template v-if="file.metadata_kept"> · 位置情報が残るかもしれません</template><template v-if="embedsImagesOnly && leftOut.has(file.id)"> · 大きすぎるので名前だけ</template></span>
                </label>
              </li>
            </ul>
            <p class="hint">
              外した添付は入れません（受け手の手元ではリンクが切れます）。
              <template v-if="embedsImagesOnly && selectedNonImages > 0">
                <template v-if="canEmbedMedia">中に入れるのは画像<template v-if="embedMedia">と動画・音声</template>です。</template>
                <template v-else>PDF では動画・音声を再生できないので、中に入れるのは画像だけです。</template>
                ほかの {{ selectedNonImages }} 件は名前と大きさだけを書きます。
              </template>
              <template v-else-if="format === 'markdown' && preview.nodes.length === 1 && selectedFiles.length > 0">添付を入れるので、1 件でも .synapstor.zip で出します。</template>
            </p>
            <label v-if="canEmbedMedia && selectedMedia.length > 0" class="check">
              <input v-model="embedMedia" type="checkbox" />
              <span>動画・音声も中に入れる（{{ selectedMedia.length }} 件。1 本 25MB まで。位置情報などが残っていることがあります）</span>
            </label>
            <p v-if="embedsImagesOnly" class="note tnum">
              できあがり 約 {{ formatBytes(estimatedBytes) }}<template v-if="estimatedBytes > MAIL_LIMIT_BYTES">（メールに添えるには大きすぎることがあります）</template>
            </p>
          </fieldset>
          <ul v-if="preview.warnings.length > 0" class="warnings">
            <li v-for="(warning, i) in preview.warnings" :key="i">
              {{ warning.message }}<span v-if="warning.path" class="mono"> {{ warning.path }}</span>
            </li>
          </ul>
          <ol class="nodes">
            <li v-for="node in preview.nodes" :key="node.id">
              <span class="node-title">{{ node.title ?? node.path }}</span>
              <span class="node-meta">
                <span class="mono">{{ node.path }}</span>
                <span>{{ kindLabel(node.kind) }}</span>
                <span v-if="node.status !== 'active'" class="status">{{ STATUS_LABELS[node.status] }}</span>
              </span>
            </li>
          </ol>
        </template>
      </section>

      <p v-if="progress" class="note" role="status">{{ progress }}</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="done" class="done" role="status">
        {{ done }}
        <button v-if="format === 'pdf' && printed" type="button" class="btn btn-ghost" @click="printAgain">もう一度印刷</button>
      </p>

      <div class="dialog-actions">
        <button type="button" class="btn btn-ghost" :disabled="busy" @click="close">閉じる</button>
        <button type="button" class="btn btn-primary" :disabled="busy || loading || !preview || preview.nodes.length === 0" @click="run">{{ runLabel }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.export {
  width: min(var(--size-dialog-lg), 100%);
  max-height: calc(100dvh - 2 * var(--space-4));
  overflow-y: auto;
  font-family: var(--font-ui);
  color: var(--color-ink);
}
.export:focus {
  outline: none;
}
.scope {
  margin-left: var(--space-1);
  font-weight: var(--weight-ui-label);
  font-size: var(--text-sm);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.group {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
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
}
.hint,
.note {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  line-height: var(--leading-ui);
}
.options {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.options .field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.options .field > label {
  margin: 0;
}
.depth .input {
  width: var(--size-field);
}
.check {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  cursor: pointer;
}
.check input {
  accent-color: var(--color-accent-d);
}

.files {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.files-bulk {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}
.file-list {
  margin: 0;
  padding: var(--space-1) var(--space-2);
  list-style: none;
  max-height: var(--size-terminal);
  overflow-y: auto;
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk);
}
.file-list .check {
  flex-wrap: wrap;
  padding: var(--space-1) 0;
}
.warn-text {
  color: var(--color-rubric);
  font-weight: var(--weight-ui-strong);
}
.file-name {
  overflow-wrap: anywhere;
}
.file-meta {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.preview {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: var(--border-hairline) solid var(--color-rule-2);
}
.preview .kicker {
  margin: 0;
}
.summary {
  margin: 0;
  font-size: var(--text-sm);
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--space-1);
}
/* 警告は止めないが読んでほしいので、朱の線で目に留める（面は塗らない） */
.warnings {
  margin: 0;
  padding: var(--space-2) var(--space-3) var(--space-2) var(--space-6);
  border-left: var(--border-marker) solid var(--color-rubric);
  font-size: var(--text-xs);
  color: var(--color-ink);
  overflow-wrap: anywhere;
}
.nodes {
  margin: 0;
  padding: 0 0 0 var(--space-6);
  max-height: var(--size-terminal);
  overflow-y: auto;
  font-size: var(--text-sm);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk);
}
.nodes li {
  padding: var(--space-1) var(--space-2) var(--space-1) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
}
.nodes li:last-child {
  border-bottom: 0;
}
.node-title {
  display: block;
  overflow-wrap: anywhere;
}
.node-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--space-2);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.mono {
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
.status {
  border: var(--border-hairline) dashed var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.done {
  margin: 0;
  font-size: var(--text-sm);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
@media (max-width: 720px) {
  .export {
    padding: var(--space-4);
  }
  /* iOS の Safari は 16px 未満の入力欄に触れると画面を拡大する */
  .input {
    font-size: var(--doc-base);
  }
  .dialog-actions {
    flex-wrap: wrap;
  }
}
</style>
