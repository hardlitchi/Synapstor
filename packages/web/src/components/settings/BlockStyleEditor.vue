<script setup lang="ts">
import { DESIGN_BLOCK_STYLES_MAX, DESIGN_BLOCK_STYLE_LABEL_MAX, DESIGN_TABLE_PADDINGS, type BlockStyle, type Design } from '@synapstor/shared'
import { computed, ref } from 'vue'

import { DESIGN_PADDING_LABELS } from '@/composables/useFormat'
import {
  addBlockStyle,
  addSampleBlockStyles,
  blockStyleNameFromLabel,
  INK_SWATCHES,
  PAPER_SWATCHES,
  removeBlockStyle,
  renameBlockStyle,
  RULE_SWATCHES,
  setBlockStyleField,
} from '@/render/designForm'
import DesignColorField from './DesignColorField.vue'
import DesignScaleField from './DesignScaleField.vue'

/**
 * 表と段落の型（decisions §43）の編集。v-model でデザインの写しを受け渡すだけで、保存と検査の表示は親（DesignEditView）。
 * 名前（本文の印に書く名前）は表示名から自動で振り、保存済みの型の名前は変えない（本文の印が外れるため）。
 * 段落の型は地と文字だけ（罫は付けない）。
 */
const props = defineProps<{
  modelValue: Design
  /** 保存済みの型の名前。これらは表示名を変えても名前を付け替えない。 */
  savedNames: readonly string[]
}>()
const emit = defineEmits<{ 'update:modelValue': [value: Design]; added: [count: number] }>()

const styles = computed(() => Object.entries(props.modelValue.blockStyles ?? {}) as Array<[string, BlockStyle]>)
const full = computed(() => styles.value.length >= DESIGN_BLOCK_STYLES_MAX)
/** 開いている型。足した型はその場で開く（どこに足されたか分かるように）。 */
const openName = ref<string | null>(null)
const message = ref('')

function update(next: Design): void {
  emit('update:modelValue', next)
}

function add(kind: 'table' | 'paragraph'): void {
  const result = addBlockStyle(props.modelValue, kind)
  if (!result) return
  openName.value = result.name
  message.value = ''
  update(result.design)
}

function addSamples(): void {
  const result = addSampleBlockStyles(props.modelValue)
  message.value = result.added > 0 ? `見本の型を ${result.added} 個足しました` : full.value ? `型は ${DESIGN_BLOCK_STYLES_MAX} 個までです` : '見本の型はもう全部あります'
  if (result.added > 0) update(result.design)
}

function setLabel(name: string, label: string): void {
  let next = setBlockStyleField(props.modelValue, name, 'label', label.slice(0, DESIGN_BLOCK_STYLE_LABEL_MAX))
  if (!props.savedNames.includes(name)) {
    const style = next.blockStyles![name]!
    const taken = new Set(Object.keys(next.blockStyles ?? {}).filter((key) => key !== name))
    const renamed = blockStyleNameFromLabel(label, style.kind, taken)
    if (renamed !== name) {
      next = renameBlockStyle(next, name, renamed)
      if (openName.value === name) openName.value = renamed
    }
  }
  update(next)
}

function set(name: string, key: string, value: unknown): void {
  update(setBlockStyleField(props.modelValue, name, key, value))
}

function remove(name: string, label: string): void {
  const used = props.savedNames.includes(name)
  if (used && !window.confirm(`型「${label}」を消しますか？ 本文に <!-- style: ${name} --> と書いた表・段落は標準の見た目に戻ります。`)) return
  update(removeBlockStyle(props.modelValue, name))
}

function field<T>(style: BlockStyle, key: string): T | undefined {
  return (style as Record<string, unknown>)[key] as T | undefined
}

function paddingIndex(style: BlockStyle): number | undefined {
  const value = field<string>(style, 'padding')
  return value === undefined ? undefined : DESIGN_TABLE_PADDINGS.indexOf(value as (typeof DESIGN_TABLE_PADDINGS)[number])
}

/** 一覧の見本の色（値はスキーマを通った #rrggbb だけ）。 */
function chipStyle(style: BlockStyle): Record<string, string> {
  const head = field<string>(style, 'headBg')
  const bg = style.bg ?? (field<string>(style, 'stripe') !== 'none' ? field<string>(style, 'stripe') : undefined)
  return { ...(bg ? { background: bg } : {}), ...(head ? { borderTopColor: head } : {}) }
}
</script>

