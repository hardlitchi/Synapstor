<script setup lang="ts">
import type { UploadSettingsResponse } from '@synapstor/shared'
import { computed, onMounted, ref } from 'vue'

import { api } from '@/api'
import { ApiError } from '@/api/client'
import { formatDateTime } from '@/composables/useFormat'

/**
 * 設定の「アップロードの上限」節（decisions §62）。
 * 1 ファイルの上限（どの入口にも掛かる）と、MCP の attach_file だけの上限。空欄は「決めない」= サーバーの既定に従う。
 * 変えるのはオーナーだけ。ほかの人には、いま効いている値だけを見せる。
 */
defineProps<{ isOwner: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const current = ref<UploadSettingsResponse | null>(null)
/** 添付が無効のサーバー（403）では節ごと出さない。 */
const disabled = ref(false)
const fileMb = ref('')
const toolMb = ref('')
const busy = ref(false)
const error = ref<string | null>(null)
const result = ref<string | null>(null)

const mb = (bytes: number): string => String(Math.floor((bytes / 1024 / 1024) * 10) / 10)

function show(next: UploadSettingsResponse): void {
  current.value = next
  fileMb.value = next.file_max_mb === null ? '' : String(next.file_max_mb)
  toolMb.value = next.tool_max_mb === null ? '' : String(next.tool_max_mb)
}

/** 空欄は null（既定に従う）、整数でない・範囲の外は undefined。type="number" の v-model は数で来ることがある。 */
function parse(value: string | number, max: number): number | null | undefined {
  const text = String(value).trim()
  if (text === '') return null
  if (!/^\d+$/.test(text)) return undefined
  const n = Number(text)
  return n >= 1 && n <= max ? n : undefined
}

const file = computed(() => (current.value ? parse(fileMb.value, current.value.ceilings.file_max_mb) : null))
const tool = computed(() => (current.value ? parse(toolMb.value, current.value.ceilings.tool_max_mb) : null))
const problem = computed<string | null>(() => {
  const c = current.value
  if (!c) return null
  if (file.value === undefined) return `1 ファイルの上限は 1〜${c.ceilings.file_max_mb} の整数にしてください`
  if (tool.value === undefined) return `MCP の上限は 1〜${c.ceilings.tool_max_mb} の整数にしてください`
  const fileBytes = file.value === null ? c.defaults.file_max_bytes : file.value * 1024 * 1024
  if (tool.value !== null && tool.value * 1024 * 1024 > fileBytes) return 'MCP の上限は、1 ファイルの上限以下にしてください'
  return null
})
const dirty = computed(() => current.value !== null && (file.value !== current.value.file_max_mb || tool.value !== current.value.tool_max_mb))

onMounted(async () => {
  try {
    show(await api().uploadSettings())
  } catch (e) {
    if (e instanceof ApiError && e.status === 403) disabled.value = true
    else error.value = e instanceof Error ? e.message : String(e)
  }
})

async function save(): Promise<void> {
  if (busy.value || problem.value || file.value === undefined || tool.value === undefined) return
  busy.value = true
  error.value = null
  result.value = null
  try {
    show(await api().updateUploadSettings({ file_max_mb: file.value, tool_max_mb: tool.value }))
    result.value = '保存しました。次のアップロードから効きます。'
    emit('changed')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section v-if="!disabled" class="block" aria-labelledby="h-uploads">
    <h2 id="h-uploads" class="kicker">アップロードの上限</h2>
    <p class="note">
      添付ファイル 1 つの大きさの上限です。
      <template v-if="!isOwner">変えられるのはオーナーだけです。</template>
    </p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <template v-if="current">
      <form v-if="isOwner" class="limits" @submit.prevent="save">
        <div class="limit">
          <label class="limit-label" for="upload-file-mb">1 ファイル（Web・CLI・MCP のすべて）</label>
          <div class="limit-row">
            <input
              id="upload-file-mb"
              v-model="fileMb"
              class="input tnum"
              type="number"
              inputmode="numeric"
              min="1"
              :max="current.ceilings.file_max_mb"
              step="1"
              :placeholder="mb(current.defaults.file_max_bytes)"
              aria-describedby="upload-file-hint"
            />
            <span>MB</span>
          </div>
          <p id="upload-file-hint" class="hint">空欄なら既定の {{ mb(current.defaults.file_max_bytes) }}MB。{{ current.ceilings.file_max_mb }}MB まで。</p>
        </div>
        <div class="limit">
          <label class="limit-label" for="upload-tool-mb">エージェントの MCP から（attach_file）</label>
          <div class="limit-row">
            <input
              id="upload-tool-mb"
              v-model="toolMb"
              class="input tnum"
              type="number"
              inputmode="numeric"
              min="1"
              :max="current.ceilings.tool_max_mb"
              step="1"
              :placeholder="mb(current.defaults.tool_max_bytes)"
              aria-describedby="upload-tool-hint"
            />
            <span>MB</span>
          </div>
          <p id="upload-tool-hint" class="hint">空欄なら既定の {{ mb(current.defaults.tool_max_bytes) }}MB。{{ current.ceilings.tool_max_mb }}MB まで。</p>
        </div>
        <p class="hint">リバースプロキシを通しているときは、プロキシの本文の上限（nginx の client_max_body_size、MeshConsole の「最大ボディサイズ」）も上げてください。MCP は中身を文字にして送るので、上限の 1.4 倍ほどに 1MB を足した大きさが要ります。</p>
        <p v-if="problem" class="error" role="alert">{{ problem }}</p>
        <p v-else-if="result && !dirty" class="note" role="status">{{ result }}</p>
        <div>
          <button type="submit" class="btn btn-primary" :disabled="busy || !dirty || problem !== null">{{ busy ? '保存しています…' : '保存する' }}</button>
        </div>
      </form>
      <dl v-else class="values">
        <dt>1 ファイル</dt>
        <dd class="tnum">{{ mb(current.effective.file_max_bytes) }}MB</dd>
        <dt>MCP から</dt>
        <dd class="tnum">{{ mb(current.effective.tool_max_bytes) }}MB</dd>
      </dl>
      <p v-if="current.updated_at" class="hint tnum">最後の変更: {{ formatDateTime(current.updated_at) }}（{{ current.updated_by }}）</p>
    </template>
  </section>
</template>

<style scoped>
.block,
.limits {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.hint {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.limit {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.limit-label {
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-label);
}
.limit-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.limit-row .input {
  width: 8em;
}
.values {
  margin: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 2px var(--space-3);
  font-size: var(--text-sm);
}
.values dt {
  color: var(--color-muted);
}
.values dd {
  margin: 0;
}
@media (max-width: 720px) {
  /* iOS の Safari は 16px 未満の入力欄に触れると画面を拡大するので、スマホでは文書の本文の大きさにする */
  .input {
    font-size: var(--doc-base);
  }
}
</style>
