<script setup lang="ts">
import { DEFAULT_DESIGN_NAME, DESIGN_NAME_PATTERN, DESIGN_PATH_PREFIX, designNameFromPath, designToCssVars, toDesignFile, type Design, type NodeSummary } from '@synapstor/shared'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'

import { api } from '@/api'
import { DEFAULT_DESIGN_LABEL, STATUS_LABELS } from '@/composables/useFormat'
import { readDesignBody, suggestDesignName } from '@/render/designForm'
import { useDesignStore } from '@/stores/design'
import DesignImportDialog from './DesignImportDialog.vue'

/**
 * 設定の「デザイン」節（decisions §42）。一覧・新規・複製・既定にする・書き出す・取り込む。編集は専用の画面（/settings/design/:name）。
 *
 * 一覧は `/ops/design/` 直下の生きたノード全部（下書き・引退も、まだ効かないことを添えて出す）。値は効いているもの
 * （GET /api/designs）から引き、小さな見本に CSS 変数で当てる。「既定にする」はポインタを持たず、値を default に写す。
 */

const router = useRouter()
const store = useDesignStore()

const nodes = ref<NodeSummary[]>([])
const loading = ref(true)
const error = ref<string | null>(null)
const busy = ref<string | null>(null)
const result = ref<string | null>(null)

/** 「新しいデザイン」「複製」の名前の欄。from が null なら標準から作る。 */
const naming = ref<{ from: string | null } | null>(null)
const newName = ref('')
const importOpen = ref(false)

