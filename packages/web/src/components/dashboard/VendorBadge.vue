<script setup lang="ts">
import { computed } from 'vue'

import { vendorKey, vendorName } from '@/composables/useFormat'

/**
 * どのエージェント製品のセッションかのバッジ。
 * 色は tokens.css の --color-vendor-*（各社が決めている色。design.md「金と朱の外側」）。
 * 色だけに頼らず、名前の文字も必ず出す（色の見分けにくい人と、白黒の画面のため）。
 */
const props = defineProps<{ vendor: string | null }>()

const key = computed(() => vendorKey(props.vendor))
const name = computed(() => vendorName(props.vendor))
</script>

<template>
  <span class="vendor" :class="`vendor-${key}`" :title="vendor ?? '不明'">
    <span class="dot" aria-hidden="true" />{{ name }}
  </span>
</template>

<style scoped>
.vendor {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 1px var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  font-weight: var(--weight-ui-label);
  white-space: nowrap;
  border: var(--border-hairline) solid currentColor;
}
.dot {
  width: var(--size-dot);
  height: var(--size-dot);
  border-radius: var(--radius-round);
  background: currentColor;
}
.vendor-claude {
  color: var(--color-vendor-claude-d);
  background: var(--color-vendor-claude-l);
}
.vendor-gemini {
  color: var(--color-vendor-gemini-d);
  background: var(--color-vendor-gemini-l);
}
.vendor-antigravity {
  color: var(--color-vendor-antigravity-d);
  background: var(--color-vendor-antigravity-l);
}
.vendor-other {
  color: var(--color-vendor-other-d);
  background: var(--color-vendor-other-l);
}
</style>
