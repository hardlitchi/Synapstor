<script setup lang="ts">
import { BUILTIN_KINDS, LIMITS, TEMPLATE_TAG, expandTemplate, templateValues, validateNodePath, type NodeSummary } from '@synapstor/shared'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import RenderedMarkdown from '@/components/render/RenderedMarkdown.vue'
import { parseTags } from '@/components/editor/metaFields'
import { kindLabel } from '@/composables/useFormat'
import { setBlockStyleMark, type BlockStyleTarget } from '@/render/blockStyleEdit'
import { reorderTableRows, type TableSignature } from '@/render/tableSort'
import { useDesignStore } from '@/stores/design'
import { useKnowledgeStore } from '@/stores/knowledge'

/**
 * 新しいノードを作る（/new、?under=<パス> でその下に）。人が Web から書けるのは編集・削除・移動に加えてここ。
 *
 * 1 枚の縦長のフォームにしているのは、スマホで上から順に埋めればよいようにするため（編集画面の 3 列は
 * 既にある本文を見ながら直すためのもので、作るときは要らない）。本文だけソースとプレビューを切り替える。
 * パスと要約はサーバーと同じ規則（shared の validateNodePath・LIMITS）で先に確かめ、送ってから断られる回数を減らす。
 */

const route = useRoute()
const router = useRouter()
const knowledge = useKnowledgeStore()

const under = computed(() => (typeof route.query.under === 'string' && route.query.under.startsWith('/') ? route.query.under.replace(/\/+$/, '') : ''))

const path = ref(under.value ? `${under.value}/` : '/')
const queryKind = typeof route.query.kind === 'string' && (BUILTIN_KINDS as readonly string[]).includes(route.query.kind) ? route.query.kind : 'memory'
const kind = ref<string>(queryKind)
const title = ref('')
const tldr = ref('')
const tags = ref('')
/** プレビューのデザイン（decisions §42）。タグ欄の design:<name> を読む。 */
const designs = useDesignStore()
void designs.ensure()
const previewResolved = computed(() => designs.resolve(parseTags(tags.value)))
const previewDesign = computed(() => previewResolved.value.vars)
const status = ref<'draft' | 'active'>('draft')
const body = ref('')
const tab = ref<'source' | 'preview'>('source')
const touchedPath = ref(false)

const saving = ref(false)
const error = ref<string | null>(null)
/** そのパスに既にあるノード（入力が止まってから引く）。あればそちらへの案内を出す。 */
const existing = ref<{ id: string; path: string } | null>(null)

watch(under, (value) => {
  if (!touchedPath.value) path.value = value ? `${value}/` : '/'
})

const trimmedPath = computed(() => path.value.trim())
const pathProblem = computed(() => (trimmedPath.value === '' || trimmedPath.value === '/' ? null : validateNodePath(trimmedPath.value)))
const tldrOver = computed(() => tldr.value.length > LIMITS.tldrMaxChars)
const ready = computed(
  () => trimmedPath.value.length > 1 && !pathProblem.value && !existing.value && tldr.value.trim() !== '' && !tldrOver.value && body.value.trim() !== '' && !saving.value,
)

/**
 * テンプレートから作る（decisions §59）。タグ template のノードを選ぶと、{{date}} などを端末の今日で埋めて
 * 各欄に写す。送るのはふつうの作成なので、写したあとに直してから作れる。置き換えは core の
 * from_template と同じ shared の関数（人とエージェントで写した結果をそろえる）。
 */
const templates = ref<NodeSummary[]>([])
const templateId = ref('')
const templateError = ref<string | null>(null)
const TEMPLATE_HINT = '選ぶと、その中身を下の欄に写します（{{date}} などは今日の値に）。写したあと直してから作れます。'

onMounted(async () => {
  try {
    const { items } = await api().listNodes({ tags: [TEMPLATE_TAG], limit: 100 })
    templates.value = [...items].sort((a, b) => a.path.localeCompare(b.path))
  } catch {
    // 一覧が引けなくても、ふつうの作成はできる
  }
  const queried = typeof route.query.template === 'string' ? route.query.template : ''
  if (queried) {
    templateId.value = queried
    await applyTemplate(queried)
  }
})

