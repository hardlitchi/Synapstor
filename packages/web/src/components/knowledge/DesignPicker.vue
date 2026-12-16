<script setup lang="ts">
import { DEFAULT_DESIGN_NAME, DESIGN_NAME_PATTERN, DESIGN_PATH_PREFIX, DESIGN_TAG_NS, designNameFromPath, type NodeMeta } from '@synapstor/shared'
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'

import { api } from '@/api'
import { DEFAULT_DESIGN_LABEL } from '@/composables/useFormat'
import { designNameForNode, suggestDesignName } from '@/render/designForm'
import { useDesignStore } from '@/stores/design'

/**
 * 情報欄の「この文書のデザイン」（decisions §42）。選ぶのはタグ design:<name> の付け替えで、ふつうの更新 API を通す
 * （他人のノード・保護されたノードなら、既存の流れどおり変更提案になる）。
 * 「このノード用に作る」は、今効いているデザイン（全体の既定とタグを重ねたもの）を新しい名前で写し、タグを付けて編集画面へ進む。
 * ノードに固有の上書きを持たせない代わりの入口（team/09 §1）。
 */
const props = defineProps<{ node: NodeMeta }>()
const emit = defineEmits<{ changed: [] }>()

const router = useRouter()
const store = useDesignStore()
void store.ensure()

const resolved = computed(() => store.resolve(props.node.tags))
const selected = computed(() => resolved.value.requested ?? '')
const options = computed(() => store.designs.filter((view) => view.name !== DEFAULT_DESIGN_NAME))

const busy = ref(false)
const message = ref<string | null>(null)
const error = ref<string | null>(null)

/** タグ design:* を外して、選んだものを 1 つだけ付ける（最初の 1 つしか効かないので重ねない）。 */
function tagsWith(name: string | null): string[] {
  const prefix = `${DESIGN_TAG_NS}:`
  const rest = props.node.tags.filter((tag) => !tag.startsWith(prefix))
  return name ? [...rest, `${prefix}${name}`] : rest
}

async function applyTags(name: string | null, reason: string): Promise<'applied' | 'proposed'> {
  const result = await api().mutateNode(props.node.id, { base_rev: props.node.rev, tags: tagsWith(name), reason })
  return result.outcome
}

async function choose(event: Event): Promise<void> {
  const value = (event.target as HTMLSelectElement).value
  if (value === selected.value || busy.value) return
  busy.value = true
  message.value = null
  error.value = null
  try {
    const outcome = await applyTags(value === '' ? null : value, value === '' ? 'デザインを全体の既定に戻す' : `デザイン「${value}」を選ぶ`)
    message.value = outcome === 'proposed' ? '変更提案にしました。承認されるとデザインが変わります。' : null
    emit('changed')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

/** 「このノード用に作る」の名前の欄。開いたときに使われていない名前を提案する。 */
const creating = ref(false)
const newName = ref('')
const taken = ref<Set<string>>(new Set())

async function startCreate(): Promise<void> {
  error.value = null
  try {
    const { items } = await api().listNodes({ path_prefix: DESIGN_PATH_PREFIX, status: ['draft', 'active', 'deprecated'], limit: 100 })
    taken.value = new Set(items.map((item) => designNameFromPath(item.path)).filter((name): name is string => name !== null))
    newName.value = suggestDesignName(designNameForNode(props.node.path), new Set([...taken.value, DEFAULT_DESIGN_NAME]))
    creating.value = true
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

const nameProblem = computed(() => {
  if (!DESIGN_NAME_PATTERN.test(newName.value)) return '英小文字・数字・ハイフン（40 字まで）'
  if (newName.value === DEFAULT_DESIGN_NAME || taken.value.has(newName.value)) return 'その名前は使われています'
  return null
})

async function createForNode(): Promise<void> {
  if (nameProblem.value || busy.value) return
  busy.value = true
  error.value = null
  message.value = null
  try {
    const name = newName.value
    await store.save(name, resolved.value.design, { title: `${props.node.title ?? props.node.path} 用`, status: 'active' })
    const outcome = await applyTags(name, `このノード用のデザイン「${name}」を作って選ぶ`)
    creating.value = false
    emit('changed')
    if (outcome === 'proposed') {
      message.value = `デザイン「${name}」を作りました。このノードへのタグの付け替えは変更提案になりました（承認されると効きます）。`
      return
    }
    void router.push(`/settings/design/${name}`)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="block design-picker">
    <h2 class="kicker">この文書のデザイン</h2>
    <label class="sr-only" :for="`design-${node.id}`">この文書のデザイン</label>
    <select :id="`design-${node.id}`" class="input select" :value="selected" :disabled="busy || node.status === 'archived'" @change="choose">
      <option value="">{{ DEFAULT_DESIGN_LABEL }}に従う</option>
      <option v-for="view in options" :key="view.name" :value="view.name">{{ view.title ?? view.name }}（{{ view.name }}）</option>
      <option v-if="resolved.missing && resolved.requested !== null" :value="resolved.requested" disabled>{{ resolved.requested }}（見つかりません）</option>
    </select>
    <p v-if="resolved.missing" class="missing">
      タグ <code>design:{{ resolved.requested }}</code> のデザインが見つからないため、{{ DEFAULT_DESIGN_LABEL }}で表示しています。
    </p>
    <p v-if="message" class="note" role="status">{{ message }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div class="actions">
      <RouterLink v-if="resolved.applied" :to="`/settings/design/${resolved.applied}`" class="link">このデザインを編集</RouterLink>
      <button v-if="!creating && node.status !== 'archived'" type="button" class="btn btn-ghost make" :disabled="busy" @click="startCreate">このノード用に作る</button>
    </div>
    <form v-if="creating" class="create" @submit.prevent="createForNode">
      <label class="create-label" :for="`design-new-${node.id}`">今の見た目を写して作る名前</label>
      <input :id="`design-new-${node.id}`" v-model="newName" class="input mono" type="text" maxlength="40" autocapitalize="off" autocomplete="off" spellcheck="false" />
      <p v-if="nameProblem" class="error">{{ nameProblem }}</p>
      <div class="create-actions">
        <button type="submit" class="btn btn-primary" :disabled="nameProblem !== null || busy">作って編集へ</button>
        <button type="button" class="btn btn-ghost" @click="creating = false">やめる</button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.design-picker {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.select {
  width: 100%;
  min-height: var(--size-tap);
}
.missing,
.note {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.error {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-rubric);
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}
.make {
  min-height: var(--size-tap);
}
.create {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.create-label {
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.create-actions {
  display: flex;
  gap: var(--space-1);
  flex-wrap: wrap;
}
.mono {
  font-family: var(--font-mono);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
@media (max-width: 720px) {
  .input {
    font-size: var(--doc-base);
  }
}
</style>
