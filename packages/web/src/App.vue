<script setup lang="ts">
import { onBeforeUnmount, onMounted, watch } from 'vue'

import LoginGate from '@/components/auth/LoginGate.vue'
import PasskeyEnroll from '@/components/auth/PasskeyEnroll.vue'
import AppHeader from '@/components/layout/AppHeader.vue'
import SearchDialog from '@/components/search/SearchDialog.vue'
import ExportDialog from '@/components/share/ExportDialog.vue'
import ImportDialog from '@/components/share/ImportDialog.vue'
import { useAuthStore } from '@/stores/auth'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useShareStore } from '@/stores/share'
import { useUiStore } from '@/stores/ui'

const ui = useUiStore()
const knowledge = useKnowledgeStore()
const auth = useAuthStore()
// 書き出し・取り込みのダイアログは、ノード画面・木・設定のどこから開いても同じものを 1 つだけ出す
const share = useShareStore()

/** ⌘K / Ctrl+K はどの画面からでも検索を開く（vellum と同じキー）。 */
function onKey(event: KeyboardEvent): void {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    if (ui.searchOpen) ui.searchOpen = false
    else ui.openSearch()
  }
}

/**
 * タブに戻ってきたら木と件数を読み直す。
 * ノードはエージェントが MCP で裏から足すので、開いたままのタブは古い一覧（0 件のことも）を出し続けるため。
 */
function onVisible(): void {
  if (document.visibilityState === 'visible' && auth.state === 'in') void knowledge.refresh()
}

onMounted(() => {
  window.addEventListener('keydown', onKey)
  document.addEventListener('visibilitychange', onVisible)
  void auth.check()
})

// ログインできたら（起動時・案内画面から戻ったとき）木と件数を読む。
// 未ログインのまま読みに行くと 401 が並ぶだけなので、確かめてからにする
watch(
  () => auth.state,
  (state) => {
    if (state === 'in') void knowledge.refresh()
  },
)
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  document.removeEventListener('visibilitychange', onVisible)
})
</script>

<template>
  <LoginGate v-if="auth.state === 'out' || auth.state === 'unreachable'" />
  <PasskeyEnroll v-else-if="auth.state === 'enroll'" />
  <div v-else-if="auth.state === 'in'" class="shell">
    <AppHeader />
    <main class="main">
      <RouterView />
    </main>
    <SearchDialog v-if="ui.searchOpen" @close="ui.searchOpen = false" />
    <ExportDialog v-if="share.exportTarget" :scope="share.exportTarget.scope" :label="share.exportTarget.label" @close="share.exportTarget = null" />
    <ImportDialog v-if="share.importOpen" @close="share.importOpen = false" />
  </div>
</template>

<style scoped>
/*
 * 画面の骨組み。ヘッダーの下を各ビューが使い切る。
 * 100dvh にしているのは、スマホのアドレスバーの出入りで下が切れないようにするため。
 */
.shell {
  display: flex;
  flex-direction: column;
  height: 100dvh;
}
.main {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

@media (max-width: 720px) {
  /* 下のタブバー（AppHeader の .tabbar）の高さぶん空ける */
  .main {
    padding-bottom: calc(var(--size-tap-lg) + env(safe-area-inset-bottom));
  }
}
</style>
