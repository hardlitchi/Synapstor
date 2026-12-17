<script setup lang="ts">
import { DEFAULT_DESIGN_NAME, DESIGN_JSON_MAX_BYTES, DESIGN_NAME_PATTERN, parseDesignFile, type DesignFile } from '@synapstor/shared'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

import { contrastReport, suggestDesignName, unknownDesignFileKeys } from '@/render/designForm'
import { useDesignStore } from '@/stores/design'
import DesignSample from './DesignSample.vue'

/**
 * デザインを取り込む（decisions §42）。ファイル選択と貼り付けの両方を受け（iPhone のファイルアプリは JSON を選びにくい）、
 * 必ずプレビューを経てから保存する。プレビューでは知らない項目・形の誤り・読みやすさを一覧にし、
 * 誤りがあれば取り込ませない（strict なので、綴り違いを黙って捨てて「効いたつもり」にさせない）。
 *
 * 名前が重なれば別名を提案する（上書きはしない。上書きしたいときは編集画面で値を直す）。
 * 全体の既定（default）は取り込みで直接変えない。別名で取り込んでから一覧の「既定にする」で写す。
 */

const props = defineProps<{
  /** いま使われている名前（下書き・引退も含む `/ops/design/` 直下の全部）。 */
  taken: ReadonlySet<string>
}>()
const emit = defineEmits<{ close: []; imported: [name: string] }>()

const store = useDesignStore()
const dialog = ref<HTMLElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

const text = ref('')
const fileName = ref<string | null>(null)
const readError = ref<string | null>(null)

type Preview = { ok: true; file: DesignFile; unknown: string[] } | { ok: false; errors: string[]; unknown: string[] }
const preview = ref<Preview | null>(null)
const targetName = ref('')
const saving = ref(false)
const saveError = ref<string | null>(null)

async function onFile(event: Event): Promise<void> {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  readError.value = null
  if (file.size > DESIGN_JSON_MAX_BYTES) {
    readError.value = `ファイルが大きすぎます（${DESIGN_JSON_MAX_BYTES} バイトまで）`
    return
  }
  fileName.value = file.name
  text.value = await file.text()
  showPreview()
}

/** 読んで、検査して、見せる。保存はしない。 */
function showPreview(): void {
  saveError.value = null
  const source = text.value.trim()
  if (source === '') {
    preview.value = null
    return
  }
  let value: unknown = source
  try {
    value = JSON.parse(source)
  } catch {
    // parseDesignFile が「JSON ではない」と返す（大きさの検査も先にする）
  }
  const unknown = unknownDesignFileKeys(value)
  const result = parseDesignFile(typeof value === 'string' ? source : value)
  if (!result.ok) {
    // 知らない項目は別の一覧で名指しするので、zod の同じ趣旨の行は重ねない
    preview.value = { ok: false, errors: result.errors.filter((message) => !/Unrecognized key/i.test(message)), unknown }
    return
  }
  preview.value = { ok: true, file: result.file, unknown }
  const wanted = result.file.name === DEFAULT_DESIGN_NAME ? 'default-copy' : result.file.name
  targetName.value = suggestDesignName(wanted, new Set([...props.taken, DEFAULT_DESIGN_NAME]))
}

const contrast = computed(() => (preview.value?.ok ? contrastReport(preview.value.file.design) : { errors: [], warnings: [] }))
const renamed = computed(() => preview.value?.ok === true && targetName.value !== preview.value.file.name)
const nameProblem = computed(() => {
  if (!DESIGN_NAME_PATTERN.test(targetName.value)) return '英小文字・数字・ハイフン（先頭は英小文字か数字、40 字まで）にしてください'
  if (targetName.value === DEFAULT_DESIGN_NAME) return '全体の既定は取り込みでは変えられません。別の名前で取り込み、一覧の「既定にする」で写してください'
  if (props.taken.has(targetName.value)) return 'その名前は使われています'
  return null
})
const canImport = computed(() => preview.value?.ok === true && contrast.value.errors.length === 0 && nameProblem.value === null && !saving.value)