<template>
  <section id="h-block-styles" class="block-styles" aria-labelledby="h-block-styles-title">
    <h2 id="h-block-styles-title" class="title">表と段落の型</h2>
    <p class="note">
      本文の表か段落の真上の行に <code>&lt;!-- style: 名前 --&gt;</code> を書くと、その表・段落だけに型の見た目が当たります。
      編集画面のプレビューの「この表の見た目」からも選べます（印は GitHub やミラーでは見えません）。
    </p>
    <div class="actions">
      <button type="button" class="btn btn-secondary" :disabled="full" @click="add('table')">表の型を足す</button>
      <button type="button" class="btn btn-secondary" :disabled="full" @click="add('paragraph')">段落の型を足す</button>
      <button type="button" class="btn btn-ghost" @click="addSamples">見本の型を足す</button>
      <span class="count tnum">{{ styles.length }} / {{ DESIGN_BLOCK_STYLES_MAX }}</span>
    </div>
    <p v-if="message" class="note" role="status">{{ message }}</p>
    <p v-if="styles.length === 0" class="note">まだ型はありません。「見本の型を足す」で、報告書の表・注意の段落など 6 つを入れられます。</p>

    <details v-for="[name, style] in styles" :key="name" class="style" :open="openName === name">
      <summary class="style-head">
        <span class="chip" :class="`chip-${style.kind}`" :style="chipStyle(style)" aria-hidden="true" />
        <span class="style-label">{{ style.label || '（表示名なし）' }}</span>
        <span class="kind">{{ style.kind === 'table' ? '表' : '段落' }}</span>
        <code class="style-name">{{ name }}</code>
      </summary>
      <div class="style-body">
        <label class="label-field">
          <span class="field-label">表示名</span>
          <input class="input" type="text" :maxlength="DESIGN_BLOCK_STYLE_LABEL_MAX" :value="style.label" placeholder="例: 報告書" @input="setLabel(name, ($event.target as HTMLInputElement).value)" />
        </label>
        <p class="mark">本文に書く印: <code>&lt;!-- style: {{ name }} --&gt;</code><template v-if="!savedNames.includes(name)">（表示名から自動で付けます）</template></p>
        <template v-if="style.kind === 'table'">
          <DesignColorField label="見出し行の背景" :model-value="field<string>(style, 'headBg')" :swatches="PAPER_SWATCHES" standard-note="デザインの表と同じ" @update:model-value="set(name, 'headBg', $event)" />
          <DesignColorField label="見出し行の文字の色" :model-value="field<string>(style, 'headColor')" :swatches="INK_SWATCHES" standard-note="デザインの表と同じ" @update:model-value="set(name, 'headColor', $event)" />
          <DesignColorField label="表の地" :model-value="style.bg" :swatches="PAPER_SWATCHES" standard-note="紙と同じ" @update:model-value="set(name, 'bg', $event)" />
          <DesignColorField label="表の文字の色" :model-value="style.color" :swatches="INK_SWATCHES" standard-note="本文の文字の色" @update:model-value="set(name, 'color', $event)" />
          <DesignColorField label="縞" :model-value="field<string>(style, 'stripe')" :swatches="PAPER_SWATCHES" standard-note="デザインの表と同じ" allow-none @update:model-value="set(name, 'stripe', $event)" />
          <DesignColorField label="罫線の色" :model-value="field<string>(style, 'rule')" :swatches="RULE_SWATCHES" standard-note="デザインの表と同じ" @update:model-value="set(name, 'rule', $event)" />
          <DesignScaleField
            label="セルの余白"
            :model-value="paddingIndex(style)"
            :presets="[{ label: DESIGN_PADDING_LABELS.compact, value: 0 }, { label: DESIGN_PADDING_LABELS.normal, value: 1 }, { label: DESIGN_PADDING_LABELS.roomy, value: 2 }]"
            :min="0"
            :max="2"
            :step="1"
            :standard="1"
            :format="(v) => DESIGN_PADDING_LABELS[DESIGN_TABLE_PADDINGS[Math.round(v)] ?? 'normal']"
            @update:model-value="set(name, 'padding', $event === undefined ? undefined : DESIGN_TABLE_PADDINGS[Math.round($event)])"
          />
          <p class="note">表の地を決めると、見出し行と縞もこの型の中で決まります（デザインの表の色を重ねません）。</p>
        </template>
        <template v-else>
          <DesignColorField label="段落の地" :model-value="style.bg" :swatches="PAPER_SWATCHES" required @update:model-value="set(name, 'bg', $event)" />
          <DesignColorField label="段落の文字の色" :model-value="style.color" :swatches="INK_SWATCHES" required @update:model-value="set(name, 'color', $event)" />
          <p class="note">段落の型に罫線は付けられません（注意書きの枠や画面の部品と見分けがつかなくなるため）。</p>
        </template>
        <button type="button" class="btn btn-ghost remove" @click="remove(name, style.label)">この型を消す</button>
      </div>
    </details>
  </section>
</template>

<style scoped>
.block-styles {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-6);
  padding-top: var(--space-2);
  border-top: var(--border-hairline) solid var(--color-rule);
}
.title {
  margin: 0;
  min-height: var(--size-tap);
  display: flex;
  align-items: center;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.note {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.note code,
.mark code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.actions .btn,
.remove {
  min-height: var(--size-tap);
}
.count {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.style {
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
}
.style-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--size-tap);
  padding: 0 var(--space-3);
  cursor: pointer;
}
.chip {
  flex: none;
  width: 28px;
  height: 20px;
  border: var(--border-hairline) solid var(--color-rule-2);
  border-top: 5px solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  background: var(--color-paper);
}
.chip-paragraph {
  border-top-width: var(--border-hairline);
}
.style-label {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
  overflow-wrap: anywhere;
}
.kind {
  font-size: var(--text-2xs);
  padding: 0 var(--space-1);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  color: var(--color-ink-2);
}
.style-name {
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.style-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-2) var(--space-3) var(--space-3);
}
.label-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  max-width: 420px;
}
.field-label {
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
}
.mark {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  overflow-wrap: anywhere;
}
.remove {
  align-self: flex-start;
  color: var(--color-rubric);
}
/* iOS は 16px 未満の欄に触れると画面を拡大する */
@media (max-width: 720px) {
  .input {
    font-size: var(--doc-base);
  }
}
</style>
