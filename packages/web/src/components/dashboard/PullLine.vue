<script setup lang="ts">
import type { CiState, PullState, PullView } from '@synapstor/shared'

import { formatDateTime, relativeTime } from '@/composables/useFormat'

/**
 * PR 1 つ分の 1 行（decisions §29 の第 2 段）: 番号・状態・CI・題名・ブランチ。
 *
 * 題名・ブランチ名・作者名はフォージの他人が書ける文字列なので、テキストとして描くだけにする（v-html を使わない）。
 * リンクはサーバーが設定のベース URL から組み立てたもの（API の html_url ではない）。
 * 「下書き」は Synapstor のノードの状態の語なので、フォージの draft は「準備中」と呼ぶ（1 意味 1 語）。
 */
defineProps<{
  pull: PullView
  now: number
  /** ブランチ名を出すか（作業コピーの行ではブランチが上に出ているので出さない）。 */
  showBranch?: boolean
}>()

const STATE_LABELS: Record<PullState, string> = { open: '開いている', merged: '取り込み済み', closed: '閉じた' }
const CI_LABELS: Record<CiState, string> = { success: '検査 成功', failure: '検査 失敗', pending: '検査中' }
</script>

<template>
  <p class="pull" :class="[`state-${pull.state}`]">
    <a v-if="pull.url" class="num tnum" :href="pull.url" target="_blank" rel="noopener noreferrer">PR #{{ pull.number }}</a>
    <span v-else class="num tnum">PR #{{ pull.number }}</span>
    <span class="state">{{ pull.state === 'open' && pull.draft ? '準備中' : STATE_LABELS[pull.state] }}</span>
    <span v-if="pull.state === 'open' && pull.ci" class="ci" :class="`ci-${pull.ci}`">{{ CI_LABELS[pull.ci] }}</span>
    <span class="title">{{ pull.title }}</span>
    <span v-if="showBranch && pull.source_branch" class="branch">{{ pull.source_branch }}<template v-if="pull.target_branch"> → {{ pull.target_branch }}</template></span>
    <span class="seen tnum" :title="`フォージでの更新 ${formatDateTime(pull.updated_at)}`">{{ relativeTime(pull.updated_at, now) }}</span>
  </p>
</template>

<style scoped>
.pull {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-1) var(--space-2);
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  min-width: 0;
}
.num {
  font-weight: var(--weight-ui-strong);
  white-space: nowrap;
}
.state,
.ci,
.seen {
  white-space: nowrap;
  color: var(--color-muted);
}
.state-merged .state {
  color: var(--color-accent-d);
}
/* 落ちている CI は「見に行ったほうがよい」合図なので朱（作業コピーの未 push と同じ） */
.ci-failure {
  color: var(--color-rubric);
  font-weight: var(--weight-ui-strong);
}
.ci-success {
  color: var(--color-ink-2);
}
.title {
  color: var(--color-ink);
  overflow-wrap: anywhere;
}
.branch {
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
.state-closed,
.state-merged {
  opacity: 0.75;
}
</style>
