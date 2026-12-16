<script setup lang="ts">
import type { SessionView } from '@synapstor/shared'
import { remoteSessionUrl } from '@synapstor/shared'

import ActorLabel from '@/components/common/ActorLabel.vue'
import { formatDateTime, LIVENESS_LABELS, relativeTime } from '@/composables/useFormat'
import VendorBadge from './VendorBadge.vue'
import WorktreeLine from './WorktreeLine.vue'

/**
 * セッション 1 つ。「誰が・何を・いまどうか」を 3 行で読めるようにする。
 * 生死（作業中 / 停止? / 終了）はサーバーが last_seen_at から決めた liveness をそのまま出す
 * （画面の時計で判定し直すと、端末の時刻のずれで表示が食い違うため）。
 */
defineProps<{
  session: SessionView
  /** 関係する project / app の表示名（id から引いたもの）。 */
  projectName: string | null
  now: number
}>()

/**
 * エージェントが自分で報告していないセッション（ツールの呼び出しやフックから記録したもの）は、題名が
 * 「〜の作業（自動）」のように中身を表さないことがある。報告の質が違うと分かるよう、始めかたを添える。
 */
const SOURCE_LABELS = { auto: '自動で記録', hook: 'フックで記録' } as const
const SOURCE_HINTS = {
  auto: 'エージェントが report_status を呼ぶ前に、ツールの呼び出しから記録しました',
  hook: 'エージェントのフック（synapstor connect で登録）から記録しました',
} as const
</script>

<template>
  <article class="session" :class="`live-${session.liveness}`">
    <header class="top">
      <VendorBadge :vendor="session.vendor" />
      <span class="live">
        <span class="live-dot" aria-hidden="true" />
        {{ LIVENESS_LABELS[session.liveness] }}
      </span>
      <span class="spacer" />
      <span class="seen tnum" :title="`最後の報告 ${formatDateTime(session.last_seen_at)}`">{{ relativeTime(session.last_seen_at, now) }}</span>
    </header>
    <h3 class="title">{{ session.title }}</h3>
    <div v-if="session.liveness === 'paused'" class="paused-banner">
      <span class="pause-badge">一時停止</span>
      <span class="pause-reason">{{ session.pause_reason ?? 'レート制限待機' }}</span>
      <template v-if="session.paused_until">
        <span class="sep">·</span>
        <span class="resumes-time" :title="formatDateTime(session.paused_until)">{{ relativeTime(session.paused_until, now) }}に再開予定</span>
      </template>
    </div>
    <p v-if="session.last_event" class="message">{{ session.last_event.message }}</p>
    <p v-else-if="session.summary" class="message">{{ session.summary }}</p>
    <WorktreeLine v-if="session.worktree" :worktree="session.worktree" :now="now" />
    <footer class="foot">
      <ActorLabel :actor="session.actor" :sponsor="session.sponsor" />
      <template v-if="session.host">
        <span class="sep">·</span>
        <span class="host" title="端末">{{ session.host }}</span>
      </template>
      <template v-if="projectName">
        <span class="sep">·</span>
        <span class="project">{{ projectName }}</span>
      </template>
      <span class="sep">·</span>
      <span class="tnum">{{ relativeTime(session.started_at, now) }}に開始</span>
      <template v-if="remoteSessionUrl(session.remote_session_id)">
        <span class="sep">·</span>
        <!-- リンクは報告の id から固定の形で組んだもの（任意の URL は受けない、0016_remote_sessions.sql） -->
        <a :href="remoteSessionUrl(session.remote_session_id)!" target="_blank" rel="noopener noreferrer" title="Claude Code のクラウドのセッション">claude.ai で開く</a>
      </template>
      <template v-if="session.source !== 'report'">
        <span class="sep">·</span>
        <span :title="SOURCE_HINTS[session.source]">{{ SOURCE_LABELS[session.source] }}</span>
      </template>
    </footer>
  </article>
</template>

<style scoped>
.session {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3) var(--space-4);
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  min-width: 0;
}

.top {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.live {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.live-dot {
  width: var(--size-dot);
  height: var(--size-dot);
  border-radius: var(--radius-round);
  border: var(--border-hairline) solid var(--color-muted);
}
.live-working .live-dot {
  background: var(--color-ink-2);
  border-color: var(--color-ink-2);
}
/* 停止? は「見に行ったほうがよい」合図なので朱（注意書きの色）。塗りの面は作らない */
.live-stalled {
  border-color: var(--color-rubric);
}
.live-stalled .live {
  color: var(--color-rubric);
  font-weight: var(--weight-ui-strong);
}
.live-stalled .live-dot {
  border-color: var(--color-rubric);
}
/* 一時停止はレート制限待機など。金（アクセント色）で待機中を示す */
.live-paused {
  border-color: var(--color-accent);
}
.live-paused .live {
  color: var(--color-accent-d);
  font-weight: var(--weight-ui-strong);
}
.live-paused .live-dot {
  background: var(--color-accent);
  border-color: var(--color-accent-d);
}
.paused-banner {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-2);
  background: var(--color-accent-l);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  color: var(--color-accent-d);
  width: fit-content;
}
.pause-badge {
  font-weight: var(--weight-ui-strong);
}
.pause-reason {
  font-family: var(--font-mono);
}
.resumes-time {
  font-weight: var(--weight-ui-strong);
}
.live-ended {
  background: transparent;
}
.live-ended .title,
.live-ended .message {
  color: var(--color-ink-2);
}

.seen {
  font-size: var(--text-xs);
  color: var(--color-muted);
  white-space: nowrap;
}

.title {
  margin: var(--space-1) 0 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  line-height: var(--leading-ui);
  overflow-wrap: anywhere;
}
.message {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--color-ink-2);
  overflow-wrap: anywhere;
}
.foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  margin-top: var(--space-1);
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.host {
  font-family: var(--font-mono);
}
.sep {
  color: var(--color-rule-2);
}
</style>