async function applyTemplate(id: string): Promise<void> {
  templateError.value = null
  if (!id) return
  try {
    const { node, body: source } = await api().getNode(id)
    const out = expandTemplate({ kind: node.kind, tldr: node.tldr, title: node.title, tags: node.tags, body: source }, templateValues(new Date()))
    if (out.path) {
      path.value = out.path
      touchedPath.value = true
    }
    kind.value = out.kind
    title.value = out.title ?? ''
    tldr.value = out.tldr
    tags.value = out.tags.join(' ')
    body.value = out.body
  } catch (e) {
    templateError.value = e instanceof Error ? e.message : String(e)
  }
}

let lookupTimer: ReturnType<typeof setTimeout> | undefined
watch(trimmedPath, (value) => {
  existing.value = null
  clearTimeout(lookupTimer)
  if (value.length < 2 || validateNodePath(value)) return
  lookupTimer = setTimeout(async () => {
    try {
      const found = await api().lookupNodes({ paths: [value] })
      if (trimmedPath.value === value) existing.value = found.items[0] ? { id: found.items[0].id, path: found.items[0].path } : null
    } catch {
      // 確かめられなくても作成は送れる（重複ならサーバーが断る）
    }
  }, 300)
})

/** 本文が空のまま表題を書いたら、見出しを入れておく（本文の 1 行目は表題と同じことが多い）。 */
function fillHeading(): void {
  if (body.value.trim() === '' && title.value.trim() !== '') body.value = `# ${title.value.trim()}\n\n`
}

