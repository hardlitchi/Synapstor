import { createRouter, createWebHistory } from 'vue-router'

import KnowledgeView from '@/views/KnowledgeView.vue'

/**
 * URL と画面の対応。ノードは id（ULID）で指す（api.md: `:id` は ULID のみ）。
 * 画面の中の行き来を id にするのは、移動（move）で path が変わってもリンクが切れないようにするため。
 * 人どうしで共有する読めるリンクとして `/p/<ノードのパス>` も受ける（decisions §35）。開くたびにパスを引き、
 * 移動していれば行き先へ置き換える。同じパスに作り直されると別のノードを指すので、固定は `/n/:id` のまま。
 *
 * `/`（初めて開いたとき）は状況ダッシュボードへ送る（decisions §57）。以前はナレッジで最新の仕様を自動で開いていたが、
 * 開くたびにそのノードが読まれたことになり、読まれ方の数えが水増しされるため。ナレッジは `/knowledge`。
 *
 * 一覧画面以外は遅延読み込みにする。ダッシュボードはスマホから開くことが多く、
 * 編集画面の部品（検索置換・差分）まで最初に落とさせたくないため。
 */
export const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', redirect: '/dashboard' },
    { path: '/knowledge', name: 'knowledge', component: KnowledgeView, meta: { title: 'ナレッジ' } },
    { path: '/new', name: 'new', component: () => import('@/views/NewNodeView.vue'), meta: { title: '新しいノード' } },
    { path: '/n/:id', name: 'node', component: KnowledgeView, meta: { title: 'ナレッジ' } },
    { path: '/p/:path(.*)*', name: 'node-path', component: KnowledgeView, meta: { title: 'ナレッジ' } },
    { path: '/n/:id/edit', name: 'edit', component: () => import('@/views/EditView.vue'), meta: { title: '編集' } },
    { path: '/n/:id/history', name: 'history', component: () => import('@/views/HistoryView.vue'), meta: { title: '版' } },
    { path: '/graph', name: 'graph', component: () => import('@/views/GraphView.vue'), meta: { title: 'つながり' } },
    { path: '/similar', name: 'similar', component: () => import('@/views/SimilarView.vue'), meta: { title: '重複の候補' } },
    { path: '/proposals', name: 'proposals', component: () => import('@/views/ProposalsView.vue'), meta: { title: '変更提案' } },
    { path: '/proposals/:revisionId', name: 'proposal', component: () => import('@/views/ProposalsView.vue'), meta: { title: '変更提案' } },
    { path: '/activity', name: 'activity', component: () => import('@/views/ActivityView.vue'), meta: { title: '最近の更新' } },
    { path: '/attachments', name: 'attachments', component: () => import('@/views/UnusedFilesView.vue'), meta: { title: '使われていない添付' } },
    { path: '/health', name: 'health', component: () => import('@/views/HealthView.vue'), meta: { title: '整理の点検' } },
    { path: '/archive-log', name: 'archive-log', component: () => import('@/views/ArchiveLogView.vue'), meta: { title: '削除の記録' } },
    { path: '/repos', name: 'repos', component: () => import('@/views/ReposView.vue'), meta: { title: 'リポジトリ' } },
    { path: '/usage', name: 'usage', component: () => import('@/views/UsageView.vue'), meta: { title: '読まれ方' } },
    { path: '/dashboard', name: 'dashboard', component: () => import('@/views/DashboardView.vue'), meta: { title: '状況' } },
    { path: '/connect', name: 'connect', component: () => import('@/views/ConnectView.vue'), meta: { title: 'エージェントをつなぐ' } },
    { path: '/settings', name: 'settings', component: () => import('@/views/SettingsView.vue'), meta: { title: '設定' } },
    // デザイン（decisions §42）の編集。設定の「デザイン」節の一覧から入る。名前は `/ops/design/<name>` の末尾
    { path: '/settings/design/:name', name: 'design-edit', component: () => import('@/views/DesignEditView.vue'), meta: { title: 'デザイン' } },
    { path: '/:rest(.*)*', redirect: '/dashboard' },
  ],
})

router.afterEach((to) => {
  const title = typeof to.meta.title === 'string' ? to.meta.title : ''
  document.title = title ? `${title} — Synapstor` : 'Synapstor'
})
