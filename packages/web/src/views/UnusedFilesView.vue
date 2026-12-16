<script setup lang="ts">
// 使われていない添付（/attachments）。どのノードの本文からも指されていない添付を並べ、オーナーは完全に消せる（decisions §38）。
// 本文から外した添付は読む画面の「このノードの添付」から消えるので、ここが消すための入口になる。
import type { FilePurgePlan, FileRecord } from '@synapstor/shared'
import { computed, onMounted, ref } from 'vue'

import { api, isApiError } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import { FILE_KIND_LABELS, formatDateTime, relativeTime } from '@/composables/useFormat'
import { formatBytes } from '@/render/attachments'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore()
const isOwner = computed(() => auth.me?.is_owner === true || auth.me?.user_role === 'owner')

const items = ref<FileRecord[]>([])
const loading = ref(false)
const error = ref<string | null>(null)

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    items.value = (await api().listUnusedFiles()).items
  } catch (e) {
    error.value = describe(e)
  } finally {
    loading.value = false
  }
}
onMounted(() => void load())

function describe(e: unknown): string {
  return isApiError(e) ? `${e.message}（${e.shape.hint}）` : e instanceof Error ? e.message : String(e)
}

/** 開いている「完全に消す」の欄。1 つずつ（取り違えないように、確かめてから打ち込む）。 */
const target = ref<FileRecord | null>(null)
const plan = ref<FilePurgePlan | null>(null)
const planError = ref<string | null>(null)
const confirmName = ref('')
const reason = ref('')
const purging = ref(false)
const done = ref<string | null>(null)

async function open(file: FileRecord): Promise<void> {
  target.value = file
  plan.value = null
  planError.value = null
  confirmName.value = ''
  reason.value = ''
  done.value = null
  try {
    plan.value = (await api().purgeFile(file.id, { dry_run: true })).plan
  } catch (e) {
    planError.value = describe(e)
  }
}

const canPurge = computed(
  () => !!target.value && !!plan.value && plan.value.blockers.length === 0 && confirmName.value === target.value.name && reason.value.trim() !== '' && !purging.value,
)

async function purge(): Promise<void> {
  const file = target.value
  if (!file || !canPurge.value) return
  purging.value = true
  planError.value = null
  try {
    const result = await api().purgeFile(file.id, { confirm_name: confirmName.value, reason: reason.value.trim() })
    done.value = result.record?.removed_content
      ? `「${file.name}」を完全に消しました。`
      : `「${file.name}」を完全に消しました。同じ中身の別の添付がまだ使われているので、ファイルの中身はサーバーに残っています。`
    target.value = null
    items.value = items.value.filter((item) => item.id !== file.id)
  } catch (e) {
    planError.value = describe(e)
  } finally {
    purging.value = false
  }
}
</script>

<template>
  <div class="unused">
    <div class="inner">
      <h1 class="title">使われていない添付</h1>
      <p class="note">
        どのノードの本文からも指されていない添付です（本文から外したもの、上げたまま貼らなかったもの）。前の版の本文からは見えています。
        <template v-if="isOwner">完全に消すと前の版でも「見つかりません」になり、元に戻せません。</template>
        <template v-else>完全に消せるのはチームのオーナーだけです。</template>
      </p>
      <p v-if="done" class="done" role="status">{{ done }}</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-else-if="loading" class="note">読み込んでいます…</p>
      <p v-else-if="items.length === 0" class="note">使われていない添付はありません。</p>

      <ul class="items" role="list">
        <li v-for="file in items" :key="file.id" class="item">
          <div class="item-top">
            <a :href="api().fileHref(file, { download: file.kind === 'download' })" class="link item-name" target="_blank" rel="noopener">{{ file.name }}</a>
            <span class="item-meta tnum">{{ FILE_KIND_LABELS[file.kind] }} · {{ formatBytes(file.size) }}<template v-if="file.status === 'archived'"> · 保管済み</template></span>
          </div>
          <div class="item-sub">
            <ActorLabel :actor="file.created_by" />
            <time class="tnum" :datetime="file.created_at" :title="formatDateTime(file.created_at)">{{ relativeTime(file.created_at) }}</time>
            <button v-if="isOwner && target?.id !== file.id" type="button" class="btn btn-ghost purge-open" @click="open(file)">完全に消す…</button>
          </div>

          <section v-if="target?.id === file.id" class="purge" aria-label="完全に消す">
            <p v-if="!plan && !planError" class="note">確かめています…</p>
            <template v-if="plan">
              <ul v-if="plan.blockers.length > 0" class="blockers">
                <li v-for="blocker in plan.blockers" :key="`${blocker.kind}-${blocker.node_id}`">
                  <RouterLink v-if="blocker.node_id" :to="`/n/${blocker.node_id}`" class="link">{{ blocker.message }}</RouterLink>
                  <template v-else>{{ blocker.message }}</template>
                </li>
              </ul>
              <template v-else>
                <p class="warn">
                  元に戻せません。<template v-if="plan.old_revisions > 0">前の版 {{ plan.old_revisions }} 件でこの添付が「見つかりません」になります。</template>
                  <template v-if="plan.same_content > 0">同じ中身の別の添付が {{ plan.same_content }} 件あるので、中身はサーバーに残ります。</template>
                  バックアップ・書き出したファイル・閲覧した端末のキャッシュには残ります。
                </p>
                <label class="field">
                  <span>確認のため、ファイル名「{{ file.name }}」を打ち込んでください</span>
                  <input v-model="confirmName" class="input" autocomplete="off" spellcheck="false" />
                </label>
                <label class="field">
                  <span>理由（記録に残ります）</span>
                  <input v-model="reason" class="input" maxlength="500" />
                </label>
              </template>
            </template>
            <p v-if="planError" class="error" role="alert">{{ planError }}</p>
            <div class="purge-actions">
              <button v-if="plan && plan.blockers.length === 0" type="button" class="btn btn-danger" :disabled="!canPurge" @click="purge">
                {{ purging ? '消しています…' : '完全に消す' }}
              </button>
              <button type="button" class="btn btn-ghost" @click="target = null">やめる</button>
            </div>
          </section>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.unused {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.inner {
  max-width: var(--size-page);
  margin: 0 auto;
  padding: var(--space-4) var(--space-4) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.note,
.done {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.error,
.warn {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.item {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  min-width: 0;
}
.item-top {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.item-name {
  min-width: 0;
  overflow-wrap: anywhere;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}
.item-meta,
.item-sub {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.item-sub {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.purge-open {
  margin-left: auto;
}
.purge {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-2);
  padding-top: var(--space-2);
  border-top: var(--border-hairline) solid var(--color-rule-2);
}
.blockers {
  margin: 0;
  padding-left: var(--space-4);
  font-size: var(--text-sm);
}
.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-sm);
}
.purge-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
