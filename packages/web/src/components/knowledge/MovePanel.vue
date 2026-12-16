<script setup lang="ts">
import { MOVE_MAX_WRITES, validateNodePath, type MoveNodeResponse, type MovePlan, type NodeMeta } from '@synapstor/shared'
import { computed, ref, watch } from 'vue'

import { api } from '@/api'

/**
 * ノードを移す（パスを変える、decisions §31）。本文の右上の「移す…」から開く。
 *
 * 2 段に分けるのは、移動は書き換える範囲が見えにくいため: 子のノードも動き、ほかのノードの本文のリンクも
 * 書き換わる。先に「確かめる」で計画（何がどこへ動き、どのノードのリンクを何個直すか、何が危ないか）を見せ、
 * それを読んでから「移す」を押してもらう。計画を見たあとで入力を変えたら、もう一度確かめるまで押せない。
 *
 * 木をドラッグして移す操作は作らない。スマホで誤って動かしやすく、計画を見ずに書き換わってしまうため。
 */

const props = defineProps<{ node: NodeMeta }>()
const emit = defineEmits<{ close: []; moved: [path: string] }>()

const newPath = ref(props.node.path)
const withChildren = ref(true)
const rewriteLinks = ref(true)
const reason = ref('')
const confirmed = ref(false)

const checking = ref(false)
const moving = ref(false)
const error = ref<string | null>(null)
const result = ref<MoveNodeResponse | null>(null)
/** 計画を作ったときの入力。今の入力と違えば計画は古い。 */
const planKey = ref('')

const inputKey = computed(() => JSON.stringify([newPath.value.trim(), withChildren.value, rewriteLinks.value]))
const plan = computed<MovePlan | null>(() => (result.value && planKey.value === inputKey.value ? result.value.plan : null))
const pathProblem = computed(() => {
  const value = newPath.value.trim()
  if (value === '' || value === props.node.path) return null
  return validateNodePath(value)
})
const needsConfirm = computed(() => plan.value?.warnings.some((w) => w.confirm) ?? false)
const canMove = computed(
  () => plan.value !== null && plan.value.blocked.length === 0 && !plan.value.too_many && (!needsConfirm.value || confirmed.value) && !moving.value,
)
const linkTotal = computed(() => (plan.value ? plan.value.moves.reduce((n, m) => n + m.links, 0) + plan.value.rewrites.reduce((n, r) => n + r.links, 0) : 0))

watch(inputKey, () => {
  confirmed.value = false
  error.value = null
})

async function check(): Promise<void> {
  const target = newPath.value.trim()
  if (!target || target === props.node.path || pathProblem.value || checking.value) return
  checking.value = true
  error.value = null
  const key = inputKey.value
  try {
    result.value = await api().moveNode(props.node.id, {
      base_rev: props.node.rev,
      new_path: target,
      with_children: withChildren.value,
      rewrite_links: rewriteLinks.value,
      dry_run: true,
    })
    planKey.value = key
  } catch (e) {
    result.value = null
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    checking.value = false
  }
}

async function move(): Promise<void> {
  if (!canMove.value || !plan.value) return
  moving.value = true
  error.value = null
  try {
    await api().moveNode(props.node.id, {
      base_rev: props.node.rev,
      new_path: plan.value.to,
      with_children: withChildren.value,
      rewrite_links: rewriteLinks.value,
      ...(reason.value.trim() ? { reason: reason.value.trim() } : {}),
      ...(confirmed.value ? { confirm: true } : {}),
    })
    emit('moved', plan.value.to)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    moving.value = false
  }
}
</script>