async function importDesign(status: 'draft' | 'active'): Promise<void> {
  const current = preview.value
  if (!current?.ok || !canImport.value) return
  saving.value = true
  saveError.value = null
  try {
    // 開いている間にほかの人が同じ名前で作っていたら上書きしない
    if (await store.findNode(targetName.value)) {
      saveError.value = `「${targetName.value}」はたった今ほかで作られました。名前を変えてください`
      return
    }
    await store.save(targetName.value, current.file.design, { title: current.file.title ?? targetName.value, status })
    emit('imported', targetName.value)
  } catch (e) {
    saveError.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

function close(): void {
  emit('close')
}
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') close()
}
onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  await nextTick()
  dialog.value?.focus()
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="dialog-backdrop" @click.self="close">
    <div ref="dialog" class="dialog design-import" role="dialog" aria-modal="true" aria-labelledby="design-import-title" tabindex="-1">
      <h2 id="design-import-title" class="dialog-title">デザインを取り込む</h2>
      <p class="note">ほかの Synapstor で書き出したデザインのファイル（<code>.synapstor-design.json</code>）を選ぶか、中身を貼り付けてください。取り込む前に見本で確かめます。</p>

      <div class="source">
        <input ref="fileInput" class="sr-only" type="file" accept=".json,application/json" @change="onFile" />
        <button type="button" class="btn btn-secondary" @click="fileInput?.click()">ファイルを選ぶ</button>
        <span v-if="fileName" class="file-name mono">{{ fileName }}</span>
      </div>
      <label class="paste">
        <span class="label">貼り付け</span>
        <textarea v-model="text" class="input paste-input mono" rows="5" spellcheck="false" autocapitalize="off" placeholder='{"format":"synapstor-design","version":1,"name":"report","design":{…}}' />
      </label>
      <p v-if="readError" class="error" role="alert">{{ readError }}</p>
      <div>
        <button type="button" class="btn btn-secondary" :disabled="text.trim() === ''" @click="showPreview">プレビューする</button>
      </div>

      <section v-if="preview" class="preview" aria-label="プレビュー">
        <div v-if="preview.unknown.length" class="problems">
          <p>知らない項目が {{ preview.unknown.length }} 個あります（取り込めません）:</p>
          <ul>
            <li v-for="key in preview.unknown" :key="key" class="mono">{{ key }}</li>
          </ul>
        </div>
        <div v-if="!preview.ok && preview.errors.length" class="problems">
          <p>形の誤りがあります（取り込めません）:</p>
          <ul>
            <li v-for="message in preview.errors" :key="message" class="mono">{{ message }}</li>
          </ul>
        </div>
        <template v-if="preview.ok">
          <dl class="facts">
            <dt>ファイルの名前</dt>
            <dd class="mono">{{ preview.file.name }}</dd>
            <dt>表題</dt>
            <dd>{{ preview.file.title ?? '（なし）' }}</dd>
          </dl>
          <DesignSample :design="preview.file.design" />
          <div v-if="contrast.errors.length || contrast.warnings.length" class="problems" :class="{ soft: contrast.errors.length === 0 }">
            <p v-for="line in contrast.errors" :key="`e-${line.label}`">{{ line.label }}が {{ line.ratio }}:1 です。3:1 以上でないと取り込めません。</p>
            <p v-for="line in contrast.warnings" :key="`w-${line.label}`">{{ line.label }}が {{ line.ratio }}:1 です。4.5:1 未満は読みにくくなります。</p>
          </div>
          <label class="name-field">
            <span class="label">取り込む名前</span>
            <input v-model="targetName" class="input mono" type="text" maxlength="40" autocapitalize="off" autocomplete="off" spellcheck="false" />
          </label>
          <p v-if="renamed && !nameProblem" class="note small">「{{ preview.file.name }}」は使われているので、別の名前で取り込みます。</p>
          <p v-if="nameProblem" class="error">{{ nameProblem }}</p>
        </template>
      </section>

      <p v-if="saveError" class="error" role="alert">{{ saveError }}</p>
      <div class="dialog-actions">
        <button type="button" class="btn btn-ghost" @click="close">やめる</button>
        <button type="button" class="btn btn-secondary" :disabled="!canImport" @click="importDesign('draft')">下書きで取り込む</button>
        <button type="button" class="btn btn-primary" :disabled="!canImport" @click="importDesign('active')">{{ saving ? '取り込んでいます…' : '取り込んで使う' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.design-import {
  width: min(640px, 100%);
  max-height: calc(100vh - 2 * var(--space-4));
  overflow-y: auto;
}
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.small {
  font-size: var(--text-xs);
}
.mono {
  font-family: var(--font-mono);
}
.source {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.file-name {
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  overflow-wrap: anywhere;
}
.paste,
.name-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.label {
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
}
.paste-input {
  font-size: var(--text-xs);
  resize: vertical;
}
.preview {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-top: var(--space-3);
  border-top: var(--border-hairline) solid var(--color-rule);
}
.problems {
  padding: var(--space-2) var(--space-3);
  border: 2px solid var(--color-rubric);
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  color: var(--color-ink);
}
.problems.soft {
  border-width: var(--border-hairline);
}
.problems p {
  margin: 0;
}
.problems ul {
  margin: var(--space-1) 0 0;
  padding-left: var(--space-4);
  color: var(--color-rubric);
}
.facts {
  margin: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 2px var(--space-3);
  font-size: var(--text-xs);
}
.facts dt {
  color: var(--color-muted);
}
.facts dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.error {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-rubric);
}
.dialog-actions {
  flex-wrap: wrap;
}
.dialog-actions .btn {
  min-height: var(--size-tap);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
@media (max-width: 720px) {
  .design-import {
    padding: var(--space-4);
  }
  /* iOS が拡大しないように 16px 以上 */
  .input {
    font-size: var(--doc-base);
  }
}
</style>
