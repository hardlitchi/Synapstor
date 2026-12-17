<script setup lang="ts">
import type { ActivityItem } from '@synapstor/shared'

import ActorLabel from '@/components/common/ActorLabel.vue'
import { ACTIVITY_LABELS, formatDateTime, kindLabel, relativeTime, STATUS_LABELS } from '@/composables/useFormat'

/**
 * 最近の操作の並び（decisions §34）。「最近の更新」画面とナレッジの最初の画面で同じものを使う。
 *
 * 表題とリンク先はノードの今の head から取る。移動・改題の後でも、押せば今のそのノードへ飛べ、
 * 名前が操作の時点の古いものにならないようにするため（操作の時点のパスは、移動のときだけ「元 → 先」で添える）。
 * 変更提案・却下・衝突は中身がまだ head に入っていないので、ノードではなくその提案の画面へ飛ばす。
 */
const props = withDefaults(
  defineProps<{
    items: ActivityItem[]
    /** 狭い場所用。要約（tldr）と理由を省く。 */
    compact?: boolean
    now?: number
  }>(),
  { compact: false, now: () => Date.now() },
)

function linkOf(item: ActivityItem): string {
  if ((item.action === 'proposed' || item.action === 'rejected' || item.action === 'conflicted') && item.revision) return `/proposals/${item.revision.id}`
  return `/n/${item.node.id}`
}

/** 操作の後に状態が変わっていれば添える（例: 更新の後に削除された）。今の状態が操作の結果と同じなら言わない。 */
function laterStatus(item: ActivityItem): string | null {
  if (item.node.status === 'archived' && item.action !== 'archived') return '今は削除済み'
  if (item.node.status === 'deprecated' && item.action !== 'retired') return '今は引退'
  if (item.action === 'archived' && item.node.status !== 'archived') return '今は戻っています'
  return null
}

/** 理由（版の message）。担当の版は機械の文なので出さない。 */
function reasonOf(item: ActivityItem): string | null {
  if (item.action === 'lease' || !item.revision?.message) return null
  return item.revision.message
}
</script>

<template>
  <ol class="activity" :class="{ compact: props.compact }" role="list">
    <li v-for="item in props.items" :key="item.seq" class="row">
      <RouterLink :to="linkOf(item)" class="row-link">
        <span class="row-top">
          <span class="badge" :class="`a-${item.action}`">{{ ACTIVITY_LABELS[item.action] }}</span>
          <span class="row-title">{{ item.node.title ?? item.node.path }}</span>
          <time class="row-time tnum" :datetime="item.at" :title="formatDateTime(item.at)">{{ relativeTime(item.at, props.now) }}</time>
        </span>
        <span v-if="!props.compact && item.node.tldr" class="row-tldr">{{ item.node.tldr }}</span>
        <span v-if="!props.compact && reasonOf(item)" class="row-reason">「{{ reasonOf(item) }}」</span>
        <span class="row-meta">
          <ActorLabel :actor="item.actor" :sponsor="item.sponsor" />
          <template v-if="item.proposer">
            <span class="sep">·</span>
            <span>提案</span>
            <ActorLabel :actor="item.proposer" />
          </template>
          <span class="sep">·</span>
          <span>{{ kindLabel(item.node.kind) }}</span>
          <span class="sep">·</span>
          <span v-if="item.from_path" class="mono">{{ item.from_path }} → {{ item.path }}</span>
          <span v-else class="mono">{{ item.node.path }}</span>
          <span v-if="item.node.status === 'draft'" class="state">{{ STATUS_LABELS.draft }}</span>
          <span v-if="laterStatus(item)" class="state">{{ laterStatus(item) }}</span>
        </span>
      </RouterLink>
    </li>
  </ol>
</template>

<style scoped>
.activity {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.row-link {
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
.compact .row-link {
  padding: var(--space-2) var(--space-3);
}
.row-link:hover {
  background: var(--color-desk);
}
.row-top {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.row-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: var(--weight-ui-label);
}
.row-time {
  flex-shrink: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
/*
 * 操作の印は枠と文字の色だけで分ける（塗りを作らない）。
 * 金は「人の判断が要る・人が下した」ものだけ（変更提案・承認）、朱は消える側（削除・却下・衝突）だけ、残りは墨。
 */
.badge {
  flex-shrink: 0;
  padding: 0 var(--space-1);
  border: var(--border-hairline) solid currentColor;
  border-radius: var(--radius-sm);
  font-size: var(--text-2xs);
  color: var(--color-ink-2);
}
.badge.a-proposed,
.badge.a-approved {
  color: var(--color-accent-d);
}
.badge.a-archived,
.badge.a-rejected,
.badge.a-conflicted {
  color: var(--color-rubric);
}
.badge.a-lease,
.badge.a-retired {
  color: var(--color-muted);
}
.row-tldr {
  font-size: var(--text-sm);
  color: var(--color-ink-2);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.row-reason {
  font-size: var(--text-xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.row-meta {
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
  min-width: 0;
}
.state {
  margin-left: var(--space-1);
  color: var(--color-ink-2);
}
</style>
