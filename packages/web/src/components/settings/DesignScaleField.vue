<script setup lang="ts">
import { computed } from 'vue'

/**
 * デザインの大きさ・行間・余白の 1 項目（decisions §42）。3 つの見本ボタンとスライダー、「標準に戻す」。
 * 保存は数値（範囲は shared の DESIGN_SIZE_RANGE など）で、画面は数字キーボードを出さずに選べる形にする（team/09 §2）。
 * 真ん中の見本は「標準」= 値を持たない（tokens.css の値が効く）。
 */

const props = defineProps<{
  label: string
  modelValue: number | undefined
  /** 見本ボタン。value が undefined のものが「標準」。 */
  presets: readonly { label: string; value: number | undefined }[]
  min: number
  max: number
  step: number
  /** スライダーの値を「標準」のときにどこに置くか（tokens.css の値）。 */
  standard: number
  format: (value: number) => string
}>()

const emit = defineEmits<{ 'update:modelValue': [value: number | undefined] }>()

const id = `scale-${Math.random().toString(36).slice(2, 8)}`
const shown = computed(() => (props.modelValue === undefined ? `標準（${props.format(props.standard)}）` : props.format(props.modelValue)))

function onSlide(event: Event): void {
  const raw = Number((event.target as HTMLInputElement).value)
  // 刻みの誤差（1.9000000000000001 など）を JSON に残さない
  const decimals = String(props.step).split('.')[1]?.length ?? 0
  emit('update:modelValue', Number(raw.toFixed(decimals)))
}
</script>

<template>
  <fieldset class="field">
    <legend class="field-label">
      {{ label }} <span class="field-state">{{ shown }}</span>
    </legend>
    <div class="presets" role="radiogroup" :aria-label="`${label}の見本`">
      <button
        v-for="preset in presets"
        :key="preset.label"
        type="button"
        class="preset"
        role="radio"
        :aria-checked="modelValue === preset.value"
        @click="emit('update:modelValue', preset.value)"
      >
        {{ preset.label }}
      </button>
    </div>
    <div class="slider-row">
      <label class="sr-only" :for="id">{{ label }}（細かく）</label>
      <input :id="id" class="slider" type="range" :min="min" :max="max" :step="step" :value="modelValue ?? standard" @input="onSlide" />
      <button type="button" class="btn btn-ghost reset" :disabled="modelValue === undefined" @click="emit('update:modelValue', undefined)">標準に戻す</button>
    </div>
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
  font-size: var(--text-xs);
  font-weight: normal;
  color: var(--color-muted);
}
.presets {
  display: flex;
  gap: var(--space-1);
  flex-wrap: wrap;
}
.preset {
  min-height: var(--size-tap);
  min-width: 5.5em;
  padding: 0 var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: none;
  font: inherit;
  font-size: var(--text-sm);
  color: var(--color-ink);
  cursor: pointer;
}
.preset[aria-checked='true'] {
  border: 2px solid var(--color-ink);
}
.slider-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.slider {
  flex: 1;
  min-width: 0;
  max-width: 320px;
  min-height: var(--size-tap);
  accent-color: var(--color-ink);
}
.reset {
  min-height: var(--size-tap);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
