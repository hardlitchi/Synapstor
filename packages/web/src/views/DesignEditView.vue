<script setup lang="ts">
import { DEFAULT_DESIGN_NAME, DESIGN_NAME_PATTERN, mergeDesigns, parseDesign, sampleBlockStyles, type Design, type NodeStatus } from '@synapstor/shared'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'

import { api, isApiError } from '@/api'
import BlockStyleEditor from '@/components/settings/BlockStyleEditor.vue'
import DesignEditor from '@/components/settings/DesignEditor.vue'
import DesignSample from '@/components/settings/DesignSample.vue'
import { DEFAULT_DESIGN_LABEL, STATUS_LABELS } from '@/composables/useFormat'
import { contrastReport, readDesignBody } from '@/render/designForm'
import { useDesignStore } from '@/stores/design'

/**
 * デザインの編集（/settings/design/:name、decisions §42）。広い画面は 項目 ｜ 見本、スマホは見本を上に固定して項目を下に。
 *
 * 保存は専用の API を持たず、`/ops/design/<name>` のノードの作成・更新（stores/design.ts の save）。
 * 「下書きで保存」は status draft でどのノードにも効かない（この画面の見本で試すだけ）、「保存して使う」は active。
 * コントラストはサーバーと同じ checkDesignContrast を先に回し、3:1 未満は保存させない（4.5:1 未満は警告だけ）。
 * 新しく作るときは ?new=1（?from=<名前> で写す、?title= で表題の初期値）。保存するまでノードは作らない
 * （やめたときに空の下書きを残さないため）。
 */

const route = useRoute()
const router = useRouter()
const store = useDesignStore()

const name = computed(() => (typeof route.params.name === 'string' ? route.params.name : ''))
const isDefault = computed(() => name.value === DEFAULT_DESIGN_NAME)
const creating = ref(false)

const loading = ref(true)
const loadError = ref<string | null>(null)
/** 本文の JSON が読めなかったときの理由（規則より前に書かれたノードなど）。標準から作り直せるようにする。 */
const readErrors = ref<string[]>([])
const baseRev = ref<number | undefined>(undefined)
const status = ref<NodeStatus | null>(null)
const title = ref('')
const originalTitle = ref('')
const original = ref<Design>({ version: 1 })
const design = ref<Design>({ version: 1 })

const saving = ref(false)
const saveError = ref<string | null>(null)
const conflict = ref(false)
const savedMessage = ref<string | null>(null)

const clone = (value: Design): Design => JSON.parse(JSON.stringify(value)) as Design

