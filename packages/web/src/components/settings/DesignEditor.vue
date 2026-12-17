<script setup lang="ts">
import { DESIGN_BODY_FONTS, DESIGN_HEADING_FONTS, DESIGN_LEADING_RANGE, DESIGN_SIZE_RANGE, DESIGN_TABLE_PADDINGS, type Design } from '@synapstor/shared'
import { computed } from 'vue'

import { DESIGN_BODY_FONT_LABELS, DESIGN_HEADING_FONT_LABELS, DESIGN_PADDING_LABELS } from '@/composables/useFormat'
import { getDesignField, INK_SWATCHES, PAPER_SWATCHES, RULE_SWATCHES, setDesignField, type DesignGroup } from '@/render/designForm'
import DesignColorField from './DesignColorField.vue'
import DesignScaleField from './DesignScaleField.vue'

/**
 * デザインの項目（decisions §42 の v1: 本文・見出し・表・リンク）。v-model でデザインの写しを受け渡すだけで、
 * 保存・検査の表示は親（DesignEditView）が持つ。項目ごとに「標準に戻す」があり、標準は値を持たないこと（tokens.css が効く）。
 */
const props = defineProps<{ modelValue: Design }>()
const emit = defineEmits<{ 'update:modelValue': [value: Design] }>()

function field<T>(group: DesignGroup, key: string): T | undefined {
  return getDesignField(props.modelValue, group, key) as T | undefined
}
function set(group: DesignGroup, key: string, value: unknown): void {
  emit('update:modelValue', setDesignField(props.modelValue, group, key, value))
}

/** 書体の見本は、その書体そのもので書く（名前だけでは違いが分からないため）。 */
const FONT_STACK = { default: 'var(--font-body)', body: 'inherit', mincho: 'var(--font-display)', gothic: 'var(--font-ui)' } as const

/** 余白は列挙なので、スライダーは 0〜2 の位置で受けて名前に直す。 */
const paddingIndex = computed(() => {
  const value = field<string>('table', 'padding')
  return value === undefined ? undefined : DESIGN_TABLE_PADDINGS.indexOf(value as (typeof DESIGN_TABLE_PADDINGS)[number])
})
function setPadding(index: number | undefined): void {
  set('table', 'padding', index === undefined ? undefined : DESIGN_TABLE_PADDINGS[Math.round(index)])
}
</script>