async function submit(): Promise<void> {
  if (!ready.value) return
  saving.value = true
  error.value = null
  try {
    const result = await api().createNode({
      path: trimmedPath.value,
      kind: kind.value,
      tldr: tldr.value.trim(),
      body: body.value,
      status: status.value,
      tags: parseTags(tags.value),
      ...(title.value.trim() ? { title: title.value.trim() } : {}),
    })
    void knowledge.refresh().then(() => knowledge.reveal(result.node.path))
    await router.push(`/n/${result.node.id}`)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}

function cancel(): void {
  if (window.history.length > 1) router.back()
  else void router.push('/knowledge')
}

/**
 * プレビューの表で並べた順を本文に書き戻す（decisions §41）。行を入れ替えるだけで、保存はふつうの編集と同じ。
 * 原文の中で表を突き合わせられなければ何もしない（false）。
 */
function applyTableOrder(sig: TableSignature, order: number[]): boolean {
  const next = reorderTableRows(body.value, sig, order)
  if (next === null) return false
  body.value = next
  return true
}

/** プレビューの「この表の見た目」「この段落の見た目」（decisions §43）。編集画面と同じく真上の印の行を書くだけ。 */
function applyBlockStyle(target: BlockStyleTarget, name: string | null): boolean {
  const next = setBlockStyleMark(body.value, target, name)
  if (next === null) return false
  body.value = next
  return true
}
</script>

<template>
  <div class="new-node">
    <form class="sheet form" @submit.prevent="submit">
      <header class="head">
        <span class="kicker">新しいノード</span>
        <h1 class="display">ノードを作る</h1>
        <p class="lead">作ったノードはすぐ木と検索に出て、エージェントも読めます。下書きにしておくと、公開するまで「下書き」と表示されます。</p>
      </header>

      <div v-if="templates.length > 0 || templateId" class="field">
        <label for="new-template">テンプレートから</label>
        <select id="new-template" v-model="templateId" class="input" @change="applyTemplate(templateId)">
          <option value="">使わない</option>
          <option v-for="item in templates" :key="item.id" :value="item.id">{{ item.path }}</option>
        </select>
        <span class="hint" :class="{ bad: templateError }">
          {{ templateError ?? TEMPLATE_HINT }}
        </span>
      </div>

      <div class="field">
        <label for="new-path">パス（必須）</label>
        <input
          id="new-path"
          v-model="path"
          class="input mono"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          :aria-invalid="pathProblem !== null || existing !== null"
          aria-describedby="new-path-hint"
          @input="touchedPath = true"
        />
        <span id="new-path-hint" class="hint" :class="{ bad: pathProblem || existing }">
          <template v-if="existing">このパスには既にノードがあります。<RouterLink :to="`/n/${existing.id}`">開く</RouterLink></template>
          <template v-else>{{ pathProblem ?? '例: /projects/synapstor/knowledge/web-editing。小文字・数字・かな漢字と . _ -' }}</template>
        </span>
      </div>

      <div class="row">
        <label class="field">
          <span class="label">種類</span>
          <select v-model="kind" class="input">
            <option v-for="value in BUILTIN_KINDS" :key="value" :value="value">{{ kindLabel(value) }}（{{ value }}）</option>
          </select>
        </label>
        <label class="field">
          <span class="label">状態</span>
          <select v-model="status" class="input">
            <option value="draft">下書き</option>
            <option value="active">公開</option>
          </select>
        </label>
      </div>
      <p v-if="kind === 'task'" class="note">
        人が作ったタスクは、エージェントが担当しても本文の書き換えが変更提案になります（承認が要ります）。エージェントに任せきりにするなら、エージェントに作ってもらってください。
      </p>

      <label class="field">
        <span class="label">表題</span>
        <input v-model="title" class="input" :maxlength="LIMITS.titleMaxChars" @blur="fillHeading" />
      </label>

      <div class="field">
        <span class="label">
          <label for="new-tldr">要約（tldr、必須）</label>
          <span class="count tnum" :class="{ over: tldrOver }">{{ tldr.length }} / {{ LIMITS.tldrMaxChars }}</span>
        </span>
        <textarea id="new-tldr" v-model="tldr" class="input" rows="2" :aria-invalid="tldrOver" placeholder="エージェントが「本文を読むべきか」を決める材料になります" />
      </div>

      <label class="field">
        <span class="label">タグ（空白かカンマ区切り）</span>
        <input v-model="tags" class="input mono" placeholder="project:synapstor topic:web" autocapitalize="off" />
      </label>

      <div class="field">
        <div class="body-head">
          <span class="label">本文（Markdown、必須）</span>
          <div class="seg" role="tablist" aria-label="本文の表示">
            <button type="button" role="tab" class="seg-opt" :class="{ on: tab === 'source' }" :aria-selected="tab === 'source'" @click="tab = 'source'">ソース</button>
            <button type="button" role="tab" class="seg-opt" :class="{ on: tab === 'preview' }" :aria-selected="tab === 'preview'" @click="tab = 'preview'">プレビュー</button>
          </div>
        </div>
        <textarea v-if="tab === 'source'" v-model="body" class="input source" spellcheck="false" aria-label="Markdown のソース" placeholder="# 見出し&#10;&#10;本文" />
        <div v-else class="preview">
          <RenderedMarkdown :body="body || '（本文がまだありません）'" :base-path="trimmedPath" :apply-table-order="applyTableOrder" :design-vars="previewDesign" :design="previewResolved.design" :apply-block-style="applyBlockStyle" />
        </div>
        <span class="hint">添付ファイルは、作ったあとに編集画面で付けられます。</span>
      </div>

      <p v-if="error" class="error" role="alert">{{ error }}</p>

      <div class="buttons">
        <button type="submit" class="btn btn-primary" :disabled="!ready">{{ saving ? '作っています…' : '作る' }}</button>
        <button type="button" class="btn btn-ghost" @click="cancel">やめる</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.new-node {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-6) var(--space-4) var(--space-10);
}
.form {
  max-width: 46rem;
  margin: 0 auto;
  padding: var(--space-6) var(--space-6) var(--space-6);
}
.head {
  margin-bottom: var(--space-6);
}
.head h1 {
  margin: var(--space-1) 0 var(--space-2);
}
.lead,
.note,
.hint {
  color: var(--color-muted);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.lead {
  margin: 0;
}
.note {
  margin: calc(-1 * var(--space-2)) 0 var(--space-4);
}
.field {
  display: block;
  margin-bottom: var(--space-4);
}
.field > label,
.label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-1);
  font-size: var(--text-sm);
}
.field .input {
  width: 100%;
}
.row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-3);
}
.mono {
  font-family: var(--font-mono);
}
.hint {
  display: block;
  margin-top: var(--space-1);
  font-size: var(--text-xs);
}
.hint.bad,
.error,
.count.over {
  color: var(--color-rubric);
}
.count {
  color: var(--color-muted);
  font-size: var(--text-xs);
}
.body-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-1);
}
.body-head .label {
  margin: 0;
}
.source {
  min-height: 18rem;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  line-height: 1.6;
  resize: vertical;
}
.preview {
  min-height: 18rem;
  padding: var(--space-3) var(--space-4);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
}
.buttons {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
@media (max-width: 600px) {
  .new-node {
    padding: var(--space-3) var(--space-2) var(--space-6);
  }
  .form {
    padding: var(--space-4) var(--space-3) var(--space-6);
  }
  .row {
    grid-template-columns: 1fr;
    gap: 0;
  }
}
</style>
