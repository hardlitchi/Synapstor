<script setup lang="ts">
import { computed } from 'vue'

import type { TreeChild } from '@synapstor/shared'

import { kindLabel } from '@/composables/useFormat'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useShareStore } from '@/stores/share'

/**
 * 左の木。path の段ごとに入れ子にして出す。自分自身を呼んで子を描く再帰部品。
 *
 * 段は既定で畳み、開いたときにその段だけを読む（stores/knowledge の toggle）。ノードが数千あっても
 * 開いた段の分しか描かないため。表示中のノードの祖先は KnowledgeView が reveal で開く。
 * 開閉の状態はストアに持つ。部品に持つと、祖先を開く操作と利用者の開け閉めが別々になるため。
 *
 * 共有の複数選択（stores/share の selecting）のあいだは、行の頭にチェックを出す（docs/design/sharing.md §2）。
 * 下を持つ段のチェックは「その下全部（段のノード自身も）」で、REST の prefix になる。下を持たないノードは 1 件（ids）。
 * 上の段を選ぶと下はチェック済みのまま押せなくなる（和集合なので外せない。外すなら上の段を外す）。
 */

const props = withDefaults(
  defineProps<{
    /** この段のパス。最上段は ''。 */
    parent?: string
    selectedId: string | null
    depth?: number
  }>(),
  { parent: '', depth: 0 },
)

const emit = defineEmits<{ select: [id: string] }>()

const knowledge = useKnowledgeStore()
const entries = computed(() => knowledge.levels.get(props.parent) ?? [])
const isOpen = (path: string) => knowledge.expanded.has(path)

const share = useShareStore()

function pick(entry: TreeChild): void {
  if (entry.descendants > 0) share.togglePrefix(entry.path, entry.descendants + (entry.node ? 1 : 0))
  else if (entry.node) share.toggleNode(entry.node.id, entry.path)
}

function pickLabel(entry: TreeChild): string {
  const name = entry.node?.title ?? entry.name
  return entry.descendants > 0 ? `${name} とその下を選ぶ` : `${name} を選ぶ`
}
</script>

<template>
  <ul class="tree" :class="{ root: props.depth === 0 }" role="list">
    <li v-for="entry in entries" :key="entry.path">
      <div class="line" :style="{ paddingLeft: `calc(${props.depth} * var(--space-3))` }">
        <button
          v-if="entry.descendants > 0"
          type="button"
          class="twisty"
          :aria-label="isOpen(entry.path) ? `${entry.name} を畳む` : `${entry.name} を開く`"
          :aria-expanded="isOpen(entry.path)"
          @click="knowledge.toggle(entry.path)"
        >
          <span :class="{ shut: !isOpen(entry.path) }">▾</span>
        </button>
        <span v-else class="twisty-gap" />

        <label v-if="share.selecting && (entry.node || entry.descendants > 0)" class="pick" :title="pickLabel(entry)">
          <input
            type="checkbox"
            :checked="share.stateOf(entry.path, entry.node?.id ?? null) !== null"
            :disabled="share.stateOf(entry.path, entry.node?.id ?? null) === 'covered'"
            :aria-label="pickLabel(entry)"
            @change="pick(entry)"
          />
        </label>

        <button
          v-if="entry.node"
          type="button"
          class="row-item"
          :class="{ sel: entry.node.id === selectedId, retired: entry.node.status === 'deprecated' }"
          :title="entry.node.path"
          @click="emit('select', entry.node.id)"
        >
          <span class="name">{{ entry.node.title ?? entry.name }}</span>
          <span v-if="entry.node.status === 'draft'" class="draft">下書き</span>
          <!-- 引退は畳まず、薄くして印を付ける（decisions §28）。隠すとパスが空いているように見え、作り直されるため -->
          <span v-else-if="entry.node.status === 'deprecated'" class="draft">引退</span>
          <span class="kind">{{ kindLabel(entry.node.kind) }}</span>
        </button>
        <button v-else type="button" class="row-item folder" :aria-expanded="isOpen(entry.path)" @click="knowledge.toggle(entry.path)">
          <span class="name">{{ entry.name }}</span>
          <span class="count tnum">{{ entry.descendants }}</span>
        </button>
      </div>

      <template v-if="entry.descendants > 0 && isOpen(entry.path)">
        <PathTree
          v-if="knowledge.levels.has(entry.path)"
          :parent="entry.path"
          :selected-id="selectedId"
          :depth="props.depth + 1"
          @select="(id: string) => emit('select', id)"
        />
        <p v-else class="loading" :style="{ paddingLeft: `calc(${props.depth + 1} * var(--space-3) + var(--size-control-xs))` }">読み込んでいます…</p>
      </template>
    </li>
  </ul>
</template>

<style scoped>
.tree {
  list-style: none;
  margin: 0;
  padding: 0;
}

.line {
  display: flex;
  align-items: center;
}

.twisty,
.twisty-gap {
  flex: none;
  width: var(--size-control-xs);
  height: var(--size-control-xs);
}
.twisty {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--color-muted);
  cursor: pointer;
  font-size: var(--text-2xs);
}
.twisty span {
  transition: transform var(--dur-1) var(--ease-out);
}
.twisty .shut {
  transform: rotate(-90deg);
}

.row-item {
  min-width: 0;
}

/* 共有の複数選択のチェック。押せる幅は行の高さと揃える（指で押すため） */
.pick {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-control-xs);
  height: var(--size-control-xs);
  cursor: pointer;
}
.pick input {
  margin: 0;
  accent-color: var(--color-accent-d);
  cursor: inherit;
}
.pick input:disabled {
  cursor: default;
}

.name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.folder .name {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-muted);
}

.kind,
.draft,
.count {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.retired .name {
  color: var(--color-muted);
}
.draft {
  border: var(--border-hairline) dashed var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}

.loading {
  margin: 0;
  font-size: var(--text-2xs);
  color: var(--color-muted);
}

@media (max-width: 900px) {
  /* ドロワーの中は指で押すので、行を高くする */
  .row-item {
    min-height: var(--size-control-lg);
  }
  .pick {
    width: var(--size-control-lg);
    height: var(--size-control-lg);
  }
}
</style>
