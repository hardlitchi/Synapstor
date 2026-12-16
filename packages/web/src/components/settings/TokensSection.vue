<script setup lang="ts">
import type { Actor, ApiTokenSummary, UserSummary } from '@synapstor/shared'
import { computed, ref, watch } from 'vue'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import { formatDateTime, relativeTime } from '@/composables/useFormat'

/**
 * 設定の「接続トークン」節（decisions §30）。
 * 有効な接続トークン（api_tokens）の一覧と、エージェントトークンの所有者（issued_by）の設定・変更。
 * 所有者の変更はオーナーだけが行える。過去の版の sponsor は追記専用の原則どおり変えない。
 */

const props = defineProps<{
  tokens: ApiTokenSummary[]
  users: UserSummary[]
  isOwner: boolean
}>()

const emit = defineEmits<{
  changed: []
}>()

const drafts = ref<Record<string, string>>({})
const busy = ref<string | null>(null)
const error = ref<string | null>(null)
const result = ref<string | null>(null)

const activeUsers = computed(() => props.users.filter((u) => u.status === 'active'))
const userMap = computed(() => new Map(props.users.map((u) => [u.actor, u])))

function displayNameOf(actor: Actor | null): string | null {
  if (!actor) return null
  return userMap.value.get(actor)?.display_name ?? null
}

function isSuspendedUser(actor: Actor | null): boolean {
  if (!actor) return false
  return userMap.value.get(actor)?.status === 'suspended'
}

/** 一覧が読み直されたとき、選択欄の値を現在の所有者（有効なメンバーのとき）に揃える。 */
watch(
  [() => props.tokens, activeUsers],
  ([list, active]) => {
    const activeActors = new Set(active.map((u) => u.actor))
    const next: Record<string, string> = {}
    for (const token of list) {
      if (busy.value === token.id && drafts.value[token.id] !== undefined) {
        next[token.id] = drafts.value[token.id]!
      } else {
        next[token.id] = token.issued_by && activeActors.has(token.issued_by) ? token.issued_by : ''
      }
    }
    drafts.value = next
  },
  { immediate: true },
)

function canSave(token: ApiTokenSummary): boolean {
  if (token.role !== 'agent') return false
  const selected = drafts.value[token.id] ?? ''
  return selected.length > 0 && selected !== (token.issued_by ?? '')
}

async function saveOwner(token: ApiTokenSummary): Promise<void> {
  const selected = drafts.value[token.id] as Actor | '' | undefined
  if (!selected || !canSave(token) || busy.value) return
  busy.value = token.id
  error.value = null
  result.value = null
  const hadOwner = token.issued_by !== null
  try {
    await api().updateTokenOwner(token.id, selected)
    const label = displayNameOf(selected)
    const ownerLabel = label ? `${label}（${selected}）` : selected
    result.value = `${token.actor} の所有者を ${ownerLabel} に${hadOwner ? '変更しました' : '設定しました'}。`
    emit('changed')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <section class="block" aria-labelledby="h-tokens">
    <h2 id="h-tokens" class="kicker">接続トークン</h2>
    <p class="note">
      MCP や CLI から接続するためのトークンです。エージェントトークンの所有者を設定・変更すると、これからの操作の所属とメンバー停止時の一括失効に反映されます（過去の版の履歴は変わりません）。
      <template v-if="!isOwner">所有者の設定・変更はオーナーだけが行えます。</template>
    </p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="result" class="note" role="status">{{ result }}</p>
    <p v-if="tokens.length === 0" class="note">有効な接続トークンはありません</p>
    <ul v-else class="grants">
      <li v-for="token in tokens" :key="token.id" class="grant">
        <div class="grant-main">
          <p class="grant-name">
            <ActorLabel :actor="token.actor" :sponsor="token.issued_by" :display-name="displayNameOf(token.actor)" />
            <span v-if="token.role === 'human'" class="self">人トークン</span>
            <span v-else-if="!token.issued_by" class="member-status pending">所有者未設定</span>
          </p>
          <dl class="grant-meta">
            <dt>ID</dt>
            <dd class="mono">{{ token.actor }}</dd>
            <dt>所有者</dt>
            <dd>
              <template v-if="token.issued_by">
                <ActorLabel :actor="token.issued_by" :display-name="displayNameOf(token.issued_by)" />
                <span v-if="isSuspendedUser(token.issued_by)" class="member-status suspended">停止中</span>
              </template>
              <template v-else>未設定</template>
            </dd>
            <template v-if="token.host">
              <dt>端末</dt>
              <dd>{{ token.host }}</dd>
            </template>
            <template v-if="token.label">
              <dt>ラベル</dt>
              <dd>{{ token.label }}</dd>
            </template>
            <dt>発行</dt>
            <dd class="tnum">{{ formatDateTime(token.created_at) }}</dd>
            <dt>最後に使った</dt>
            <dd class="tnum">{{ token.last_used_at ? relativeTime(token.last_used_at) : 'まだ使われていません' }}</dd>
          </dl>
        </div>
        <form v-if="isOwner && token.role === 'agent'" class="row-actions owner-form" @submit.prevent="saveOwner(token)">
          <label class="sr-only" :for="`token-owner-${token.id}`">{{ token.actor }} の所有者</label>
          <select
            :id="`token-owner-${token.id}`"
            v-model="drafts[token.id]"
            class="input owner-select"
            :disabled="busy === token.id || activeUsers.length === 0"
          >
            <option value="" disabled>所有者を選ぶ…</option>
            <option v-for="user in activeUsers" :key="user.actor" :value="user.actor">
              {{ user.display_name }}（{{ user.actor }}）
            </option>
          </select>
          <button type="submit" class="btn btn-secondary" :disabled="busy === token.id || !canSave(token)">
            {{ busy === token.id ? '保存しています…' : token.issued_by ? '変更する' : '設定する' }}
          </button>
        </form>
      </li>
    </ul>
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
.error {
  margin: 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}
.grants {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.grant {
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
  justify-content: space-between;
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
}
.grant-main {
  min-width: 0;
}
.grant-name {
  margin: 0 0 var(--space-1);
  font-weight: var(--weight-ui-strong);
}
.self {
  margin-left: var(--space-1);
  font-size: var(--text-2xs);
  font-weight: normal;
  color: var(--color-muted);
}
.member-status {
  margin-left: var(--space-1);
  font-size: var(--text-2xs);
  font-weight: var(--weight-ui-label);
  padding: 0 var(--space-1);
  border-radius: var(--radius-sm);
  border: var(--border-hairline) solid var(--color-rule-2);
}
.member-status.pending {
  color: var(--color-accent-d);
  border-color: var(--color-accent);
}
.member-status.suspended {
  color: var(--color-rubric);
  border-color: var(--color-rubric);
}
.mono {
  font-family: var(--font-mono);
}
.grant-meta {
  margin: 0;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 2px var(--space-3);
  font-size: var(--text-xs);
}
.grant-meta dt {
  color: var(--color-muted);
}
.grant-meta dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
  justify-content: flex-end;
}
.owner-select {
  flex: 0 1 auto;
  width: auto;
  max-width: 100%;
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
  .grant {
    flex-direction: column;
  }
  .row-actions {
    align-self: stretch;
    justify-content: flex-start;
  }
  .owner-select {
    flex: 1 1 auto;
    min-width: 0;
  }
  /* iOS の Safari は 16px 未満の入力欄に触れると画面を拡大するので、スマホでは文書の本文の大きさにする */
  .input {
    font-size: var(--doc-base);
  }
}
</style>
