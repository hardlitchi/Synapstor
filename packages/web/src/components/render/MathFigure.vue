<script setup lang="ts">
import { computed } from 'vue'

import { useKatex } from '@/composables/useKatex'

/**
 * 数式を組んで表示する部品。
 * vellum frontend/src/components/editor/MathFigure.vue からコピー（VELLUM.md）。
 * rendered.html は useKatex の中で DOMPurify を通してある。
 *
 * TeX の原文を受け取り、KaTeX で組み直して出します。
 * 独立した数式ブロック（`$$ … $$` / ```math）は `display` を立てて呼びます。
 *
 * KaTeX が読み込まれるまでは TeX の原文をそのまま出します。
 * 「読み込み中」と書いて中身を隠すより、原文が見えているほうが読み手には親切で、
 * 組み上がった瞬間に同じ位置で数式に変わります。
 */

const props = withDefaults(
  defineProps<{
    /** TeX の原文 */
    code: string
    /** 独立した数式ブロックとして組むか（false なら文中の数式） */
    display?: boolean
  }>(),
  { display: true },
)

const { ready, renderMath } = useKatex()

/** 組み上がった数式の HTML。KaTeX の読み込み前は空です。 */
const rendered = computed(() => renderMath(props.code.trim(), props.display))
</script>

<template>
  <!--
    段落の中（<p>）にも置けるよう、外枠は必ず <span> にしています。
    <div> にすると、文中の数式で段落が途中で閉じてしまいます。
  -->
  <span class="math" :class="display ? 'math-display' : 'math-inline'">
    <span v-if="rendered.html" v-html="rendered.html" />
    <!-- KaTeX が例外を返した式（閉じ括弧の不足など）。原文を出して直せるようにします -->
    <code v-else-if="ready" class="math-error" :title="rendered.error">{{ code.trim() }}</code>
    <code v-else class="math-source">{{ code.trim() }}</code>
  </span>
</template>

<style scoped>
/*
 * 独立した数式は、行に対して中央に置きます。
 * 長い式は折り返せないので、はみ出したぶんはこの箱の中だけで横に送ります
 * （本文の段組みを崩さないため）。
 */
.math-display {
  display: block;
  margin: var(--space-4) 0;
  text-align: center;
  overflow-x: auto;
  overflow-y: hidden;
}

.math-inline {
  display: inline;
}

.math-source,
.math-error {
  font-family: var(--font-mono);
  font-size: var(--doc-sm);
}

.math-error {
  color: var(--color-rubric);
}
</style>
