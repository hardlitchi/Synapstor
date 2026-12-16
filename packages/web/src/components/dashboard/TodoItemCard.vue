<script setup lang="ts">
import { DECISION_OVERDUE_DAYS, type Actor, type TodoView } from '@synapstor/shared'

import ActorLabel from '@/components/common/ActorLabel.vue'
import { formatDateTime, relativeTime } from '@/composables/useFormat'

/**
 * 状況画面の ToDo の 1 枚。「あなたの番」と「ほかの ToDo」の両方で同じ見た目にするため切り出した。
 * 長く動いていないものは「N 日動きなし」を添えて薄くするだけで、状態は変えない（寝かせるのも人の判断のうち）。
 * 人の番で期限（decisions §58、7 日）を過ぎたものは逆に朱で目立たせる。薄くすると、エージェントを止めている
 * 判断ほど目に入らなくなるため。自動で推奨案を採ることはしない（不可逆な判断を黙って進めない）。
 */
defineProps<{
  item: TodoView
  now: number
  mine: boolean
  badge: string | null
  staleDays: number | null
  /** 人の番の判断が期限を過ぎた日数（decisionOverdueDays）。過ぎていなければ null か省略。 */
  overdueDays?: number | null
  holderSponsor?: Actor
}>()
defineEmits<{ (e: 'edit'): void; (e: 'delete'): void }>()
</script>

<template>
  <div class="item-card" :class="{ mine, stale: staleDays !== null && overdueDays == null, overdue: overdueDays != null, [`state-${item.state}`]: true }">
    <RouterLink :to="`/n/${item.id}`" class="item-link">
      <span class="item-top">
        <span class="item-title">{{ item.title ?? item.path }}</span>
        <span v-if="item.is_quick_memo" class="badge memo-badge">メモ</span>
        <span v-if="badge" class="badge" :class="{ 'mine-badge': mine }">{{ badge }}</span>
        <span v-if="item.prio" class="badge tnum">{{ item.prio.toUpperCase() }}</span>
        <span
          v-if="overdueDays != null"
          class="badge overdue-badge tnum"
          :title="`人の判断で ${overdueDays} 日止まっています（期限 ${DECISION_OVERDUE_DAYS} 日）。推奨案があればそれで決めるか、要らなければ引退させてください`"
        >判断 {{ overdueDays }} 日待ち</span>
      </span>
      <span class="item-tldr">{{ item.tldr }}</span>
      <span class="item-foot tnum">
        <span v-if="item.project">{{ item.project }}</span>
        <template v-if="item.holder">
          <span v-if="item.project" class="sep">·</span>
          <span>担当 <ActorLabel :actor="item.holder" :sponsor="holderSponsor" /></span>
        </template>
        <span v-if="item.project || item.holder" class="sep">·</span>
        <span v-if="overdueDays != null" class="overdue-note" :title="formatDateTime(item.updated_at)">{{ relativeTime(item.updated_at, now) }}から止まっています</span>
        <span v-else-if="staleDays !== null" class="stale-note" :title="formatDateTime(item.updated_at)">{{ staleDays }} 日動きなし</span>
        <span v-else :title="formatDateTime(item.updated_at)">{{ relativeTime(item.updated_at, now) }}に更新</span>
      </span>
    </RouterLink>
    <div v-if="item.is_quick_memo" class="item-actions">
      <button type="button" class="btn-icon" title="メモを編集" aria-label="メモを編集" @click.stop="$emit('edit')">✎</button>
      <button type="button" class="btn-icon delete-icon" title="メモを削除" aria-label="メモを削除" @click.stop="$emit('delete')">✕</button>
    </div>
  </div>
</template>

<style scoped>
.item-card {
  position: relative;
  display: flex;
  align-items: stretch;
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  color: var(--color-ink);
  transition: border-color 0.15s;
}
.item-card:hover {
  border-color: var(--color-control);
}
.item-card.state-blocked {
  border-left: var(--border-marker) solid var(--color-rubric);
}
.item-card.mine {
  border-color: var(--color-accent);
}
.item-card.mine.state-blocked {
  border-left-color: var(--color-rubric);
}
/* 長く動いていないものは退かせる。消さないのは、寝かせたのか忘れたのかを決めるのは人だから */
.item-card.stale .item-title,
.item-card.stale .item-tldr {
  color: var(--color-muted);
}
.item-link {
  flex: 1;
  min-width: 0;
  padding: var(--space-3) var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  color: inherit;
  text-decoration: none;
}
.item-top {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
}
.item-title {
  flex: 1 1 12em;
  min-width: 0;
  font-weight: var(--weight-ui-strong);
  font-size: var(--text-md);
}
.badge {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--color-ink-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.memo-badge {
  border-color: var(--color-control);
  color: var(--color-control);
}
.mine-badge {
  border-color: var(--color-accent);
  color: var(--color-accent-d);
}
.item-tldr {
  font-size: var(--text-sm);
  color: var(--color-ink-2);
}
.item-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.stale-note {
  color: var(--color-ink-2);
}
/* 期限切れの判断は朱の枠と文字だけ（design.md: 朱は注意。塗りにはしない） */
.item-card.overdue {
  border-color: var(--color-rubric);
}
.overdue-badge {
  color: var(--color-rubric);
  border-color: var(--color-rubric);
}
.overdue-note {
  color: var(--color-rubric);
}
.sep {
  color: var(--color-rule-2);
  margin: 0 var(--space-1);
}
.item-actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding-right: var(--space-2);
}
.btn-icon {
  background: transparent;
  border: none;
  color: var(--color-muted);
  cursor: pointer;
  padding: var(--space-1);
  font-size: var(--text-sm);
  border-radius: var(--radius-sm);
  min-height: var(--size-tap);
  min-width: var(--size-tap);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.btn-icon:hover {
  color: var(--color-ink);
  background: var(--color-desk);
}
.btn-icon.delete-icon:hover {
  color: var(--color-rubric);
}
</style>
