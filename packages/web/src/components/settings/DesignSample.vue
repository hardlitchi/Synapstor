<script setup lang="ts">
import type { Design } from '@synapstor/shared'
import { designToCssVars } from '@synapstor/shared'
import { computed } from 'vue'

import RenderedMarkdown from '@/components/render/RenderedMarkdown.vue'
import { paperVars } from '@/render/design'
import { blockStyleSampleMarkdown, DESIGN_SAMPLE_MARKDOWN } from '@/render/designForm'

/**
 * デザインの見本（段落・見出し・リンク・表）。ノードの本文と同じ RenderedMarkdown と .sheet で描くので、
 * 見本で見えたとおりにノードでも見える。値は designToCssVars を通したものだけを置く（検査に通らなければ標準）。
 */
const props = defineProps<{
  design: Design
  /** このデザインの型（decisions §43）を見本の後ろに 1 つずつ描く。重ねた design で描くので、見えたとおりにノードでも見える。 */
  stylesOf?: Design
}>()

const vars = computed(() => designToCssVars(props.design))
const body = computed(() => DESIGN_SAMPLE_MARKDOWN + (props.stylesOf ? blockStyleSampleMarkdown(props.stylesOf) : ''))
</script>

<template>
  <div class="sheet sample" :style="paperVars(vars)">
    <RenderedMarkdown :body="body" :design-vars="vars" :design="design" />
  </div>
</template>

<style scoped>
.sample {
  padding: var(--space-6) var(--space-6) var(--space-4);
  border-radius: var(--radius-md);
}
@media (max-width: 720px) {
  .sample {
    padding: var(--space-4);
  }
}
</style>
