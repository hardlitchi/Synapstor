<script setup lang="ts">
import type { ArchiveLogEntry, PurgeRecord } from '@synapstor/shared'
import { onMounted, ref } from 'vue'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import { formatDateTime, kindLabel, relativeTime } from '@/composables/useFormat'

/**
 * 削除の記録（/archive-log）。誰が・いつ・なぜ削除（保管）したか、誰が戻したかを新しい順に並べる。
 *
 * 削除したノードは木にも検索にも出ないので、ここが人の側の入口になる。エージェントの側は、
 * 消えたパスを引いたときの NOT_FOUND と、fetch_node の ARCHIVED 行で同じ記録を受け取る。
 * 記録は版そのもの（追記のみ）なので、この画面からは消せない。
 *
 * 完全に消したもの（decisions §35）は版ごと無くなるので、上の一覧からも消える。代わりに墓標（purge_log）を
 * 下に別の一覧で出す。開けるものと開けないものを 1 つの列に混ぜると、押して「見つかりません」になるため。
 */

const items = ref<ArchiveLogEntry[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref<string | null>(null)

const PAGE_SIZE = 50

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    const page = await api().listArchiveLog({ limit: PAGE_SIZE })
    items.value = page.items
    nextCursor.value = page.next_cursor
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

async function loadMore(): Promise<void> {
  if (!nextCursor.value || loadingMore.value) return
  loadingMore.value = true
  try {
    const page = await api().listArchiveLog({ limit: PAGE_SIZE, cursor: nextCursor.value })
    items.value = [...items.value, ...page.items]
    nextCursor.value = page.next_cursor
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loadingMore.value = false
  }
}

const purges = ref<PurgeRecord[]>([])
const purgeBefore = ref<number | null>(null)
async function loadPurges(more = false): Promise<void> {
  try {
    const page = await api().listPurgeLog({ limit: PAGE_SIZE, ...(more && purgeBefore.value ? { before: purgeBefore.value } : {}) })
    purges.value = more ? [...purges.value, ...page.items] : page.items
    purgeBefore.value = page.next_before
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

onMounted(() => {
  void load()
  void loadPurges()
})
</script>

<template>
  <div class="archive-log">
    <div class="inner">
      <h1 class="title">削除の記録</h1>
      <p class="note">
        削除したナレッジは木と検索から外れますが、版はすべて残ります。開くと中身を読め、元に戻せます。
        エージェントが削除したパスを引くと、ここと同じ「誰が・いつ・なぜ」が伝わります。
      </p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-else-if="loading" class="note">読み込んでいます…</p>
      <p v-else-if="items.length === 0 && purges.length === 0" class="note">まだ削除したナレッジはありません。</p>

      <ul class="items" role="list">
        <li v-for="item in items" :key="item.revision.id" class="item" :class="item.action">
          <RouterLink :to="`/n/${item.node.id}`" class="item-link">
            <span class="item-top">
              <span class="badge" :class="item.action">{{ item.action === 'archived' ? '削除' : '元に戻した' }}</span>
              <span class="item-title">{{ item.revision.title ?? item.revision.path }}</span>
              <time class="item-time tnum" :datetime="item.revision.created_at" :title="formatDateTime(item.revision.created_at)">
                {{ relativeTime(item.revision.created_at) }}
              </time>
            </span>
            <span class="item-reason">{{ item.revision.message ?? '（理由なし）' }}</span>
            <span class="item-meta">
              <ActorLabel :actor="item.revision.author" :sponsor="item.revision.sponsor" />
              <span class="sep">·</span>
              <span>{{ kindLabel(item.revision.kind) }}</span>
              <span class="sep">·</span>
              <span class="mono">{{ item.revision.path }}</span>
              <span class="tnum">r{{ item.revision.rev }}</span>
              <span v-if="item.action === 'archived' && item.node.status !== 'archived'" class="now">今は戻っています</span>
            </span>
          </RouterLink>
        </li>
      </ul>
      <div v-if="nextCursor" class="more">
        <button type="button" class="btn btn-ghost" :disabled="loadingMore" @click="loadMore">{{ loadingMore ? '読み込んでいます…' : 'さらに読む' }}</button>
      </div>

      <template v-if="purges.length > 0">
        <h2 class="title">完全に消した記録</h2>
        <p class="note">版ごと消したため、中身は読めず元に戻せません。残っているのはこの記録だけです。</p>
        <ul class="items" role="list">
          <li v-for="record in purges" :key="record.seq" class="item purged">
            <div class="item-link">
              <span class="item-top">
                <span class="badge archived">完全に消した</span>
                <span class="item-title">{{ record.title ?? record.path }}</span>
                <time class="item-time tnum" :datetime="record.purged_at" :title="formatDateTime(record.purged_at)">{{ relativeTime(record.purged_at) }}</time>
              </span>
              <span class="item-reason">{{ record.reason }}</span>
              <span class="item-meta">
                <ActorLabel :actor="record.purged_by" />
                <span class="sep">·</span>
                <span>{{ kindLabel(record.kind) }}</span>
                <span class="sep">·</span>
                <span class="mono">{{ record.path }}</span>
                <span class="tnum">版 {{ record.revisions }} 件</span>
                <span>{{ record.status_before === 'deprecated' ? '引退から' : '削除済みから' }}</span>
              </span>
            </div>
          </li>
        </ul>
        <div v-if="purgeBefore" class="more">
          <button type="button" class="btn btn-ghost" @click="loadPurges(true)">さらに読む</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.archive-log {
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
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.error {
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
.item-link {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  color: var(--color-ink);
  text-decoration: none;
  min-width: 0;
}
.item-link:hover {
  background: var(--color-desk);
}
/* 完全に消した記録は開けないので、押せる見た目にしない */
.purged .item-link:hover {
  background: transparent;
}
.item-top {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.item-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: var(--weight-ui-label);
}
.item-time {
  flex-shrink: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
/* 削除は朱の文字だけ、戻したは墨の枠だけ（朱の塗りを作らない） */
.badge {
  flex-shrink: 0;
  padding: 0 var(--space-1);
  border: var(--border-hairline) solid currentColor;
  border-radius: var(--radius-sm);
  font-size: var(--text-2xs);
}
.badge.archived {
  color: var(--color-rubric);
}
.badge.restored {
  color: var(--color-ink-2);
}
.item-reason {
  font-size: var(--text-sm);
  color: var(--color-ink-2);
  overflow-wrap: anywhere;
}
.item-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-muted);
  min-width: 0;
}
.mono {
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
.now {
  margin-left: var(--space-1);
}
.more {
  display: flex;
  justify-content: center;
}
</style>
