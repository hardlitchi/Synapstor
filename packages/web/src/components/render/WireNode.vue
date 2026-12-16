<script setup lang="ts">
import type { WireNode } from '@synapstor/markdown-core'
import { computed } from 'vue'

import { checkGlyph, fieldText, gridCols, labelAsHeading, roleOf, tableShape } from '@/render/wireframe'

/**
 * ワイヤーフレームの部品 1 つ（子があれば自分を入れ子にして描く）。
 *
 * 書き手（エージェント）の文字は {{ }} の補間だけで出し、v-html・href・src・style を使わない。
 * 見た目は roleOf が決めた種類と、決まった旗（primary など）の class だけで変える。
 * 部品は押せない絵なので、button も input も本物の要素にしない（親の WireframeFigure が inert にする）。
 * 入れ子は parser が深さ 12 で止めているので、再帰はそこまで。
 */

const props = defineProps<{ node: WireNode }>()

const role = computed(() => roleOf(props.node))
const flags = computed(() => props.node.flags.map((flag) => `is-${flag}`))
const field = computed(() => fieldText(props.node))
const table = computed(() => (role.value === 'table' ? tableShape(props.node.children) : null))
const cols = computed(() => gridCols(props.node.attrs.cols))
const heading = computed(() => labelAsHeading(role.value) && props.node.label !== '')
</script>

<template>
  <!-- 画面 -->
  <div v-if="role === 'screen'" class="wf-screen">
    <div v-if="node.label" class="wf-screen-title">{{ node.label }}</div>
    <div class="wf-stack wf-screen-body">
      <WireNode v-for="(child, i) in node.children" :key="i" :node="child" />
    </div>
  </div>

  <!-- ヘッダ・フッタ・ナビ: 横に並べる帯。ラベルは帯の名前 -->
  <div v-else-if="role === 'bar'" class="wf-bar" :class="[`wf-${node.kind}`, flags]">
    <span v-if="node.label" class="wf-bar-label">{{ node.label }}</span>
    <WireNode v-for="(child, i) in node.children" :key="i" :node="child" />
  </div>

  <div v-else-if="role === 'row'" class="wf-row" :class="flags">
    <span v-if="node.label" class="wf-text">{{ node.label }}</span>
    <WireNode v-for="(child, i) in node.children" :key="i" :node="child" />
  </div>

  <div v-else-if="role === 'tabs'" class="wf-tabs">
    <WireNode v-for="(child, i) in node.children" :key="i" :node="child" />
  </div>

  <div v-else-if="role === 'item'" class="wf-item" :class="flags">
    <span v-if="node.label" class="wf-item-label">{{ node.label }}</span>
    <WireNode v-for="(child, i) in node.children" :key="i" :node="child" />
  </div>

  <div v-else-if="table" class="wf-table-wrap">
    <div v-if="node.label" class="wf-heading">{{ node.label }}</div>
    <table class="wf-table">
      <thead v-if="table.head.length > 0">
        <tr><th v-for="(cell, i) in table.head" :key="i">{{ cell }}</th></tr>
      </thead>
      <tbody>
        <tr v-for="(row, r) in table.body" :key="r"><td v-for="(cell, i) in row" :key="i">{{ cell }}</td></tr>
      </tbody>
    </table>
  </div>

  <!-- 見出しの下に子を縦に積む箱（col・section・card・modal・list・grid、知らない部品） -->
  <div
    v-else-if="heading || node.children.length > 0 || role === 'stack' || role === 'card' || role === 'modal' || role === 'list' || role === 'grid' || role === 'box'"
    class="wf-group"
    :class="[`wf-${role}`, node.known ? `wf-k-${node.kind}` : '', flags]"
  >
    <span v-if="role === 'box'" class="wf-tag">{{ node.kind }}</span>
    <span v-if="role === 'modal'" class="wf-tag">モーダル</span>
    <div v-if="heading" class="wf-heading">{{ node.label }}</div>
    <div v-else-if="role === 'box' && node.label" class="wf-text">{{ node.label }}</div>
    <div v-if="node.children.length > 0" :class="role === 'grid' ? 'wf-grid-body' : 'wf-stack'" :style="role === 'grid' ? { '--wf-cols': cols } : undefined">
      <WireNode v-for="(child, i) in node.children" :key="i" :node="child" />
    </div>
  </div>

  <!-- ここから下は子を持たない部品 -->
  <div v-else-if="role === 'title'" class="wf-title">{{ node.label }}</div>

  <div v-else-if="role === 'field' || role === 'textarea' || role === 'select'" class="wf-field" :class="flags">
    <span v-if="node.label" class="wf-field-label">{{ node.label }}<span v-if="node.flags.includes('required')" class="wf-required">*</span></span>
    <span class="wf-input" :class="[`wf-input-${role}`, { 'is-placeholder': field.placeholder }]">
      <span class="wf-input-text">{{ field.text }}</span>
      <span v-if="role === 'select'" class="wf-caret" aria-hidden="true">▾</span>
    </span>
  </div>

  <span v-else-if="role === 'check'" class="wf-check" :class="flags">
    <span class="wf-glyph" aria-hidden="true">{{ checkGlyph(node) }}</span>
    <span>{{ node.label }}</span>
  </span>

  <span v-else-if="role === 'button'" class="wf-button" :class="flags">
    <span v-if="node.attrs.icon" class="wf-icon-inline">{{ node.attrs.icon }}</span>
    {{ node.label || 'ボタン' }}
    <span v-if="node.attrs.badge" class="wf-badge">{{ node.attrs.badge }}</span>
  </span>

  <span v-else-if="role === 'link'" class="wf-link" :class="flags">{{ node.label || 'リンク' }}</span>

  <div v-else-if="role === 'image'" class="wf-image" role="img" :aria-label="node.label || '画像'">
    <span class="wf-image-label">{{ node.label || '画像' }}</span>
  </div>

  <span v-else-if="role === 'icon'" class="wf-icon" :title="node.label">{{ node.attrs.icon || node.label.slice(0, 2) || '◇' }}</span>

  <span v-else-if="role === 'avatar'" class="wf-avatar">{{ node.label.slice(0, 1) }}</span>

  <span v-else-if="role === 'badge'" class="wf-badge" :class="flags">{{ node.label }}</span>

  <hr v-else-if="role === 'divider'" class="wf-divider" />

  <div v-else-if="role === 'spacer'" class="wf-spacer" />

  <div v-else-if="role === 'note'" class="wf-note">
    <span class="wf-note-mark" aria-hidden="true">注</span>
    <span>{{ node.label }}</span>
  </div>

  <span v-else-if="role === 'tab'" class="wf-tab" :class="flags">{{ node.label }}</span>

  <p v-else class="wf-text" :class="flags">
    {{ node.label }}
    <span v-if="node.attrs.badge" class="wf-badge">{{ node.attrs.badge }}</span>
  </p>
</template>
