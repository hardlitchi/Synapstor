<script setup lang="ts">
import { computed, ref, watch } from 'vue'

/**
 * デザインの色の 1 項目（decisions §42）。見本 8 色（44px 以上）と HEX の欄、「標準に戻す」。
 *
 * `<input type="color">` は使わない。iOS では全画面の色選択が開いて見本（プレビュー）が隠れ、
 * 選べる値も #rrggbb 以外を混ぜうるため（team/02 §3）。HEX の欄は 16px 以上（iOS が拡大しないように）。
 * 受け取るのは `#rrggbb` だけで、打ちかけの値は親に渡さない（検査の正は shared の designSchema）。
 */

const props = defineProps<{
  label: string
  /** 今の値。undefined は「標準」（tokens.css の色）。 */
  modelValue: string | undefined
  swatches: readonly { name: string; value: string }[]
  /** 標準のときに見せる色の説明（「本文の色に従う」など）。 */
  standardNote?: string
  /** 「なし」を選べる項目（表の縞）。 */
  allowNone?: boolean
  /** 標準に戻せない項目（段落の型の地と文字。decisions §43）。 */
  required?: boolean
}>()

const emit = defineEmits<{ 'update:modelValue': [value: string | undefined] }>()

const HEX = /^#[0-9a-fA-F]{6}$/
const draft = ref(props.modelValue && props.modelValue !== 'none' ? props.modelValue : '')
watch(
  () => props.modelValue,
  (value) => {
    if (value === undefined || value === 'none') draft.value = ''
    else if (value.toLowerCase() !== draft.value.toLowerCase()) draft.value = value
  },
)

const invalid = computed(() => draft.value !== '' && !HEX.test(draft.value))
const id = `color-${Math.random().toString(36).slice(2, 8)}`

function onInput(event: Event): void {
  let value = (event.target as HTMLInputElement).value.trim()
  if (value !== '' && !value.startsWith('#')) value = `#${value}`
  draft.value = value
  if (HEX.test(value)) emit('update:modelValue', value.toLowerCase())
}

function pick(value: string): void {
  draft.value = value === 'none' ? '' : value
  emit('update:modelValue', value)
}

const current = computed(() => props.modelValue?.toLowerCase())
</script>

<template>
  <fieldset class="field">
    <legend class="field-label">
      {{ label }}
      <span class="field-state">{{ modelValue === undefined ? `標準${standardNote ? `（${standardNote}）` : ''}` : modelValue === 'none' ? 'なし' : modelValue }}</span>
    </legend>
    <div class="swatches" role="radiogroup" :aria-label="`${label}の見本`">
      <button
        v-for="swatch in swatches"
        :key="swatch.value"
        type="button"
        class="swatch"
        role="radio"
        :aria-checked="current === swatch.value"
        :title="`${swatch.name} ${swatch.value}`"
        @click="pick(swatch.value)"
      >
        <span class="chip" :style="{ background: swatch.value }" aria-hidden="true" />
        <span class="swatch-name">{{ swatch.name }}</span>
      </button>
      <button v-if="allowNone" type="button" class="swatch" role="radio" :aria-checked="modelValue === 'none'" title="縞なし" @click="pick('none')">
        <span class="chip chip-none" aria-hidden="true" />
        <span class="swatch-name">なし</span>
      </button>
    </div>
    <div class="hex-row">
      <label class="hex-label" :for="id">HEX</label>
      <input
        :id="id"
        class="input hex mono"
        type="text"
        inputmode="text"
        autocapitalize="off"
        autocomplete="off"
        spellcheck="false"
        maxlength="7"
        placeholder="#rrggbb"
        :value="draft"
        :aria-invalid="invalid"
        @input="onInput"
      />
      <button v-if="!required" type="button" class="btn btn-ghost reset" :disabled="modelValue === undefined" @click="emit('update:modelValue', undefined)">標準に戻す</button>
    </div>
    <p v-if="invalid" class="hex-error" role="alert">#rrggbb の形（例: #1f3a5f）で入れてください</p>
  </fieldset>
</template>

<style scoped>
.field {
  margin: 0;
  padding: 0;
  border: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.field-label {
  padding: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
}
.field-state {
  margin-left: var(--space-2);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: normal;
  color: var(--color-muted);
}
.swatches {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(var(--size-tap), 1fr));
  gap: var(--space-1);
  max-width: 420px;
}
.swatch {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  min-width: var(--size-tap);
  min-height: var(--size-tap);
  padding: var(--space-1) 0;
  border: var(--border-hairline) solid transparent;
  border-radius: var(--radius-md);
  background: none;
  cursor: pointer;
  color: var(--color-ink-2);
}
.chip {
  display: block;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: var(--border-hairline) solid var(--color-rule-2);
}
.chip-none {
  background: linear-gradient(135deg, transparent 46%, var(--color-rubric) 46%, var(--color-rubric) 54%, transparent 54%), var(--color-paper);
}
.swatch-name {
  font-size: var(--text-2xs);
  line-height: 1.2;
  white-space: nowrap;
}
/* 選んでいる見本は墨の 2px 枠とチェック。金は UI の選択と承認待ちのためのものなので使わない（team/02 §3） */
.swatch[aria-checked='true'] {
  border: 2px solid var(--color-ink);
}
.swatch[aria-checked='true'] .swatch-name::before {
  content: '✓ ';
}
.hex-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.hex-label {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
/* iOS は 16px 未満の欄に触れると画面を拡大するので、常に 16px 以上 */
.hex {
  width: 9.5em;
  font-size: var(--doc-base);
}
.hex[aria-invalid='true'] {
  border-color: var(--color-rubric);
}
.reset {
  min-height: var(--size-tap);
}
.hex-error {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-rubric);
}
</style>
