<script setup lang="ts">
import { computed } from 'vue'
import type { Worktree, WorktreeBrief } from '@synapstor/shared'

import { formatDateTime, relativeTime } from '@/composables/useFormat'

/**
 * 作業コピー 1 つ分の 1 行（decisions §29）: フォルダ名・ブランチ・未コミット・未 push・遅れ。
 *
 * 数は端末が最後に報告した時点のもので、いまの値ではない。そこで必ず報告の時刻を添え、
 * 1 日より古いものは薄くする（古い数字を「いまの状態」と読ませないため）。
 * ブランチ名などは端末から来た文字列なので、テキストとして描くだけにする（v-html を使わない）。
 */
const props = withDefaults(
  defineProps<{
    worktree: WorktreeBrief | Worktree
    now: number
    /** フォルダ名を出すか（リポジトリの画面ではリポジトリ名と重なるので出さない）。 */
    showLabel?: boolean
  }>(),
  { showLabel: true },
)

const STALE_MS = 24 * 60 * 60 * 1000
const stale = computed(() => props.now - Date.parse(props.worktree.last_seen_at) > STALE_MS)
</script>

<template>
  <p class="wt" :class="{ stale }">
    <span v-if="showLabel" class="label">{{ worktree.label }}</span>
    <span class="branch" :title="worktree.upstream ? `上流 ${worktree.upstream}` : '上流なし'">{{ worktree.branch ?? '（ブランチなし）' }}</span>
    <span v-if="(worktree.dirty ?? 0) > 0" class="count warn">未コミット {{ worktree.dirty }}</span>
    <span v-if="(worktree.ahead ?? 0) > 0" class="count warn">未 push {{ worktree.ahead }}</span>
    <span v-if="(worktree.behind ?? 0) > 0" class="count">遅れ {{ worktree.behind }}</span>
    <span v-if="worktree.dirty === null" class="count" title="このリポジトリの設定が外部のコマンドを動かしうるため、変更を数えていません">変更は数えていません</span>
    <span class="seen tnum" :title="`最後の報告 ${formatDateTime(worktree.last_seen_at)}`">{{ relativeTime(worktree.last_seen_at, now) }}の報告</span>
  </p>
</template>

<style scoped>
.wt {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-2);
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  min-width: 0;
}
.label {
  font-weight: var(--weight-ui-strong);
}
.branch {
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
.count {
  white-space: nowrap;
  color: var(--color-muted);
}
/* 手もとにだけ残っている変更は「見に行ったほうがよい」合図なので朱 */
.count.warn {
  color: var(--color-rubric);
  font-weight: var(--weight-ui-strong);
}
.seen {
  color: var(--color-muted);
  white-space: nowrap;
}
.stale {
  opacity: 0.6;
}
</style>
