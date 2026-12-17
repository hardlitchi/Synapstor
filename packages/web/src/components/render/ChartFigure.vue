<script setup lang="ts">
import { buildChartModel, CHART_LIMITS, parseChartSpec, parseCsv, type ChartIssue, type CsvTable } from '@synapstor/markdown-core'
import { computed, ref, watch } from 'vue'

import { sanitizeSvg } from '@/composables/useSanitize'
import { loadChartCsv } from '@/render/chartData'
import { renderChartSvg } from '@/render/chart'

/**
 * ```chart の表とグラフ（decisions §60）。
 *
 * 原文を markdown-core の parseChartSpec で指定と CSV に分け、添付の CSV（data: /files/…）は同じ origin から読む。
 * グラフは render/chart.ts が組んだ SVG（書き手の文字は text の中身だけ）を sanitizeSvg に通して出す。
 * 表は Vue の補間で組む（生のマークアップは通さない）。グラフの下に同じデータの表を畳んで置く（色だけに頼らない読み方）。
 */

const props = withDefaults(
  defineProps<{
    /** ```chart の中身 */
    code: string
    withCaption?: boolean
  }>(),
  { withCaption: true },
)

const source = computed(() => parseChartSpec(props.code))
const spec = computed(() => source.value.spec)

/** 添付を読んだ結果。本文に CSV があればそちらを使う（markdown-core の警告と同じ優先）。 */
const fetched = ref<{ text: string } | { error: string } | null>(null)
const loading = ref(false)

watch(
  () => (spec.value.inline === null ? (spec.value.data?.url ?? null) : null),
  async (url) => {
    fetched.value = null
    if (!url) return
    loading.value = true
    try {
      fetched.value = { text: await loadChartCsv(url) }
    } catch (error) {
      fetched.value = { error: error instanceof Error ? error.message : String(error) }
    } finally {
      loading.value = false
    }
  },
  { immediate: true },
)

const csv = computed<{ table: CsvTable; issues: ChartIssue[] } | null>(() => {
  if (spec.value.inline !== null) return parseCsv(spec.value.inline, spec.value.inlineLine)
  if (fetched.value && 'text' in fetched.value) return parseCsv(fetched.value.text)
  return null
})

const built = computed(() => (csv.value ? buildChartModel(spec.value, csv.value.table) : null))

const svg = computed(() => {
  if (!built.value || spec.value.type === 'table') return ''
  if (built.value.model.series.length === 0 || built.value.model.labels.length === 0) return ''
  return sanitizeSvg(renderChartSvg(built.value.model).svg)
})

const issues = computed(() => [...source.value.issues, ...(csv.value?.issues ?? []), ...(built.value?.issues ?? [])])

const table = computed(() => csv.value?.table ?? null)
const shownRows = computed(() => table.value?.rows.slice(0, CHART_LIMITS.tableMaxRows) ?? [])
const hiddenRows = computed(() => (table.value ? table.value.rows.length - shownRows.value.length : 0))

/** 数値の列（右寄せにする）。 */
const numericColumns = computed(() => {
  const t = table.value
  if (!t) return new Set<number>()
  return new Set(t.header.map((_, i) => i).filter((i) => t.rows.some((r) => /^-?[\d,.]+%?$/.test((r[i] ?? '').trim())) && t.rows.every((r) => /^(?:-?[\d,.]+%?)?$/.test((r[i] ?? '').trim()))))
})

const TYPE_LABEL: Record<string, string> = { bar: '棒グラフ', line: '折れ線グラフ', area: '面グラフ', pie: '円グラフ', scatter: '散布図', table: '表' }
const caption = computed(() => [spec.value.title, TYPE_LABEL[spec.value.type]].filter(Boolean).join(' ／ '))
const error = computed(() => (fetched.value && 'error' in fetched.value ? fetched.value.error : null))
</script>