async function load(): Promise<void> {
  loading.value = true
  loadError.value = null
  readErrors.value = []
  saveError.value = null
  conflict.value = false
  savedMessage.value = null
  try {
    if (!DESIGN_NAME_PATTERN.test(name.value)) {
      loadError.value = 'デザインの名前は英小文字・数字・ハイフン（先頭は英小文字か数字、40 字まで）です'
      return
    }
    await store.ensure()
    const found = await store.findNode(name.value)
    if (found) {
      const { node, body } = await api().getNode(found.id)
      baseRev.value = node.rev
      status.value = node.status
      title.value = node.title ?? ''
      creating.value = false
      const parsed = readDesignBody(body)
      if (parsed.ok) design.value = parsed.design
      else {
        readErrors.value = parsed.errors
        design.value = { version: 1 }
      }
    } else if (route.query.new === '1') {
      creating.value = true
      baseRev.value = undefined
      status.value = null
      const from = typeof route.query.from === 'string' ? store.byName.get(route.query.from) : undefined
      // 全体の既定を新しく作るときは、表と段落の型の見本 6 つを入れて始める（選ぶだけで使えるように。decisions §43）。
      // 既にある既定には足さない（「見本の型を足す」で入れる）
      design.value = from ? clone(from.design) : isDefault.value ? { version: 1, blockStyles: sampleBlockStyles() } : { version: 1 }
      title.value = typeof route.query.title === 'string' ? route.query.title : from ? `${from.title ?? from.name}の写し` : ''
    } else {
      loadError.value = `デザイン「${name.value}」は見つかりません（保管済みか、まだ作られていません）`
      return
    }
    original.value = clone(design.value)
    originalTitle.value = title.value
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
  // 編集プレビューの「型を作る・直す」から来たときは型の欄まで送る（この画面は自分の中で縦に流れるので、ブラウザの # では動かない）
  if (route.hash === '#h-block-styles') {
    await nextTick()
    document.getElementById('h-block-styles')?.scrollIntoView({ block: 'start' })
  }
}

/** 保存済みの型の名前（表示名を変えても名前を付け替えない）。 */
const savedStyleNames = computed(() => Object.keys(original.value.blockStyles ?? {}))

onMounted(load)
watch(name, () => void load())

const dirty = computed(() => JSON.stringify(design.value) !== JSON.stringify(original.value) || title.value !== originalTitle.value)
const contrast = computed(() => contrastReport(design.value))
const schemaErrors = computed(() => {
  const parsed = parseDesign(design.value)
  return parsed.ok ? [] : parsed.errors
})
const canSave = computed(() => !saving.value && schemaErrors.value.length === 0 && contrast.value.errors.length === 0)

/** 見本は実際に効く重ね（全体の既定の上にこのデザイン）。全体の既定そのものの編集なら重ねない。 */
const previewDesign = computed(() => (isDefault.value || !store.defaultDesign ? design.value : mergeDesigns(store.defaultDesign.design, design.value)))

const heading = computed(() => (isDefault.value ? DEFAULT_DESIGN_LABEL : title.value.trim() || name.value))

async function save(next: 'draft' | 'active'): Promise<void> {
  if (!canSave.value) return
  saving.value = true
  saveError.value = null
  conflict.value = false
  savedMessage.value = null
  try {
    const result = await store.save(name.value, design.value, {
      title: isDefault.value && title.value.trim() === '' ? DEFAULT_DESIGN_LABEL : title.value,
      status: next,
      ...(baseRev.value !== undefined ? { baseRev: baseRev.value } : {}),
    })
    if (result.outcome === 'proposed') {
      savedMessage.value = '変更提案にしました。承認されると効きます。'
    } else {
      baseRev.value = result.node.rev
      status.value = result.node.status
      savedMessage.value =
        next === 'active'
          ? isDefault.value
            ? '保存しました。デザインを選んでいないノードすべてに効いています。'
            : '保存しました。このデザインを選んだノードに効いています。'
          : '下書きで保存しました。まだどのノードにも効きません。'
    }
    original.value = clone(design.value)
    originalTitle.value = title.value
    if (creating.value) {
      creating.value = false
      void router.replace({ path: route.path })
    }
  } catch (e) {
    if (isApiError(e) && e.code === 'REVISION_CONFLICT') {
      conflict.value = true
      saveError.value = 'ほかの人が先にこのデザインを保存しました。読み直すと、いまの値に戻ります（この画面の変更は消えます）。'
    } else {
      saveError.value = e instanceof Error ? e.message : String(e)
    }
  } finally {
    saving.value = false
  }
}

function discard(): void {
  design.value = clone(original.value)
  title.value = originalTitle.value
}

onBeforeRouteLeave(() => {
  if (dirty.value && !window.confirm('保存していない変更があります。捨てて移りますか？')) return false
  return true
})
</script>

<template>
  <div class="design-edit">
    <div class="inner">
      <header class="head">
        <RouterLink to="/settings#h-designs" class="back">← 設定</RouterLink>
        <h1 class="title">
          デザイン「{{ heading }}」
          <span v-if="status" class="status" :class="`status-${status}`">{{ STATUS_LABELS[status] }}</span>
          <span v-else-if="creating" class="status">まだ保存していません</span>
        </h1>
        <p class="path mono">/ops/design/{{ name }}<template v-if="!isDefault"> · タグ <code>design:{{ name }}</code> で選べます</template></p>
      </header>

      <p v-if="loading" class="note">読み込んでいます…</p>
      <p v-else-if="loadError" class="error" role="alert">{{ loadError }}</p>
      <template v-else>
        <div v-if="readErrors.length" class="read-errors" role="alert">
          <p>保存されているデザインを読めませんでした。標準から作り直せます。</p>
          <ul>
            <li v-for="message in readErrors" :key="message" class="mono">{{ message }}</li>
          </ul>
        </div>

        <label class="title-field">
          <span class="field-label">表題</span>
          <input v-model="title" class="input" type="text" maxlength="200" :placeholder="isDefault ? DEFAULT_DESIGN_LABEL : '例: 報告書'" />
        </label>

        <div class="layout">
          <section class="sample-pane" aria-label="見本">
            <DesignSample :design="previewDesign" :styles-of="design" />
            <div class="contrast" :class="{ bad: contrast.errors.length > 0, warn: contrast.errors.length === 0 && contrast.warnings.length > 0 }" aria-live="polite">
              <p v-if="contrast.errors.length === 0 && contrast.warnings.length === 0" class="contrast-ok">文字と地の差は十分です（4.5:1 以上）</p>
              <p v-for="line in contrast.errors" :key="`e-${line.label}`">{{ line.label }}が {{ line.ratio }}:1 です。3:1 以上でないと保存できません。</p>
              <p v-for="line in contrast.warnings" :key="`w-${line.label}`">{{ line.label }}が {{ line.ratio }}:1 です。4.5:1 未満は読みにくくなります。</p>
            </div>
            <p v-if="!isDefault && store.defaultDesign" class="note small">見本は全体の既定の上にこのデザインを重ねた見え方です。</p>
          </section>

          <section class="fields-pane" aria-label="項目">
            <DesignEditor v-model="design" />
            <BlockStyleEditor v-model="design" :saved-names="savedStyleNames" />
            <ul v-if="schemaErrors.length" class="read-errors">
              <li v-for="message in schemaErrors" :key="message" class="mono">{{ message }}</li>
            </ul>
          </section>
        </div>

        <footer class="save-bar">
          <p class="save-state" role="status">
            <template v-if="saveError">{{ saveError }}</template>
            <template v-else-if="dirty">保存していない変更があります</template>
            <template v-else-if="savedMessage">{{ savedMessage }}</template>
          </p>
          <div class="save-actions">
            <button v-if="conflict" type="button" class="btn btn-secondary" @click="load">読み直す</button>
            <button type="button" class="btn btn-ghost" :disabled="!dirty || saving" @click="discard">変更を捨てる</button>
            <button v-if="!isDefault" type="button" class="btn btn-secondary" :disabled="!canSave" @click="save('draft')">下書きで保存</button>
            <button type="button" class="btn btn-primary" :disabled="!canSave" @click="save('active')">{{ saving ? '保存しています…' : '保存して使う' }}</button>
          </div>
        </footer>
      </template>
    </div>
  </div>
</template>

<style scoped>
.design-edit {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.inner {
  max-width: var(--size-page);
  margin: 0 auto;
  padding: var(--space-4) var(--space-4) 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.head {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.back {
  align-self: flex-start;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  overflow-wrap: anywhere;
}
.status {
  margin-left: var(--space-2);
  font-size: var(--text-2xs);
  font-weight: var(--weight-ui-label);
  padding: 0 var(--space-1);
  border-radius: var(--radius-sm);
  border: var(--border-hairline) solid var(--color-rule-2);
  color: var(--color-ink-2);
  vertical-align: middle;
}
.path {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.mono {
  font-family: var(--font-mono);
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
.read-errors {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: var(--border-hairline) solid var(--color-rubric);
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  color: var(--color-rubric);
}
.read-errors p {
  margin: 0 0 var(--space-1);
}
.read-errors ul {
  margin: 0;
  padding-left: var(--space-4);
}
.title-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  max-width: 420px;
}
.field-label {
  font-size: var(--text-sm);
  font-weight: var(--weight-ui-strong);
}
/* 広い画面は 項目 ｜ 見本。見本は追いかけて見えるように上に貼る */
.layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
  gap: var(--space-8);
  align-items: start;
}
.fields-pane {
  order: 1;
  min-width: 0;
}
.sample-pane {
  order: 2;
  position: sticky;
  top: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}
.contrast {
  padding: var(--space-2) var(--space-3);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.contrast p {
  margin: 0;
}
/* 保存できない・読みにくいは朱の枠と文言（色だけに頼らない） */
.contrast.bad,
.contrast.warn {
  border-color: var(--color-rubric);
  color: var(--color-ink);
}
.contrast.bad {
  border-width: 2px;
}
.save-bar {
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
  margin: 0 calc(-1 * var(--space-4));
  padding: var(--space-3) var(--space-4);
  background: var(--color-desk);
  border-top: var(--border-hairline) solid var(--color-rule);
}
.save-state {
  margin: 0;
  flex: 1 1 14rem;
  font-size: var(--text-sm);
  color: var(--color-ink);
}
.save-actions {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.save-actions .btn {
  min-height: var(--size-tap);
}
@media (max-width: 900px) {
  /* スマホは見本を上に固定（画面の 4 割まで）、項目を下に */
  .layout {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-4);
  }
  .sample-pane {
    order: 0;
    top: 0;
    z-index: 1;
    max-height: 36vh;
    overflow-y: auto;
    margin: 0 calc(-1 * var(--space-4));
    padding: var(--space-2) var(--space-4);
    background: var(--color-desk);
    border-bottom: var(--border-hairline) solid var(--color-rule);
  }
}
@media (max-width: 720px) {
  .input {
    font-size: var(--doc-base);
  }
  /* 下のタブバーと重なるので、保存の帯は詰めて項目の見える高さを残す */
  .save-bar {
    padding: var(--space-2) var(--space-4);
    gap: var(--space-1);
  }
  .save-state:empty {
    display: none;
  }
}
</style>
