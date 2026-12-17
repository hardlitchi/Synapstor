<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import {
  compilePattern,
  findMatches,
  MAX_MATCHES,
  replaceAll,
  replaceMatchAt,
  type SearchMatch,
  type SearchOptions,
} from '@/composables/useRegexSearch'

/**
 * =============================================================================
 * ソース欄の中をさがす・置き換えるパネル
 * =============================================================================
 * 編集中に Ctrl+F / ⌘F で開きます。さがす相手は**ソース欄に見えている
 * Markdown そのもの**です。`**強調**` の `**` も引っかかりますし、置き換えた
 * 結果もそのまま保存されます（解釈を挟みません）。
 *
 * vellum frontend/src/components/editor/FindReplacePanel.vue からコピー（VELLUM.md）。
 * vellum では editorStore と uiStore を直接触っていたが、Synapstor では
 * props / emits に分けた。本文は `source` で受け取り、置き換えた結果は
 * `update:source` で返す（v-model:source で使う）。開け閉めも親が持つ。
 * こうしておくと、編集画面以外（将来の提案の手直しなど）にもそのまま置ける。
 *
 * さがす位置をソース欄に示すために、textarea そのものを受け取っています。
 * 合った範囲を選択状態にするのがいちばん確かで、ハイライト用の要素を
 * 重ねるより文字のずれが起きません。
 */

const props = withDefaults(
  defineProps<{
    /** さがす相手の Markdown。 */
    source: string
    /** ソース欄の textarea。まだ描かれていなければ null。 */
    textarea: HTMLTextAreaElement | null
    /** パネルを開いているか。開いた瞬間にさがす欄へ触れるために受け取る。 */
    open: boolean
    /** 最初に入れておく言葉（横断検索から来たときなど）。 */
    seed?: string
  }>(),
  { seed: '' },
)

const emit = defineEmits<{
  /** 置き換えた後の本文。 */
  'update:source': [value: string]
  close: []
  /** 打った言葉のまま、ナレッジ全体をさがしたい。 */
  widen: [pattern: string]
}>()

/** さがす言葉。 */
const pattern = ref(props.seed)

/** 置き換える言葉。 */
const replacement = ref('')

/** 置き換えの欄を出しているか。さがすだけのときは畳んでおきます。 */
const replaceOpen = ref(false)

/** どうさがすか。 */
const options = ref<SearchOptions>({ regex: true, caseSensitive: false, wholeWord: false })

/** いま示している、合ったところの番号（0 から数えます）。 */
const index = ref(0)

/** さがす欄そのもの（開いたときに触れるようにします）。 */
const patternInput = ref<HTMLInputElement | null>(null)

/** 組み立てた正規表現と、読めなかったときの理由。 */
const compiled = computed(() => compilePattern(pattern.value, options.value))

/** 合ったところ。 */
const matches = computed<SearchMatch[]>(() => {
  const re = compiled.value.re
  if (!re) return []
  return findMatches(props.source, re)
})

/** 「3 / 12」のような、いまの位置の表示。 */
const position = computed(() => {
  if (!pattern.value) return ''
  if (matches.value.length === 0) return '0 件'
  return `${index.value + 1} / ${matches.value.length}${matches.value.length >= MAX_MATCHES ? '+' : ''}`
})

/** 打つたびに位置がずれるので、範囲に収め直します。 */
watch(matches, (list) => {
  if (index.value >= list.length) index.value = 0
})

// 開いたら、すぐ打ち始められるようにします
watch(
  () => props.open,
  async (open) => {
    if (!open) return
    await nextTick()
    patternInput.value?.focus()
    patternInput.value?.select()
  },
  { immediate: true },
)

/**
 * 合ったところをソース欄で示します。
 *
 * `blur()` を挟んでから `focus()` し直しているのは、選択した範囲が
 * 見えていない位置にあるときに、そこまで送ってもらうためです。
 */
function reveal(match: SearchMatch | undefined): void {
  const el = props.textarea
  if (!el || !match) return

  el.blur()
  el.setSelectionRange(match.start, match.end)
  el.focus()
}

/** 次に合ったところへ送ります。最後まで行ったら先頭に戻ります。 */
function goNext(): void {
  if (matches.value.length === 0) return
  index.value = (index.value + 1) % matches.value.length
  reveal(matches.value[index.value])
}

/** 前に合ったところへ戻ります。 */
function goPrev(): void {
  if (matches.value.length === 0) return
  index.value = (index.value - 1 + matches.value.length) % matches.value.length
  reveal(matches.value[index.value])
}

/** いま示しているところだけを置き換えます。 */
function replaceCurrent(): void {
  const re = compiled.value.re
  const target = matches.value[index.value]
  if (!re || !target) return

  emit('update:source', replaceMatchAt(props.source, re, replacement.value, index.value, options.value))

  // 置き換えたぶん 1 つ減るので、番号はそのままで次のところを指します
  void nextTick(() => reveal(matches.value[index.value]))
}

/** 合ったところをすべて置き換えます（元に戻すは 1 手で効きます）。 */
function replaceEverywhere(): void {
  const re = compiled.value.re
  if (!re || matches.value.length === 0) return

  emit('update:source', replaceAll(props.source, re, replacement.value, options.value))
  index.value = 0
}

