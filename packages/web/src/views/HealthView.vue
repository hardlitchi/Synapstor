<script setup lang="ts">
import { HEALTH_RULE_INFO, HEALTH_SETTINGS_PATH, type HealthResponse, type HealthRule, type HealthSeverity } from '@synapstor/shared'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'

/**
 * 整理の点検（/health、decisions §50）。KB の整理の規則に合わないノードを規則ごとに数え、そのノードへ飛ぶための画面。
 * 読むだけ: 直すのは開いた先のふつうの編集・提案・引退で、ここから一括では書かない（§27「自動でまとめない」と同じ線）。
 *
 * 絞り込み（プロジェクト・規則）は URL の query に持つ。リンクを渡したり開き直したりしても同じ見え方にするため。
 * 件数の表は規則で絞っても全体を出したまま（どこから手を付けるかを選ぶための表なので）。
 */

const route = useRoute()
const router = useRouter()

const SEVERITY_LABELS: Record<HealthSeverity, string> = { error: '要対応', warn: '注意', info: '情報' }

const report = ref<HealthResponse | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)

const project = ref<string>(typeof route.query.project === 'string' ? route.query.project : '')
const rule = ref<HealthRule | ''>(typeof route.query.rule === 'string' && Object.hasOwn(HEALTH_RULE_INFO, route.query.rule) ? (route.query.rule as HealthRule) : '')

// 絞り込みを続けて切り替えると応答の順が入れ替わりうるので、最後に出した問い合わせの応答だけを使う
let latest = 0

async function load(): Promise<void> {
  const ticket = ++latest
  loading.value = true
  error.value = null
  try {
    const next = await api().healthReport({
      ...(project.value ? { project: project.value } : {}),
      ...(rule.value ? { rules: [rule.value] } : {}),
    })
    if (ticket === latest) report.value = next
  } catch (e) {
    if (ticket === latest) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (ticket === latest) loading.value = false
  }
}

function pickRule(next: HealthRule): void {
  rule.value = rule.value === next ? '' : next
}

const totalAll = computed(() => report.value?.counts.reduce((sum, c) => sum + c.count, 0) ?? 0)

watch([project, rule], () => {
  void router.replace({ query: { ...(project.value ? { project: project.value } : {}), ...(rule.value ? { rule: rule.value } : {}) } })
  void load()
})
onMounted(() => void load())
</script>

<template>
  <div class="health-view">
    <div class="inner">
      <h1 class="title">整理の点検</h1>
      <p class="note">
        パス・タグ・目次・リンクなど、ナレッジの整理の決まりに合わないものを数えます。読むだけで、何も書き換えません。直すときは行を押してそのノードを開いてください。
        プロジェクトを作らないと決めた slug や許可する根は <code>{{ HEALTH_SETTINGS_PATH }}</code> で設定します。
      </p>

      <div class="controls">
        <label class="field">
          <span class="field-label">プロジェクト</span>
          <select v-model="project" class="select">
            <option value="">すべて</option>
            <option v-for="p in report?.projects ?? []" :key="p.slug" :value="p.slug">{{ p.slug }}（{{ p.count }}）</option>
          </select>
        </label>
        <span v-if="report" class="meta tnum">{{ report.nodes }} 件を点検 · 設定 {{ report.settings.source === 'node' ? report.settings.path : '既定' }}</span>
      </div>

      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-else-if="loading && !report" class="note">点検しています…</p>

      <template v-if="report">
        <p v-if="totalAll === 0" class="note">決まりに合わないものはありません。</p>
        <table v-else class="counts">
          <thead>
            <tr><th>規則</th><th>重さ</th><th class="num">件数</th></tr>
          </thead>
          <tbody>
            <tr v-for="c in report.counts" :key="c.rule" :class="{ on: rule === c.rule }">
              <td>
                <button type="button" class="rule-btn" :aria-pressed="rule === c.rule" @click="pickRule(c.rule)">
                  {{ HEALTH_RULE_INFO[c.rule].title }}
                </button>
                <span class="code">{{ c.rule }}</span>
                <span class="desc">{{ HEALTH_RULE_INFO[c.rule].description }}</span>
              </td>
              <td><span class="sev" :class="c.severity">{{ SEVERITY_LABELS[c.severity] }}</span></td>
              <td class="num tnum">{{ c.count }}</td>
            </tr>
          </tbody>
        </table>

        <p v-if="rule" class="note">
          「{{ HEALTH_RULE_INFO[rule].title }}」だけを出しています。<button type="button" class="link" @click="rule = ''">すべて出す</button>
        </p>

        <ul v-if="report.findings.length > 0" class="findings">
          <li v-for="(f, i) in report.findings" :key="`${f.rule}:${f.path}:${i}`" class="finding">
            <div class="head">
              <span class="sev" :class="f.severity">{{ SEVERITY_LABELS[f.severity] }}</span>
              <RouterLink v-if="f.node_id" :to="{ name: 'node', params: { id: f.node_id } }" class="path">{{ f.path }}</RouterLink>
              <span v-else class="path missing">{{ f.path }}</span>
              <span class="rule">{{ HEALTH_RULE_INFO[f.rule].title }}</span>
            </div>
            <p class="msg">{{ f.message }}</p>
            <p class="fix">直し方: {{ f.fix }}</p>
          </li>
        </ul>
        <p v-if="report.truncated" class="note more-note">{{ report.total }} 件のうち先頭 {{ report.findings.length }} 件です。プロジェクトか規則で絞ってください。</p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.health-view {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.inner {
  max-width: var(--size-page);
  margin: 0 auto;
  padding: var(--space-4) var(--space-4) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}
.field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
}
.field-label {
  color: var(--color-ink-2);
}
.select {
  min-height: var(--size-control-sm);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
}
.meta {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.counts {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.counts th,
.counts td {
  text-align: left;
  vertical-align: top;
  padding: var(--space-2);
  border-bottom: var(--border-hairline) solid var(--color-rule-2);
}
.counts th {
  font-size: var(--text-xs);
  color: var(--color-muted);
  font-weight: var(--weight-ui-strong);
}
.counts tr.on td {
  background: var(--color-accent-l);
}
.num {
  text-align: right;
  white-space: nowrap;
}
.rule-btn {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-ink);
  font: inherit;
  font-weight: var(--weight-ui-strong);
  cursor: pointer;
  text-align: left;
}
.rule-btn:hover {
  text-decoration: underline;
}
.code {
  margin-left: var(--space-2);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
.desc {
  display: block;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
/* 重さは文字の色と枠だけで分ける（塗りの面を増やさない）。error は朱、warn は金、info は淡い */
.sev {
  display: inline-block;
  padding: 0 var(--space-1);
  border: var(--border-hairline) solid currentColor;
  border-radius: var(--radius-sm);
  font-size: var(--text-2xs);
  white-space: nowrap;
}
.sev.error {
  color: var(--color-rubric);
}
.sev.warn {
  color: var(--color-accent-d);
}
.sev.info {
  color: var(--color-muted);
}
.link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-accent-d);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
}
.findings {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}
.finding {
  padding: var(--space-2) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule-2);
}
.head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2);
}
.path {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  word-break: break-all;
}
.path.missing {
  color: var(--color-muted);
}
.rule {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.msg,
.fix {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
}
.fix {
  color: var(--color-ink-2);
  font-size: var(--text-xs);
}
.more-note {
  text-align: center;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
</style>
