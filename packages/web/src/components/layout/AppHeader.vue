<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import { useAuthStore } from '@/stores/auth'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useUiStore } from '@/stores/ui'

/**
 * 画面の上の帯と、狭い画面での下のタブバー。
 *
 * 広い画面ではナビを上の帯に並べ、720px 以下では下のタブバーに移す。
 * スマホは片手で親指が届くのが下の端なので、状況ダッシュボードを開く人に合わせた。
 * 上の帯には「木を開く」と「さがす」だけを残す。
 */

const route = useRoute()
const ui = useUiStore()
const knowledge = useKnowledgeStore()
const auth = useAuthStore()

const isMock = api().isMock

/** 木（ドロワー）を持つ画面か。ナレッジと編集・版の画面だけが木を持つ。 */
const hasTree = computed(() => route.name === 'knowledge' || route.name === 'node')

const section = computed(() => {
  const name = String(route.name ?? '')
  if (name === 'proposals' || name === 'proposal') return 'proposals'
  if (name === 'dashboard' || name === 'usage') return 'dashboard'
  if (name === 'activity') return 'activity'
  if (name === 'repos') return 'repos'
  if (name === 'graph' || name === 'similar') return 'graph'
  // デザインの編集（/settings/design/*）は設定の下の画面。ナレッジを光らせない
  if (name === 'settings' || name === 'connect' || name === 'design-edit') return 'settings'
  return 'knowledge'
})

const pending = computed(() => knowledge.pendingProposals)
</script>

<template>
  <header class="app-header bar">
    <button
      v-if="hasTree"
      type="button"
      class="btn btn-ghost btn-icon menu"
      aria-label="木を開く"
      :aria-expanded="ui.drawerOpen"
      @click="ui.drawerOpen = !ui.drawerOpen"
    >
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" /></svg>
    </button>

    <RouterLink to="/" class="app-brand brand">Synapstor</RouterLink>
    <span v-if="isMock" class="mock" title="VITE_SYNAPSTOR_MOCK=1。データは手もとの見本で、再読み込みで元に戻ります">見本のデータ</span>

    <nav class="nav" aria-label="画面">
      <RouterLink to="/knowledge" class="nav-item" :class="{ on: section === 'knowledge' }">ナレッジ</RouterLink>
      <RouterLink to="/graph" class="nav-item" :class="{ on: section === 'graph' }">つながり</RouterLink>
      <RouterLink to="/proposals" class="nav-item" :class="{ on: section === 'proposals' }">
        変更提案
        <span v-if="pending > 0" class="pending tnum" :title="`あなたの承認待ちが ${pending} 件`">{{ pending }}</span>
      </RouterLink>
      <RouterLink to="/activity" class="nav-item" :class="{ on: section === 'activity' }">最近の更新</RouterLink>
      <RouterLink to="/dashboard" class="nav-item" :class="{ on: section === 'dashboard' }">状況</RouterLink>
      <RouterLink to="/repos" class="nav-item" :class="{ on: section === 'repos' }">リポジトリ</RouterLink>
    </nav>

    <span class="spacer" />

    <button type="button" class="search" @click="ui.openSearch()">
      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></svg>
      <span class="search-label">さがす</span>
      <span class="kbd">⌘K</span>
    </button>

    <span v-if="auth.me" class="who">
      <ActorLabel :actor="auth.me.actor" :display-name="auth.me.display_name" />
      <RouterLink to="/settings" class="btn btn-ghost">設定</RouterLink>
      <button v-if="!isMock" type="button" class="btn btn-ghost logout" @click="auth.logout()">ログアウト</button>
    </span>
  </header>

  <!-- 狭い画面だけに出る下のタブバー -->
  <nav class="tabbar" aria-label="画面">
    <RouterLink to="/knowledge" class="tab" :class="{ on: section === 'knowledge' }">ナレッジ</RouterLink>
    <RouterLink to="/graph" class="tab" :class="{ on: section === 'graph' }">つながり</RouterLink>
    <RouterLink to="/proposals" class="tab" :class="{ on: section === 'proposals' }">
      変更提案
      <span v-if="pending > 0" class="pending tnum">{{ pending }}</span>
    </RouterLink>
    <!-- 下のタブは親指で押せる幅を保つため 4 つのまま。リポジトリは状況の「手もとだけの変更」から、最近の更新は状況の「最近の変更」と木の下の入口から入り、ここでは状況として光らせる -->
    <RouterLink to="/dashboard" class="tab" :class="{ on: section === 'dashboard' || section === 'repos' || section === 'activity' }">状況</RouterLink>
  </nav>
