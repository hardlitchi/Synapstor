<script setup lang="ts">
import type { MetaChange } from '@synapstor/shared'

import { STATUS_LABELS } from '@/composables/useFormat'

/** 本文以外（要約・タグ・状態など）の変更。差分の上に、変わった欄だけを並べる。 */
defineProps<{ changes: MetaChange[] }>()

const FIELD_LABELS: Record<MetaChange['field'], string> = {
  path: 'パス',
  kind: '種類',
  title: '表題',
  tldr: '要約',
  tags: 'タグ',
  status: '状態',
  relations: 'つながり',
  repos: 'リポジトリ',
  protected: '保護',
}

function show(field: MetaChange['field'], value: unknown): string {
  if (value === undefined || value === null || value === '') return '（なし）'
  if (field === 'status' && typeof value === 'string') return STATUS_LABELS[value as keyof typeof STATUS_LABELS] ?? value
  if (Array.isArray(value)) return value.join(', ') || '（なし）'
  if (typeof value === 'boolean') return value ? 'あり' : 'なし'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}
</script>

<template>
  <dl v-if="changes.length" class="changes">
    <template v-for="change in changes" :key="change.field">
      <dt>{{ FIELD_LABELS[change.field] }}</dt>
      <dd>
        <del class="before">{{ show(change.field, change.before) }}</del>
        <span class="arrow" aria-hidden="true">→</span>
        <ins class="after">{{ show(change.field, change.after) }}</ins>
      </dd>
    </template>
  </dl>
</template>

<style scoped>
.changes {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: var(--space-2) var(--space-3);
  margin: 0;
  font-size: var(--text-sm);
}
dt {
  color: var(--color-muted);
  font-size: var(--text-xs);
  padding-top: 1px;
}
dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.before {
  color: var(--color-ink-2);
  background: var(--color-diff-del);
  text-decoration-color: var(--color-diff-del-mark);
}
.after {
  text-decoration: none;
  background: var(--color-diff-add);
}
.arrow {
  margin: 0 var(--space-2);
  color: var(--color-muted);
}
</style>
