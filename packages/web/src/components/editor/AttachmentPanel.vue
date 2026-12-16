<script setup lang="ts">
// 編集中の本文が指す添付の一覧と、置き換え・本文から外す（decisions §38）。書き換えるのは手元の本文だけで、
// 保存はふだんの「保存する」（mutations の replace_body）に任せる。楽観ロック・ガバナンス・版をそのまま使うため。
import { removeFileReferences, replaceFileReferences } from '@synapstor/markdown-core'
import { extractFileIds, fileLabel, fileUrl, type FileRecord } from '@synapstor/shared'
import { computed, ref, watch } from 'vue'

import { api, isApiError } from '@/api'
import { FILE_KIND_LABELS } from '@/composables/useFormat'
import { loadFileMeta, primeFileMeta } from '@/composables/useFileMeta'
import { formatBytes } from '@/render/attachments'

const body = defineModel<string>({ required: true })
/**
 * 本文を書き換えた。差し替え・外すだけでは要約（tldr）の意味は変わらないので、親は「要約はこのままでよい」を立てる
 * （立てないと保存が TLDR_STALE で止まり、画像 1 枚の差し替えのたびに要約を書き直させることになる）。外すのは人の自由。
 */
const emit = defineEmits<{ changed: [] }>()

/** id → メタ（引けなければ null、まだなら undefined）。 */
const metas = ref(new Map<string, FileRecord | null>())
const ids = computed(() => extractFileIds(body.value))
watch(
  ids,
  async (list) => {
    const missing = list.filter((id) => !metas.value.has(id))
    if (missing.length === 0) return
    const found = await loadFileMeta(missing)
    const next = new Map(metas.value)
    for (const [id, record] of found) next.set(id, record)
    metas.value = next
  },
  { immediate: true },
)

const rows = computed(() => ids.value.map((id) => ({ id, file: metas.value.get(id) })))

/** 押した行の結果。行の近くに出す（上の欄までは目が届かないため）。 */
const notes = ref(new Map<string, { text: string; error?: boolean }>())
const busy = ref<string | null>(null)
const confirming = ref<string | null>(null)
const picker = ref<HTMLInputElement | null>(null)
let replacing: FileRecord | null = null

function note(id: string, text: string, error = false): void {
  const next = new Map(notes.value)
  next.set(id, { text, error })
  notes.value = next
}

function remainingText(remaining: number): string {
  // コードの中・裸の URL は書き換えない。残ると索引（このノードの添付）にも残るので、隠さず知らせる
  return remaining > 0 ? ` コードの中などに ${remaining} か所残っています（ソース欄で直してください）。` : ''
}

function startReplace(file: FileRecord): void {
  replacing = file
  picker.value?.click()
}

async function onPicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const picked = input.files?.[0]
  // 同じファイルを続けて選んでも change が鳴るように空にしておく
  input.value = ''
  const old = replacing
  replacing = null
  if (!picked || !old) return
  busy.value = old.id
  try {
    const { file } = await api().uploadFile(picked, picked.name || 'file')
    primeFileMeta(file)
    if (file.sha256 === old.sha256) {
      // 中身が同じなら URL だけ変えても意味のない版になる
      note(old.id, '選んだファイルは今の添付と同じ中身です。本文は変えていません。')
      return
    }
    const result = replaceFileReferences(body.value, old.id, {
      url: fileUrl(file.id, file.name),
      label: { from: fileLabel(old.name), to: fileLabel(file.name) },
      image: file.kind !== 'download',
    })
    if (result.changed === 0) {
      note(old.id, `本文の中に書き換えられる場所がありませんでした。${remainingText(result.remaining)}`, true)
      return
    }
    metas.value = new Map(metas.value).set(file.id, file)
    body.value = result.body
    emit('changed')
    note(file.id, `「${old.name}」を「${file.name}」に置き換えました（${result.changed} か所）。保存すると反映されます。${remainingText(result.remaining)}`)
  } catch (e) {
    note(old.id, isApiError(e) ? `${e.message}（${e.shape.hint}）` : e instanceof Error ? e.message : String(e), true)
  } finally {
    busy.value = null
  }
}

function remove(id: string): void {
  confirming.value = null
  const result = removeFileReferences(body.value, id)
  if (result.changed === 0) {
    note(id, `本文の中に外せる場所がありませんでした。${remainingText(result.remaining)}`, true)
    return
  }
  body.value = result.body
  emit('changed')
  if (result.remaining > 0) note(id, `${result.changed} か所を本文から外しました。${remainingText(result.remaining)}`)
  else removedNote.value = `${result.changed} か所を本文から外しました。保存すると反映されます。`
}

/** 外して一覧から消えた行の結果（行が無くなるので一覧の下に出す）。 */
const removedNote = ref<string | null>(null)
</script>

<template>
  <section class="attachments" aria-label="本文の添付">
    <p class="lead">
      置き換え・外すは編集中の本文を書き換えます。保存するまでノードは変わりません。外してもファイル自体は消えず、前の版やほかのノードの本文からは見えます。どこからも使われなくなった添付は、オーナーが<RouterLink to="/attachments" class="link">使われていない添付</RouterLink>から完全に消せます。
    </p>
    <p v-if="rows.length === 0" class="empty">本文に添付はありません。</p>
    <ul v-else class="rows">
      <li v-for="row in rows" :key="row.id" class="row">
        <div class="line">
          <span class="name">{{ row.file?.name ?? row.id }}</span>
          <span class="meta tnum">
            <template v-if="row.file">{{ FILE_KIND_LABELS[row.file.kind] }} · {{ formatBytes(row.file.size) }}</template>
            <template v-else-if="row.file === null">見つかりません</template>
            <template v-else>読み込み中…</template>
          </span>
          <span class="actions">
            <button v-if="row.file" type="button" class="btn btn-secondary" :disabled="busy !== null" @click="startReplace(row.file)">
              {{ busy === row.id ? '上げています…' : '置き換え…' }}
            </button>
            <button v-if="confirming !== row.id" type="button" class="btn btn-ghost" :disabled="busy !== null" @click="confirming = row.id">本文から外す</button>
            <template v-else>
              <button type="button" class="btn btn-danger" @click="remove(row.id)">外す</button>
              <button type="button" class="btn btn-ghost" @click="confirming = null">やめる</button>
            </template>
          </span>
        </div>
        <p v-if="notes.get(row.id)" class="note" :class="{ error: notes.get(row.id)?.error }" :role="notes.get(row.id)?.error ? 'alert' : 'status'">
          {{ notes.get(row.id)?.text }}
        </p>
      </li>
    </ul>
    <p v-if="removedNote" class="note" role="status">{{ removedNote }}</p>
    <input ref="picker" type="file" class="file-input" tabindex="-1" aria-hidden="true" @change="onPicked" />
  </section>
</template>

<style scoped>
.attachments {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  font-size: var(--text-sm);
}
.lead,
.empty {
  margin: 0;
  color: var(--color-muted);
  font-size: var(--text-xs);
}
.rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.name {
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.meta {
  color: var(--color-muted);
  font-size: var(--text-xs);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin-left: auto;
}
.note {
  margin: var(--space-1) 0 0;
  font-size: var(--text-xs);
}
.note.error {
  color: var(--color-rubric);
}
.file-input {
  display: none;
}
</style>