<template>
  <div class="editor">
    <details class="group" open>
      <summary class="group-title">本文</summary>
      <fieldset class="field">
        <legend class="field-label">書体</legend>
        <div class="choices" role="radiogroup" aria-label="本文の書体">
          <button
            v-for="font in DESIGN_BODY_FONTS"
            :key="font"
            type="button"
            class="choice"
            role="radio"
            :aria-checked="(field<string>('body', 'font') ?? 'default') === font"
            :style="{ fontFamily: FONT_STACK[font] }"
            @click="set('body', 'font', font === 'default' ? undefined : font)"
          >
            {{ DESIGN_BODY_FONT_LABELS[font] }}
          </button>
        </div>
      </fieldset>
      <DesignScaleField
        label="大きさ"
        :model-value="field<number>('body', 'size')"
        :presets="[{ label: '小さめ', value: 15 }, { label: '標準', value: undefined }, { label: '大きめ', value: 19 }]"
        :min="DESIGN_SIZE_RANGE.min"
        :max="DESIGN_SIZE_RANGE.max"
        :step="1"
        :standard="16.5"
        :format="(v) => `${v}px`"
        @update:model-value="set('body', 'size', $event)"
      />
      <DesignScaleField
        label="行間"
        :model-value="field<number>('body', 'leading')"
        :presets="[{ label: '詰める', value: 1.6 }, { label: '標準', value: undefined }, { label: 'ゆったり', value: 2.2 }]"
        :min="DESIGN_LEADING_RANGE.min"
        :max="DESIGN_LEADING_RANGE.max"
        :step="0.05"
        :standard="1.9"
        :format="(v) => v.toFixed(2).replace(/0$/, '')"
        @update:model-value="set('body', 'leading', $event)"
      />
      <DesignColorField label="文字の色" :model-value="field<string>('body', 'color')" :swatches="INK_SWATCHES" standard-note="墨" @update:model-value="set('body', 'color', $event)" />
      <DesignColorField label="紙の色" :model-value="field<string>('body', 'paper')" :swatches="PAPER_SWATCHES" standard-note="生成り" @update:model-value="set('body', 'paper', $event)" />
    </details>

    <details class="group" open>
      <summary class="group-title">見出し</summary>
      <fieldset class="field">
        <legend class="field-label">書体</legend>
        <div class="choices" role="radiogroup" aria-label="見出しの書体">
          <button
            v-for="font in DESIGN_HEADING_FONTS"
            :key="font"
            type="button"
            class="choice"
            role="radio"
            :aria-checked="(field<string>('heading', 'font') ?? 'body') === font"
            :style="{ fontFamily: FONT_STACK[font] }"
            @click="set('heading', 'font', font === 'body' ? undefined : font)"
          >
            {{ DESIGN_HEADING_FONT_LABELS[font] }}
          </button>
        </div>
      </fieldset>
      <DesignColorField label="色" :model-value="field<string>('heading', 'color')" :swatches="INK_SWATCHES" standard-note="本文の文字の色" @update:model-value="set('heading', 'color', $event)" />
    </details>

    <details class="group" open>
      <summary class="group-title">表</summary>
      <DesignColorField label="見出し行の背景" :model-value="field<string>('table', 'headBg')" :swatches="PAPER_SWATCHES" standard-note="紙と同じ" @update:model-value="set('table', 'headBg', $event)" />
      <DesignColorField label="見出し行の文字の色" :model-value="field<string>('table', 'headColor')" :swatches="INK_SWATCHES" standard-note="本文の文字の色" @update:model-value="set('table', 'headColor', $event)" />
      <DesignColorField label="縞" :model-value="field<string>('table', 'stripe')" :swatches="PAPER_SWATCHES" standard-note="なし" allow-none @update:model-value="set('table', 'stripe', $event)" />
      <DesignColorField label="罫線の色" :model-value="field<string>('table', 'rule')" :swatches="RULE_SWATCHES" standard-note="淡い灰" @update:model-value="set('table', 'rule', $event)" />
      <DesignScaleField
        label="セルの余白"
        :model-value="paddingIndex"
        :presets="[{ label: DESIGN_PADDING_LABELS.compact, value: 0 }, { label: DESIGN_PADDING_LABELS.normal, value: 1 }, { label: DESIGN_PADDING_LABELS.roomy, value: 2 }]"
        :min="0"
        :max="2"
        :step="1"
        :standard="1"
        :format="(v) => DESIGN_PADDING_LABELS[DESIGN_TABLE_PADDINGS[Math.round(v)] ?? 'normal']"
        @update:model-value="setPadding"
      />
    </details>

    <details class="group" open>
      <summary class="group-title">リンク</summary>
      <DesignColorField label="色" :model-value="field<string>('link', 'color')" :swatches="INK_SWATCHES" standard-note="本文の文字の色" @update:model-value="set('link', 'color', $event)" />
      <p class="note">下線は変えられません（リンクを本文に紛れさせないため）。</p>
    </details>
  </div>
</template>

<style scoped>
.editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.group {
  border-top: var(--border-hairline) solid var(--color-rule);
  padding-top: var(--space-2);
}
/* details の中は flex にならないブラウザがあるので、間は margin で空ける */
.group > :not(summary) {
  margin-top: var(--space-4);
}
.group-title {
  min-height: var(--size-tap);
  display: flex;
  align-items: center;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  cursor: pointer;
}
.field {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.field-label {
  padding: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
}
.choices {
  display: flex;
  gap: var(--space-1);
  flex-wrap: wrap;
}
.choice {
  min-height: var(--size-tap);
  min-width: 6em;
  padding: 0 var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: none;
  font-size: var(--doc-base);
  color: var(--color-ink);
  cursor: pointer;
}
.choice[aria-checked='true'] {
  border: 2px solid var(--color-ink);
}
.note {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
</style>
