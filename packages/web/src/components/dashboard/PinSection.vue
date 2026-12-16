<script setup lang="ts">
import { computed } from 'vue'

import { usePins } from '@/composables/usePins'
import { kindLabel, LIFECYCLE_LABELS, relativeTime, TODO_STATE_LABELS } from '@/composables/useFormat'

/**
 * 状況画面のピンの棚（decisions §45）。人がノード画面の「ピン止め」で置いた「いま気にしているもの」を一番上に並べる。
 * 外すのは 1 タップで、版は作らない。0 件なら何も出さない（空の棚を毎回見せても目が滑るだけ）。
 * 上限は 7 件。棚が第二の積み上がりにならないよう、スマホの 1 画面に収まる数で止める（反対役の指摘）。
 */
defineProps<{ now: number }>()
const pins = usePins()
const list = computed(() => pins.items.value)
</script>

<template>
  <section v-if="list.length > 0" class="pins" aria-labelledby="h-pins">
    <div class="pins-head">
      <h2 id="h-pins" class="kicker">ピン止め</h2>
      <span class="count tnum">{{ list.length }} / {{ pins.limit.value }}</span>
    </div>
    <ul class="pin-list" role="list">
      <li v-for="item in list" :key="item.id" class="pin" :class="{ retired: item.status === 'deprecated', done: item.state === 'done' }">
        <RouterLink :to="`/n/${item.id}`" class="pin-link">
          <span class="pin-top">
            <span class="pin-title">{{ item.title ?? item.path }}</span>
            <span v-if="item.state" class="badge" :class="`state-${item.state}`">{{ TODO_STATE_LABELS[item.state] }}</span>
            <span v-else class="badge">{{ kindLabel(item.kind) }}</span>
            <span v-if="item.lifecycle" class="badge">引退（{{ LIFECYCLE_LABELS[item.lifecycle] }}）</span>
          </span>
          <span class="pin-foot tnum">{{ relativeTime(item.updated_at, now) }}に更新</span>
        </RouterLink>
        <button type="button" class="unpin" :disabled="pins.busy.value" :aria-label="`${item.title ?? item.path} のピンを外す`" title="ピンを外す" @click="pins.unpin(item.id)">✕</button>
      </li>
    </ul>
    <p v-if="pins.error.value" class="error" role="alert">{{ pins.error.value }}</p>
  </section>
</template>

<style scoped>
.pins {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.pins-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
}
.kicker {
  margin: 0;
}
.count {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.pin-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-2);
}
.pin {
  display: flex;
  align-items: stretch;
  border: var(--border-hairline) solid var(--color-rule);
  border-left: var(--border-marker) solid var(--color-accent);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
}
/* 引退・完了したものは外されるまで残すが、退かせる（外すかどうかは置いた人が決める） */
.pin.retired,
.pin.done {
  border-left-color: var(--color-rule-2);
}
.pin.retired .pin-title,
.pin.done .pin-title {
  color: var(--color-muted);
}
.pin-link {
  flex: 1;
  min-width: 0;
  padding: var(--space-2) var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  color: var(--color-ink);
  text-decoration: none;
}
.pin-top {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
}
.pin-title {
  flex: 1 1 12em;
  min-width: 0;
  font-weight: var(--weight-ui-strong);
}
.badge {
  flex: none;
  font-size: var(--text-2xs);
  color: var(--color-ink-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.badge.state-blocked {
  border-color: var(--color-rubric);
  color: var(--color-rubric);
}
.pin-foot {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.unpin {
  flex: none;
  min-width: var(--size-tap);
  min-height: var(--size-tap);
  background: transparent;
  border: none;
  color: var(--color-muted);
  cursor: pointer;
  font-size: var(--text-sm);
}
.unpin:hover {
  color: var(--color-ink);
}
.error {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-rubric);
}
</style>
