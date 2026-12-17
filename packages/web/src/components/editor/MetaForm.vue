<script setup lang="ts">
import { LIMITS } from '@synapstor/shared'
import { useId } from 'vue'

import type { MetaFields } from './metaFields'

/** 上限は shared の LIMITS が正本（サーバーの検証と同じ数字を見る）。 */
const LIMITS_UI = LIMITS

/**
 * 編集画面のメタデータ欄（表題・要約・タグ・状態）。
 *
 * 要約（tldr）を本文の真上に置くのは、本文を変えたら要約も見直す、という
 * 流れを目で追えるようにするため。サーバーは本文が変わって要約が前のままなら
 * TLDR_STALE で止める（据え置くなら「要約はこのままでよい」を選ぶ）。
 */


const model = defineModel<MetaFields>({ required: true })

defineProps<{
  /** 本文を変えたのに要約が前のまま。 */
  tldrStale: boolean
  /** リポジトリの欄を出すか（project / app だけが持つ）。 */
  showRepos?: boolean
}>()

const ack = defineModel<boolean>('ack', { default: false })

/**
 * 要約の欄だけは label で包まずに for で結ぶ。中に「要約はこのままでよい」の checkbox の
 * label を持つので、包むと label の入れ子になり（HTML として不正）、要約の欄の名前に
 * checkbox の文言が混ざって、支援技術でも自動テストでも見分けられなくなるため。
 */
const tldrId = useId()

function update<K extends keyof MetaFields>(key: K, value: MetaFields[K]): void {
  model.value = { ...model.value, [key]: value }
}
</script>

<template>
  <div class="meta-form">
    <label class="field title">
      <span class="label">表題</span>
      <input class="input" :value="model.title" :maxlength="LIMITS_UI.titleMaxChars" @input="update('title', ($event.target as HTMLInputElement).value)" />
    </label>

    <label class="field status">
      <span class="label">状態</span>
      <select class="input" :value="model.status" @change="update('status', ($event.target as HTMLSelectElement).value as MetaFields['status'])">
        <option value="draft">下書き</option>
        <option value="active">公開</option>
        <option value="deprecated">引退</option>
      </select>
    </label>

    <div class="field tldr">
      <span class="label">
        <label :for="tldrId">要約（tldr）</label>
        <span class="count tnum" :class="{ over: model.tldr.length > LIMITS_UI.tldrMaxChars }">{{ model.tldr.length }} / {{ LIMITS_UI.tldrMaxChars }}</span>
      </span>
      <textarea
        :id="tldrId"
        class="input"
        rows="2"
        :value="model.tldr"
        :aria-invalid="model.tldr.length > LIMITS_UI.tldrMaxChars || (tldrStale && !ack)"
        placeholder="エージェントが「本文を読むべきか」を決める材料になります"
        @input="update('tldr', ($event.target as HTMLTextAreaElement).value)"
      />
      <span v-if="tldrStale" class="stale">
        本文を変えましたが、要約が前のままです。
        <label class="ack"><input v-model="ack" type="checkbox" /> 要約はこのままでよい</label>
      </span>
    </div>

    <label class="field tags">
      <span class="label">タグ（空白かカンマ区切り）</span>
      <input class="input mono" :value="model.tags" placeholder="domain:auth phase:1" @input="update('tags', ($event.target as HTMLInputElement).value)" />
    </label>

    <label v-if="showRepos" class="field repos">
      <span class="label">リポジトリ（1 行に 1 つ）</span>
      <textarea
        class="input mono"
        rows="2"
        :value="model.repos"
        placeholder="https://github.com/owner/repo"
        @input="update('repos', ($event.target as HTMLTextAreaElement).value)"
      />
      <span class="hint">エージェントが作業の報告で送る git の remote を、このプロジェクトに結び付けます。ssh・https のどちらの書きかたでも同じリポジトリとして扱います。</span>
    </label>
  </div>
</template>

<style scoped>
.meta-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--size-field-lg);
  gap: var(--space-3) var(--space-4);
}
.tldr,
.tags,
.repos {
  grid-column: 1 / -1;
}
.hint {
  font-size: var(--text-xs);
  color: var(--color-muted);
}

.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}
.label {
  display: flex;
  justify-content: space-between;
  font-size: var(--text-xs);
  font-weight: var(--weight-ui-label);
  color: var(--color-ink-2);
}
.count {
  font-weight: var(--weight-body);
  color: var(--color-muted);
}
.count.over {
  color: var(--color-rubric);
}
textarea.input {
  min-height: 0;
}
.mono {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}

.stale {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-rubric);
}
.ack {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--color-ink-2);
  cursor: pointer;
}
.ack input {
  accent-color: var(--color-accent-d);
}

@media (max-width: 720px) {
  .meta-form {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