/** 打った言葉のまま、ナレッジ全体をさがしに行きます。 */
function widenToVault(): void {
  emit('widen', pattern.value)
}

/** パネルを閉じます。 */
function close(): void {
  emit('close')
  props.textarea?.focus()
}

/** さがす欄でのキー操作（Enter で次へ、Shift+Enter で前へ）。 */
function onPatternKey(event: KeyboardEvent): void {
  if (event.key !== 'Enter') return
  event.preventDefault()
  if (event.shiftKey) goPrev()
  else goNext()
}
</script>

<template>
  <div class="panel" @keydown.esc.stop="close">
    <div class="line">
      <input
        ref="patternInput"
        v-model="pattern"
        class="input field"
        type="text"
        placeholder="さがす言葉（正規表現）"
        spellcheck="false"
        @keydown="onPatternKey"
      />

      <div class="toggles">
        <button
          type="button"
          class="toggle-chip"
          :class="{ on: options.regex }"
          title="正規表現として読む。切ると、打った文字をそのままさがします"
          @click="options.regex = !options.regex"
        >
          .*
        </button>
        <button
          type="button"
          class="toggle-chip"
          :class="{ on: options.caseSensitive }"
          title="大文字と小文字を区別する"
          @click="options.caseSensitive = !options.caseSensitive"
        >
          Aa
        </button>
        <button
          type="button"
          class="toggle-chip"
          :class="{ on: options.wholeWord }"
          title="語の切れ目でだけ合わせる（英数字向け。和文には効きません）"
          @click="options.wholeWord = !options.wholeWord"
        >
          ab|
        </button>
      </div>

      <span class="tnum count">{{ position }}</span>

      <button
        type="button"
        class="btn btn-ghost step"
        title="前へ（Shift+Enter）"
        :disabled="matches.length === 0"
        @click="goPrev"
      >
        ↑
      </button>
      <button
        type="button"
        class="btn btn-ghost step"
        title="次へ（Enter）"
        :disabled="matches.length === 0"
        @click="goNext"
      >
        ↓
      </button>

      <button
        type="button"
        class="btn btn-ghost step"
        :title="replaceOpen ? '置き換えの欄を畳む' : '置き換えの欄を出す'"
        @click="replaceOpen = !replaceOpen"
      >
        {{ replaceOpen ? '⌃' : '⌄' }}
      </button>

      <button type="button" class="btn btn-ghost step" title="閉じる（Esc）" @click="close">
        ×
      </button>
    </div>

    <div v-if="replaceOpen" class="line">
      <input
        v-model="replacement"
        class="input field"
        type="text"
        placeholder="置き換える言葉（$1 で ( ) の中を差し込めます）"
        spellcheck="false"
      />
      <button
        type="button"
        class="btn btn-secondary act"
        :disabled="matches.length === 0"
        @click="replaceCurrent"
      >
        置き換える
      </button>
      <button
        type="button"
        class="btn btn-secondary act"
        :disabled="matches.length === 0"
        @click="replaceEverywhere"
      >
        すべて置き換える
      </button>
    </div>

    <p v-if="compiled.error" class="error">{{ compiled.error }}</p>

    <p v-else class="hint">
      ソースの Markdown をそのままさがします。
      <button type="button" class="widen" @click="widenToVault">ナレッジ全体をさがす</button>
    </p>
  </div>
</template>

<style scoped>
/**
 * ソース欄の上に載る帯です。机の面（--color-desk-2）より一段明るくして、
 * 「文書の上に置かれた道具」に見せています。
 */
.panel {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
  padding: var(--space-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk);
  box-shadow: var(--shadow-sm);
}

.line {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.field {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  padding: var(--space-1) var(--space-2);
  min-height: var(--size-control-sm);
}

.toggles {
  display: flex;
  gap: var(--space-1);
  flex: none;
}

.count {
  flex: none;
  min-width: var(--size-field);
  font-size: var(--text-2xs);
  color: var(--color-muted);
  text-align: right;
}

.step {
  flex: none;
  min-width: var(--size-control-xs);
  min-height: var(--size-control-xs);
  padding: 0 var(--space-1);
  font-size: var(--text-xs);
}

.act {
  flex: none;
  padding: var(--space-1) var(--space-2);
  font-size: var(--text-xs);
  min-height: var(--size-control-sm);
}

/** 読めない正規表現の知らせ。朱は注意書きのための色です（design.md）。 */
.error {
  font-size: var(--text-2xs);
  line-height: 1.7;
  color: var(--color-rubric);
}

.hint {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  font-size: var(--text-2xs);
  line-height: 1.7;
  color: var(--color-muted);
}

/** 文字だけのボタン。金の文字で、枠は付けません（design.md のボタンの声）。 */
.widen {
  font-family: var(--font-ui);
  font-size: var(--text-2xs);
  cursor: pointer;
  border: 0;
  background: transparent;
  color: var(--color-accent-d);
  padding: 0;
  text-decoration: underline;
  text-underline-offset: 2px;
}

@media (max-width: 720px) {
  /* 狭いときは、さがす欄を 1 行使い切ります */
  .line {
    flex-wrap: wrap;
  }
  .field {
    flex: 1 0 100%;
  }
}
</style>