</template>

<style scoped>
.bar {
  gap: var(--space-3);
  padding: var(--space-2) var(--space-6);
  min-height: var(--size-tap-lg);
  position: relative;
  z-index: 30;
}

.brand {
  color: var(--color-ink);
  text-decoration: none;
}

.mock {
  font-size: var(--text-2xs);
  color: var(--color-muted);
  border: var(--border-hairline) dashed var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 1px var(--space-1);
  white-space: nowrap;
}

.who {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
  white-space: nowrap;
}

.menu {
  display: none;
}
.menu svg,
.search svg {
  width: var(--size-icon);
  height: var(--size-icon);
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
}

.nav {
  display: flex;
  gap: var(--space-1);
  margin-left: var(--space-4);
}

/* 選んでいる画面は下に金の線（金の用途 1: いま選んでいるもの） */
.nav-item {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-2);
  color: var(--color-ink-2);
  text-decoration: none;
  font-size: var(--text-sm);
  border-bottom: var(--border-thick) solid transparent;
  transition: color var(--dur-1) var(--ease-out);
}
.nav-item:hover {
  color: var(--color-ink);
}
.nav-item.on {
  color: var(--color-ink);
  font-weight: var(--weight-ui-label);
  border-bottom-color: var(--color-accent);
}

/*
 * 承認待ちの件数。金を使う（金の用途 4:「あなたの番です」の合図。
 * vellum では未送信の変更だったものを、Synapstor では承認待ちに割り当てた。design.md）。
 * 塗らずに枠で示す。
 */
.pending {
  font-size: var(--text-2xs);
  line-height: 1;
  padding: 2px var(--space-1);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-sm);
  color: var(--color-accent-d);
  font-weight: var(--weight-ui-strong);
}

.search {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--size-control);
  padding: 0 var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  color: var(--color-muted);
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  cursor: pointer;
}
.search:hover {
  border-color: var(--color-control);
}

.tabbar {
  display: none;
}

@media (max-width: 900px) {
  .menu {
    display: inline-flex;
  }
}

@media (max-width: 720px) {
  /* 狭い画面では名前を外し、ログアウトだけ残す（上の帯に詰め込まない） */
  .who :deep(.actor) {
    display: none;
  }
  .bar {
    padding: var(--space-1) var(--space-3);
    gap: var(--space-2);
  }
  .nav,
  .search-label,
  .search .kbd {
    display: none;
  }
  .search {
    min-width: var(--size-tap);
    min-height: var(--size-tap);
    justify-content: center;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--color-ink-2);
  }
  .menu {
    min-width: var(--size-tap);
    min-height: var(--size-tap);
  }

  .tabbar {
    display: flex;
    position: fixed;
    inset: auto 0 0 0;
    z-index: 30;
    padding-bottom: env(safe-area-inset-bottom);
    background: var(--color-desk);
    border-top: var(--border-hairline) solid var(--color-rule-2);
  }
  .tab {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-1);
    min-height: var(--size-tap-lg);
    color: var(--color-ink-2);
    text-decoration: none;
    font-size: var(--text-sm);
    border-top: var(--border-thick) solid transparent;
  }
  .tab.on {
    color: var(--color-ink);
    font-weight: var(--weight-ui-label);
    border-top-color: var(--color-accent);
  }
}
</style>
