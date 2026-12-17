<script setup lang="ts">
import { computed, ref } from 'vue'

import { applyChoice, choicesOf, describeFilter, ALL_STATUSES, type FilterRow, type RowChoice } from '@/layout/treeFilter'
import { useKnowledgeStore } from '@/stores/knowledge'

/**
 * 木の上の道具: 「すべて展開」「すべて閉じる」と、状態の絞り込み（「表示」メニュー）。
 *
 * 絞り込みは「見せる status の集合」が正で、2 行の選択（引退・下書きの 表示 / だけ / 隠す）はそこから導く
 * （layout/treeFilter）。行ごとに別の状態を持つと「引退だけ + 下書きを隠す」のような食い違いが出るため。
 * メニューは木の上に押し広げて開く。浮かせると、ドロワーの中で縁に切られ、スマホ幅で閉じにくくなる。
 * 絞り込み中は、メニューを閉じても木の上に「いま何を見せているか」と解除を出す
 * （木から引退が消えたのを「無い」と読んで、作り直されないように。decisions §28 と同じ構図）。
 */

const knowledge = useKnowledgeStore()
const menuOpen = ref(false)

const choices = computed(() => choicesOf(knowledge.statuses))
const notice = computed(() => describeFilter(knowledge.statuses))
/** 絞り込んだ結果が空のとき。何も無いのか、絞ったせいなのかを見分けられるようにする。 */
const emptyByFilter = computed(() => knowledge.filtered && knowledge.loaded && !knowledge.loading && knowledge.total === 0 && !knowledge.error)

const rows: { row: FilterRow; label: string }[] = [
  { row: 'deprecated', label: '引退' },
  { row: 'draft', label: '下書き' },
]
const options: { choice: RowChoice; label: string }[] = [
  { choice: 'show', label: '表示' },
  { choice: 'only', label: 'だけ' },
  { choice: 'hide', label: '隠す' },
]

function choose(row: FilterRow, choice: RowChoice): void {
  void knowledge.setStatuses(applyChoice(knowledge.statuses, row, choice))
}
</script>

<template>
  <div class="toolbar" role="region" aria-label="木の表示">
    <div class="tools">
      <button type="button" class="tool" :disabled="knowledge.expanding" @click="knowledge.expandAll()">
        {{ knowledge.expanding ? '開いています…' : 'すべて展開' }}
      </button>
      <button type="button" class="tool" @click="knowledge.collapseAll()">すべて閉じる</button>
      <span class="spacer" />
      <button
        type="button"
        class="tool"
        :class="{ on: knowledge.filtered }"
        :aria-expanded="menuOpen"
        aria-controls="tree-filter-menu"
        @click="menuOpen = !menuOpen"
      >
        表示<span class="caret" :class="{ shut: !menuOpen }" aria-hidden="true">▾</span>
      </button>
    </div>

    <div v-if="menuOpen" id="tree-filter-menu" class="menu" @keydown.esc="menuOpen = false">
      <div v-for="item in rows" :key="item.row" class="menu-row" role="group" :aria-label="`${item.label}の表示`">
        <span class="menu-label">{{ item.label }}</span>
        <div class="seg">
          <button
            v-for="option in options"
            :key="option.choice"
            type="button"
            class="seg-btn"
            :aria-pressed="choices[item.row] === option.choice"
            @click="choose(item.row, option.choice)"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
    </div>

    <p v-if="notice" class="notice" role="status">
      <span>{{ notice }}</span>
      <button type="button" class="notice-clear" @click="knowledge.setStatuses(ALL_STATUSES)">解除</button>
    </p>
    <p v-if="emptyByFilter" class="notice-note">この条件に合うノードはありません</p>
    <p v-if="knowledge.expandLimit !== null" class="notice-note" role="status">多いため {{ knowledge.expandLimit }} 段まで開きました</p>
  </div>
</template>

<style scoped>
.toolbar {
  margin: 0 0 var(--space-2);
}

.tools {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: 0 var(--space-1);
}
.spacer {
  flex: 1;
}

.tool {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-height: var(--size-control-sm);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  font-family: var(--font-ui);
  font-size: var(--text-2xs);
  color: var(--color-muted);
  cursor: pointer;
  white-space: nowrap;
}
.tool:hover:not(:disabled) {
  color: var(--color-ink);
  background: color-mix(in srgb, var(--color-ink) 5%, transparent);
}
.tool:disabled {
  opacity: 0.4;
  cursor: progress;
}
/* 絞り込み中は「表示」を金の文字にして、メニューを閉じていても気づけるようにする */
.tool.on {
  color: var(--color-accent-d);
}
.caret {
  font-size: var(--text-2xs);
  transition: transform var(--dur-1) var(--ease-out);
}
.caret.shut {
  transform: rotate(-90deg);
}

.menu {
  margin: var(--space-1) var(--space-1) 0;
  padding: var(--space-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
}
.menu-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.menu-row + .menu-row {
  margin-top: var(--space-2);
}
.menu-label {
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}

.seg {
  display: inline-flex;
}
.seg-btn {
  min-height: var(--size-control-sm);
  padding: 0 var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  background: transparent;
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  cursor: pointer;
}
.seg-btn + .seg-btn {
  margin-left: calc(-1 * var(--border-hairline));
}
.seg-btn:first-child {
  border-radius: var(--radius-md) 0 0 var(--radius-md);
}
.seg-btn:last-child {
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
}
.seg-btn:hover {
  background: color-mix(in srgb, var(--color-ink) 5%, transparent);
}
/* いま選んでいるものは金の枠と文字（塗らない）。重なる罫より手前に出す */
.seg-btn[aria-pressed='true'] {
  position: relative;
  border-color: var(--color-accent);
  color: var(--color-accent-d);
}

.notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-1) var(--space-2);
  margin: var(--space-1) var(--space-1) 0;
  padding: var(--space-1) var(--space-2);
  border: var(--border-hairline) dashed var(--color-rule-2);
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.notice-clear {
  min-height: var(--size-control-xs);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  color: var(--color-accent-d);
  cursor: pointer;
}
.notice-clear:hover {
  background: color-mix(in srgb, var(--color-accent) 10%, transparent);
}
.notice-note {
  margin: var(--space-1) var(--space-2) 0;
  font-size: var(--text-2xs);
  color: var(--color-muted);
}

@media (max-width: 900px) {
  /* ドロワーの中は指で押すので、押す面を 44px まで広げる */
  .tool,
  .seg-btn,
  .notice-clear {
    min-height: var(--size-tap);
  }
  .tool {
    padding: 0 var(--space-3);
  }
}

@media (prefers-reduced-motion: reduce) {
  .caret {
    transition: none;
  }
}
</style>
