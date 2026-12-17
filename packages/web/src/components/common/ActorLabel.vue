<script setup lang="ts">
import { humanSlugOf } from '@synapstor/shared'
import { computed } from 'vue'

import { splitActor } from '@/composables/useFormat'

/**
 * 作者の表示。`agent:claude-code` → 「claude-code」に小さな印。
 * チーム利用（decisions §30）では、エージェントの横にスポンサー（`human:<name>`）を添え、
 * 誰のエージェントかを区別できるようにする。文字列の分割ではなく DB 由来の sponsor を使う。
 * 人とエージェントを色ではなく形（● と ◆）で分ける。色は金と朱しか持たない決まりのため（design.md）。
 */
const props = defineProps<{
  actor: string
  sponsor?: string | null
  displayName?: string | null
}>()

const parts = computed(() => splitActor(props.actor))
const label = computed(() => (parts.value.role === 'human' && props.displayName ? props.displayName : parts.value.name))
const sponsorName = computed(() => (parts.value.role === 'agent' ? humanSlugOf(props.sponsor) : null))
const titleText = computed(() => (sponsorName.value ? `${props.actor} (${props.sponsor})` : props.actor))
</script>

<template>
  <span class="actor" :title="titleText">
    <span class="mark" :aria-label="parts.role === 'human' ? '人' : 'エージェント'">{{ parts.role === 'human' ? '●' : '◆' }}</span>{{ label }}<span v-if="sponsorName" class="sponsor"> ({{ sponsorName }})</span>
  </span>
</template>

<style scoped>
.actor {
  white-space: nowrap;
}
.mark {
  font-size: 0.7em;
  color: var(--color-muted);
  margin-right: var(--space-1);
  vertical-align: 1px;
}
.sponsor {
  color: var(--color-muted);
}
</style>
