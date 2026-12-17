<script setup lang="ts">
import type { NodeUsageResponse } from '@synapstor/shared'
import { ref, watch } from 'vue'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import { relativeTime } from '@/composables/useFormat'

/**
 * メタ欄の「読まれ方」（decisions §57）。このノードを誰が何回読み・変えたか。
 * 人だけが見られる（エージェントのトークンでは 403 になるので、失敗したら欄ごと出さない）。
 * 全期間の回数を出し、最近の回数は括弧で添える。読み手の多さより「誰が読んでいないか」に気づいてほしいので、
 * 自分が未読なら一言添える。
 */
const props = defineProps<{ nodeId: string }>()

const usage = ref<NodeUsageResponse | null>(null)

watch(
  () => props.nodeId,
  async (id) => {
    usage.value = null
    try {
      const res = await api().nodeUsage(id)
      if (props.nodeId === id) usage.value = res
    } catch {
      // 見られない・数えていないだけで、ノードを読むのは困らない
    }
  },
  { immediate: true },
)
</script>

<template>
  <section v-if="usage" class="block">
    <h2 class="kicker">読まれ方</h2>
    <ul v-if="usage.actors.length || usage.others" class="usage">
      <li v-for="a in usage.actors" :key="a.actor" class="usage-row">
        <ActorLabel :actor="a.actor" />
        <span class="tnum counts">読 {{ a.reads }}<span class="recent">（{{ usage.days }}日 {{ a.reads_recent }}）</span> · 変 {{ a.edits }}</span>
        <span v-if="a.last_read_at" class="when">最後に読んだ {{ relativeTime(a.last_read_at) }}</span>
      </li>
      <li v-if="usage.others" class="usage-row">
        <span>ほかの人（{{ usage.others.people }} 人）</span>
        <span class="tnum counts">読 {{ usage.others.reads }} · 変 {{ usage.others.edits }}</span>
      </li>
    </ul>
    <p v-else class="when">まだ誰も読んだ記録がありません。</p>
    <p v-if="usage.tracking_since" class="when">{{ relativeTime(usage.tracking_since) }}から数えています</p>
    <RouterLink to="/usage" class="link">読まれ方の一覧</RouterLink>
  </section>
</template>

<style scoped>
.kicker {
  margin: 0 0 var(--space-2);
}
.usage {
  list-style: none;
  margin: 0 0 var(--space-1);
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.usage-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0 var(--space-2);
  align-items: baseline;
}
.counts {
  color: var(--color-ink-2);
}
.recent,
.when {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.when {
  margin: 0;
}
.link {
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  text-decoration: none;
}
.link:hover {
  color: var(--color-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
</style>