<template>
  <form id="move-panel" class="move-panel" @submit.prevent="plan ? move() : check()">
    <p class="title">このナレッジを移しますか</p>
    <p class="text">
      パスを変えます。id は変わらないので、id で書いたリンクと画面の URL はそのまま届きます。版はすべて残り、
      ほかのエージェントが古いパスを引くと、移した先が伝わります。
    </p>

    <div class="field">
      <label for="move-path">移動先のパス</label>
      <input
        id="move-path"
        v-model="newPath"
        class="input mono"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        :aria-invalid="pathProblem !== null"
        aria-describedby="move-path-hint"
      />
      <span id="move-path-hint" class="hint" :class="{ bad: pathProblem }">{{ pathProblem ?? '小文字・数字・かな漢字と . _ -。/ で段を区切ります' }}</span>
    </div>

    <div class="options">
      <label class="option"><input v-model="withChildren" type="checkbox" /> 下のノードもまとめて移す</label>
      <label class="option"><input v-model="rewriteLinks" type="checkbox" /> このノードを指しているリンクを書き換える</label>
    </div>

    <section v-if="plan" class="plan" aria-live="polite" aria-label="移動の計画">
      <p class="plan-summary">
        <span class="tnum">{{ plan.moves.length }}</span> 件を移し、<template v-if="rewriteLinks"
          ><span class="tnum">{{ plan.rewrites.length }}</span> 件のノードでリンク <span class="tnum">{{ linkTotal }}</span> 個を書き換えます。</template
        ><template v-else>リンクは書き換えません。</template>
      </p>

      <ul class="plan-list" aria-label="移すノード">
        <li v-for="item in plan.moves.slice(0, 20)" :key="item.id" class="plan-row">
          <span class="from mono">{{ item.from }}</span>
          <span class="arrow" aria-hidden="true">→</span>
          <span class="to mono">{{ item.to }}</span>
          <span v-if="item.links" class="links tnum">リンク {{ item.links }}</span>
        </li>
        <li v-if="plan.moves.length > 20" class="more tnum">ほか {{ plan.moves.length - 20 }} 件</li>
      </ul>

      <template v-if="plan.rewrites.length">
        <p class="plan-head">リンクだけを書き換えるノード</p>
        <ul class="plan-list" aria-label="リンクを書き換えるノード">
          <li v-for="item in plan.rewrites.slice(0, 20)" :key="item.id" class="plan-row">
            <span class="to mono">{{ item.path }}</span>
            <span class="links tnum">リンク {{ item.links }}</span>
          </li>
          <li v-if="plan.rewrites.length > 20" class="more tnum">ほか {{ plan.rewrites.length - 20 }} 件</li>
        </ul>
      </template>

      <p v-if="plan.children_left" class="note">下のノード {{ plan.children_left }} 件は今の場所に残ります。</p>

      <ul v-if="plan.blocked.length || plan.too_many || plan.warnings.length" class="warnings" role="alert">
        <li v-for="item in plan.blocked" :key="`b-${item.from}`" class="warning bad">
          <span class="mono">{{ item.to }}</span> は既に使われています（移せません）
        </li>
        <li v-if="plan.too_many" class="warning bad">一度に書けるのは {{ MOVE_MAX_WRITES }} 件までです。小さく分けて移すか、リンクの書き換えを外してください</li>
        <li v-for="item in plan.warnings" :key="`w-${item.code}-${item.id}`" class="warning" :class="{ strong: item.confirm }">
          <span class="mono">{{ item.path }}</span>: {{ item.message }}
        </li>
      </ul>

      <label v-if="needsConfirm" class="option confirm"><input v-model="confirmed" type="checkbox" /> 上の注意を読み、承知のうえで移す</label>

      <div class="field">
        <label for="move-reason">理由（任意）</label>
        <input id="move-reason" v-model="reason" class="input" maxlength="500" :placeholder="`移動: ${plan.from} → ${plan.to}`" />
      </div>
    </section>

    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <div class="buttons">
      <button v-if="!plan" type="submit" class="btn btn-primary" :disabled="checking || !newPath.trim() || newPath.trim() === node.path || pathProblem !== null">
        {{ checking ? '確かめています…' : '確かめる' }}
      </button>
      <template v-else>
        <button type="submit" class="btn btn-primary" :disabled="!canMove">{{ moving ? '移しています…' : '移す' }}</button>
        <button type="button" class="btn btn-secondary" :disabled="checking" @click="check">確かめ直す</button>
      </template>
      <button type="button" class="btn btn-ghost" @click="emit('close')">やめる</button>
    </div>
  </form>
</template>

<style scoped>
.move-panel {
  margin-top: var(--space-4);
  padding: var(--space-3) var(--space-4);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-left: var(--border-marker) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
}
.move-panel p {
  margin: 0 0 var(--space-2);
}
.title {
  color: var(--color-ink);
  font-weight: var(--weight-ui-strong);
}
.text,
.note,
.hint {
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.field {
  margin-bottom: var(--space-3);
}
.hint {
  display: block;
  margin-top: var(--space-1);
  font-size: var(--text-xs);
}
.hint.bad,
.error,
.warning.bad {
  color: var(--color-rubric);
}
.mono {
  font-family: var(--font-mono);
}
.options {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}
.option {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
}
.option input {
  margin-top: 0.2em;
  flex: none;
}
.plan {
  margin-bottom: var(--space-3);
  padding-top: var(--space-3);
  border-top: var(--border-hairline) solid var(--color-rule-2);
}
.plan-summary {
  color: var(--color-ink);
}
.plan-head {
  margin-top: var(--space-3) !important;
  color: var(--color-muted);
  font-size: var(--text-xs);
}
.plan-list {
  margin: 0 0 var(--space-3);
  padding: 0;
  list-style: none;
  max-height: 16rem;
  overflow-y: auto;
}
.plan-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--space-2);
  padding: var(--space-1) 0;
  border-bottom: var(--border-hairline) solid var(--color-rule);
  font-size: var(--text-xs);
}
.from {
  color: var(--color-muted);
  text-decoration: line-through;
  overflow-wrap: anywhere;
}
.to {
  color: var(--color-ink);
  overflow-wrap: anywhere;
}
.arrow {
  color: var(--color-muted);
}
.links,
.more {
  color: var(--color-muted);
  font-size: var(--text-xs);
}
.links {
  margin-left: auto;
}
.warnings {
  margin: var(--space-3) 0;
  padding: 0;
  list-style: none;
}
.warning {
  padding: var(--space-1) 0;
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.warning.strong {
  color: var(--color-ink);
}
.confirm {
  margin-bottom: var(--space-3);
}
.buttons {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
