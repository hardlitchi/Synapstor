<script setup lang="ts">
import { humanSlugOf, type UserSummary } from '@synapstor/shared'
import { computed, onMounted, ref } from 'vue'

import { api } from '@/api'
import { useAuthStore } from '@/stores/auth'

/**
 * 人での絞り込み（decisions §61）。最近の更新とつながりで同じ選びかたにする。
 *
 * 選ぶのは人だけにし、エージェントは持ち主に含める。端末ごとに名前の違うエージェントを並べると、
 * 「自分のもの」を見るのに何度も選び直すことになるため。
 * 停止したメンバーも残す（その人が書いたものは残っていて、引き継ぐときに見たくなるため）。
 */
const props = defineProps<{ modelValue: string | null; label: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: string | null] }>()

const auth = useAuthStore()
const users = ref<UserSummary[]>([])

const mine = computed(() => auth.me?.actor ?? null)
const options = computed(() => {
  const others = users.value
    .filter((user) => user.actor !== mine.value)
    .map((user) => ({ value: user.actor as string, label: `${user.display_name}とそのエージェント${user.status === 'suspended' ? '（停止中）' : ''}` }))
  const list = [...(mine.value ? [{ value: mine.value as string, label: '自分と自分のエージェント' }] : []), ...others]
  // 一覧が読めないとき・台帳に無い人のリンクでも、いま何で絞っているかは必ず見せる
  if (props.modelValue && !list.some((option) => option.value === props.modelValue)) {
    list.push({ value: props.modelValue, label: `${humanSlugOf(props.modelValue) ?? props.modelValue}とそのエージェント` })
  }
  return list
})

onMounted(async () => {
  try {
    users.value = (await api().listUsers()).items
  } catch {
    // 一覧が無くても「全員」と「自分」は選べるので、画面は止めない
  }
})
</script>

<template>
  <label class="member">
    <span class="sr-only">{{ label }}</span>
    <select class="input" :value="modelValue ?? ''" @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value || null)">
      <option value="">全員</option>
      <option v-for="option in options" :key="option.value" :value="option.value">{{ option.label }}</option>
    </select>
  </label>
</template>

<style scoped>
.member .input {
  width: auto;
  min-width: var(--size-menu);
  max-width: 100%;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