<template>
  <figure class="figure chart-figure" :class="{ bare: !withCaption }">
    <div v-if="loading" class="placeholder">データを読み込んでいます…</div>
    <div v-else-if="error" class="placeholder error">
      データ（{{ spec.data?.name || spec.data?.url }}）を読めませんでした — {{ error }}
    </div>
    <div v-else-if="!table" class="placeholder error">
      表とグラフを描けませんでした — 書き方を確かめてください
      <pre class="source">{{ code }}</pre>
    </div>
    <template v-else>
      <!-- svg は render/chart.ts が組み、sanitizeSvg を通したもの -->
      <div v-if="svg" class="chart-svg" v-html="svg" />
      <div v-else-if="spec.type !== 'table'" class="placeholder error">描ける数値がありません — 列の名前（x: / y:）を確かめてください</div>

      <component :is="spec.type === 'table' ? 'div' : 'details'" class="chart-data" :class="{ 'only-table': spec.type === 'table' }">
        <summary v-if="spec.type !== 'table'">データを表で見る（{{ table.rows.length }} 行）</summary>
        <div class="chart-table-wrap">
          <table>
            <thead>
              <tr>
                <th v-for="(name, i) in table.header" :key="i" :class="{ num: numericColumns.has(i) }">{{ name }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, r) in shownRows" :key="r">
                <td v-for="(cell, i) in row" :key="i" :class="{ num: numericColumns.has(i) }">{{ cell }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="hiddenRows > 0" class="chart-more">ほか {{ hiddenRows }} 行（データの添付で全部を見られます）</p>
      </component>
    </template>

    <figcaption v-if="withCaption" class="caption">
      <span>{{ caption }}</span>
      <a v-if="spec.data && spec.inline === null" class="chart-source" :href="spec.data.url">データ: {{ spec.data.name || 'CSV' }}</a>
    </figcaption>
    <details v-if="issues.length > 0" class="chart-issues">
      <summary>書き方の注意 {{ issues.length }} 件</summary>
      <ul>
        <li v-for="(issue, i) in issues" :key="i">
          <span v-if="issue.line !== undefined">{{ issue.line }} 行目: </span>{{ issue.message }}
        </li>
      </ul>
    </details>
  </figure>
</template>

<style scoped>
.figure {
  margin: var(--space-4) 0;
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  padding: var(--space-4);
}
.figure.bare {
  margin: 0;
  border: 0;
  padding: 0;
}

.placeholder {
  font-size: var(--text-sm);
  color: var(--color-muted);
}
.placeholder.error {
  color: var(--color-rubric);
}
.source {
  margin: var(--space-2) 0 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  white-space: pre-wrap;
}

/* SVG は viewBox の比で枠の幅に縮む（スマホでも横にはみ出さない） */
.chart-svg :deep(svg) {
  display: block;
  width: 100%;
  height: auto;
  max-width: 720px;
  margin: 0 auto;
}
/* SVG の地（書き出しの画像のための紙の色）は、画面では本文の紙（デザインで変わる）に溶かす */
.chart-svg :deep(svg > rect:first-child) {
  fill: transparent;
}

.chart-data {
  margin-top: var(--space-3);
  font-size: var(--text-sm);
}
.chart-data summary {
  cursor: pointer;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.chart-table-wrap {
  overflow-x: auto;
  max-height: 480px;
  overflow-y: auto;
}
.prose .chart-table-wrap table {
  margin: var(--space-2) 0 0;
}
.chart-data.only-table {
  margin-top: 0;
}
.prose .only-table .chart-table-wrap table {
  margin-top: 0;
}
.chart-table-wrap .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.chart-more {
  margin: var(--space-2) 0 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
}

.caption {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding-top: var(--space-2);
  border-top: var(--border-hairline) solid var(--color-rule);
  font-size: var(--text-2xs);
  letter-spacing: 0.1em;
  color: var(--color-muted);
}
.chart-source {
  letter-spacing: normal;
  flex-shrink: 0;
}

.chart-issues {
  margin-top: var(--space-2);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.chart-issues ul {
  margin: var(--space-1) 0 0;
  padding-left: var(--space-4);
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
</style>
