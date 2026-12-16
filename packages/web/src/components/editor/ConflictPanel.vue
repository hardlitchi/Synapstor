<script setup lang="ts">
import type { RevisionConflictDetails } from '@synapstor/shared'

import DiffView from '@/components/diff/DiffView.vue'

/**
 * 保存しようとしたら、土台にした版のあとに別の誰か（多くはエージェント）が先に書いていた。
 *
 * 自動で混ぜない。本文の同じ節をエージェントと人が別々に直していることが多く、
 * 機械的に混ぜると、どちらの意図とも違う文書ができるため。
 * 代わりに「相手が何を変えたか」（diff_base_to_head）を見せ、2 つの道を出す:
 *   - 最新の版を読み込む: 自分の変更を捨てて、相手の版から始め直す
 *   - 自分の本文を残して合わせる: 土台を最新に付け替え、差分を見ながら手で合わせる
 */

defineProps<{
  conflict: RevisionConflictDetails
  message: string
  hint: string
}>()

const emit = defineEmits<{ reload: []; merge: [] }>()
</script>

<template>
  <section class="conflict" role="alert">
    <h2 class="title">保存できませんでした — 先に別の版が入っています</h2>
    <p class="text">{{ message }}</p>
    <p class="text hint">{{ hint }}</p>

    <div v-if="conflict.diff_base_to_head" class="diff">
      <p class="kicker no-caps">相手が変えたところ（r{{ conflict.base_rev }} → r{{ conflict.head_rev }}）</p>
      <DiffView :diff="conflict.diff_base_to_head" :caption="`r${conflict.base_rev} → r${conflict.head_rev}`" />
    </div>

    <div class="actions">
      <button type="button" class="btn btn-primary" @click="emit('merge')">自分の本文を残して合わせる</button>
      <button type="button" class="btn btn-danger" @click="emit('reload')">自分の変更を捨てて最新を読み込む</button>
    </div>
  </section>
</template>

<style scoped>
.conflict {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: var(--border-hairline) solid var(--color-rubric);
  border-radius: var(--radius-md);
  background: var(--color-rubric-l);
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  color: var(--color-rubric);
}
.text {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink);
}
.hint {
  color: var(--color-ink-2);
}
.kicker {
  margin: 0 0 var(--space-2);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}
</style>