async function load(): Promise<void> {
  loading.value = true
  error.value = null
  try {
    const [list] = await Promise.all([
      api().listNodes({ path_prefix: DESIGN_PATH_PREFIX, status: ['draft', 'active', 'deprecated'], limit: 100 }),
      store.reload(),
    ])
    nodes.value = list.items.filter((item) => designNameFromPath(item.path) !== null)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}
onMounted(load)

interface Row {
  name: string
  title: string
  status: NodeSummary['status'] | null
  /** 効いている値（active で検査に通るものだけ）。 */
  design: Design | null
  invalid: string[] | null
}

const rows = computed<Row[]>(() => {
  const out: Row[] = nodes.value.map((node) => {
    const name = designNameFromPath(node.path)!
    return {
      name,
      title: name === DEFAULT_DESIGN_NAME ? DEFAULT_DESIGN_LABEL : (node.title ?? name),
      status: node.status,
      design: store.byName.get(name)?.design ?? null,
      invalid: store.invalid.find((item) => item.name === name)?.errors ?? null,
    }
  })
  // 全体の既定はノードが無くても先頭に出す（標準のまま = まだ作られていない）
  if (!out.some((row) => row.name === DEFAULT_DESIGN_NAME)) out.push({ name: DEFAULT_DESIGN_NAME, title: DEFAULT_DESIGN_LABEL, status: null, design: null, invalid: null })
  return out.sort((a, b) => (a.name === DEFAULT_DESIGN_NAME ? -1 : b.name === DEFAULT_DESIGN_NAME ? 1 : a.name.localeCompare(b.name)))
})

const taken = computed(() => new Set(nodes.value.map((node) => designNameFromPath(node.path)!)))

function startNaming(from: string | null): void {
  naming.value = { from }
  newName.value = suggestDesignName(from ? `${from === DEFAULT_DESIGN_NAME ? 'my-design' : from}` : 'my-design', taken.value)
}

const nameProblem = computed(() => {
  if (!naming.value) return null
  if (!DESIGN_NAME_PATTERN.test(newName.value)) return '英小文字・数字・ハイフン（先頭は英小文字か数字、40 字まで）にしてください'
  if (newName.value === DEFAULT_DESIGN_NAME) return '「default」は全体の既定の名前です'
  if (taken.value.has(newName.value)) return 'その名前は使われています'
  return null
})

function createNamed(): void {
  if (!naming.value || nameProblem.value) return
  const query: Record<string, string> = { new: '1' }
  if (naming.value.from) query.from = naming.value.from
  void router.push({ path: `/settings/design/${newName.value}`, query })
}

/** 「既定にする」: 値を default に写す（ポインタを持たない。decisions §42）。以後この名前を直しても既定は変わらない。 */
async function makeDefault(row: Row): Promise<void> {
  if (!row.design || busy.value) return
  if (!window.confirm(`「${row.title}」の値を全体の既定に写しますか？ デザインを選んでいないノードすべての見た目が変わります（版が残るので戻せます）。`)) return
  busy.value = row.name
  result.value = null
  try {
    await store.save(DEFAULT_DESIGN_NAME, row.design, { title: DEFAULT_DESIGN_LABEL, status: 'active', reason: `「${row.name}」の値を全体の既定に写す` })
    result.value = `「${row.title}」の値を全体の既定に写しました。`
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = null
  }
}

/** 書き出す: `<name>.synapstor-design.json`。下書きでも書き出せるよう、ノードの本文から読む。 */
async function exportDesign(row: Row): Promise<void> {
  busy.value = row.name
  try {
    const node = nodes.value.find((item) => designNameFromPath(item.path) === row.name)
    if (!node) return
    const { body } = await api().getNode(node.id)
    const parsed = readDesignBody(body)
    if (!parsed.ok) {
      error.value = `「${row.name}」のデザインを読めませんでした: ${parsed.errors.join(' / ')}`
      return
    }
    const file = toDesignFile(row.name, parsed.design, row.title)
    const blob = new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${row.name}.synapstor-design.json`
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = null
  }
}

async function onImported(name: string): Promise<void> {
  importOpen.value = false
  result.value = `「${name}」を取り込みました。`
  await load()
}

const statusNote = (row: Row): string | null => {
  if (row.status === null) return 'まだ作られていません（標準のまま）'
  if (row.invalid) return '読めないため効いていません'
  if (row.status === 'draft') return '下書き（どのノードにも効きません）'
  if (row.status !== 'active') return `${STATUS_LABELS[row.status]}（効きません）`
  return null
}
</script>

<template>
  <section class="block" aria-labelledby="h-designs">
    <h2 id="h-designs" class="kicker">デザイン</h2>
    <p class="note">
      ノードの本文（紙）の書体・大きさ・色と、表の見た目を名前を付けて保存します。全体の既定はデザインを選んでいないノードすべてに効き、
      ノードごとにはタグ <code>design:名前</code>（情報欄の「この文書のデザイン」）で選びます。画面の枠やボタンは変わりません。
    </p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="result" class="note" role="status">{{ result }}</p>
    <p v-if="loading" class="note">読み込んでいます…</p>
    <ul v-else class="designs">
      <li v-for="row in rows" :key="row.name" class="design">
        <!-- 見本は値を CSS 変数で置くだけ（セレクタを作らない）。値の無い行は標準の紙 -->
        <div class="mini" :style="row.design ? designToCssVars(row.design) : undefined" aria-hidden="true">
          <span class="mini-head" />
          <span class="mini-text">あ亜A</span>
        </div>
        <div class="design-main">
          <p class="design-name">
            {{ row.title }}
            <span class="mono raw">{{ row.name }}</span>
          </p>
          <p v-if="statusNote(row)" class="design-state">{{ statusNote(row) }}</p>
        </div>
        <div class="row-actions">
          <RouterLink
            class="btn btn-secondary"
            :to="row.status === null ? { path: `/settings/design/${row.name}`, query: { new: '1', title: DEFAULT_DESIGN_LABEL } } : `/settings/design/${row.name}`"
          >{{ row.status === null ? '作る' : '編集する' }}</RouterLink>
          <button v-if="row.status !== null" type="button" class="btn btn-ghost" @click="startNaming(row.name)">複製</button>
          <button v-if="row.name !== DEFAULT_DESIGN_NAME && row.design" type="button" class="btn btn-ghost" :disabled="busy === row.name" @click="makeDefault(row)">既定にする</button>
          <button v-if="row.status !== null" type="button" class="btn btn-ghost" :disabled="busy === row.name" @click="exportDesign(row)">書き出す</button>
        </div>
      </li>
    </ul>

    <form v-if="naming" class="naming" @submit.prevent="createNamed">
      <label class="naming-label" for="new-design-name">{{ naming.from ? `「${naming.from}」を写して作る名前` : '新しいデザインの名前' }}</label>
      <div class="naming-row">
        <input id="new-design-name" v-model="newName" class="input mono" type="text" maxlength="40" autocapitalize="off" autocomplete="off" spellcheck="false" />
        <button type="submit" class="btn btn-primary" :disabled="nameProblem !== null">編集へ進む</button>
        <button type="button" class="btn btn-ghost" @click="naming = null">やめる</button>
      </div>
      <p v-if="nameProblem" class="error">{{ nameProblem }}</p>
      <p v-else class="note small">タグ <code>design:{{ newName }}</code> で選べるようになります。保存するまでは作られません。</p>
    </form>

    <div class="section-actions">
      <button type="button" class="btn btn-secondary" @click="startNaming(null)">新しいデザイン</button>
      <button type="button" class="btn btn-secondary" @click="importOpen = true">取り込む</button>
    </div>
    <DesignImportDialog v-if="importOpen" :taken="taken" @close="importOpen = false" @imported="onImported" />
  </section>
</template>

<style scoped>
.block {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.note {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.small {
  font-size: var(--text-xs);
}
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.mono {
  font-family: var(--font-mono);
}
.designs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.design {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
}
/* 小さな見本。紙・本文の文字・書体・表の見出し行の地を、そのデザインの変数で読む */
.mini {
  flex: 0 0 auto;
  width: 64px;
  height: 48px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-sm);
  border: var(--border-hairline) solid var(--color-rule-2);
  background: var(--design-paper, var(--color-paper));
  color: var(--design-body-color, var(--color-ink));
  font-family: var(--design-body-font, var(--font-body));
}
.mini-head {
  height: 10px;
  background: var(--design-table-head-bg, var(--color-paper-2));
  border-bottom: var(--border-hairline) solid var(--design-table-rule, var(--color-rule));
}
.mini-text {
  flex: 1;
  display: grid;
  place-items: center;
  font-size: var(--text-md);
}
.design-main {
  flex: 1;
  min-width: 0;
}
.design-name {
  margin: 0;
  font-weight: var(--weight-ui-strong);
  overflow-wrap: anywhere;
}
.raw {
  margin-left: var(--space-1);
  font-size: var(--text-2xs);
  font-weight: normal;
  color: var(--color-muted);
}
.design-state {
  margin: 2px 0 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  justify-content: flex-end;
}
.row-actions .btn {
  text-decoration: none;
  white-space: nowrap;
}
.naming {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
}
.naming-label {
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
}
.naming-row {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
  align-items: center;
}
.naming-row .input {
  flex: 1 1 12rem;
  width: auto;
  min-width: 0;
}
.section-actions {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}
@media (max-width: 720px) {
  .design {
    flex-wrap: wrap;
  }
  .row-actions {
    flex-basis: 100%;
    justify-content: flex-start;
  }
  .row-actions .btn {
    min-height: var(--size-tap);
  }
  .input {
    font-size: var(--doc-base);
  }
}
</style>
