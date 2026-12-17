<script setup lang="ts">
// このファイルの役割: ナレッジ画面（木・本文・メタデータ）と、ノードに対する操作の入口。
// 節の一覧（下の // --- 見出しと同じ語）: 画面の部品と幅 / 表示するノードの読み込み /
//   操作（解放・保護・保管・完全削除・移動・復元・引退） / 共有・書き出し・取り込み / 画面の追従
import { extractCardUrls } from '@synapstor/markdown-core'
import { LIFECYCLES, LIFECYCLE_TAG_PREFIX, isTemplate, type GetNodeResponse, type Lifecycle, type PurgePlan } from '@synapstor/shared'
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import ActorLabel from '@/components/common/ActorLabel.vue'
import MetaPane from '@/components/knowledge/MetaPane.vue'
import OutlineSheet from '@/components/knowledge/OutlineSheet.vue'
import MovePanel from '@/components/knowledge/MovePanel.vue'
import PathTree from '@/components/knowledge/PathTree.vue'
import SlideViewer from '@/components/knowledge/SlideViewer.vue'
import TreeToolbar from '@/components/knowledge/TreeToolbar.vue'
import PaneResizer from '@/components/layout/PaneResizer.vue'
import RenderedMarkdown from '@/components/render/RenderedMarkdown.vue'
import { formatDateTime, kindLabel, LIFECYCLE_LABELS, relativeTime } from '@/composables/useFormat'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { usePaneWidth, widthVar } from '@/composables/usePaneWidth'
import { forgetLinkCards } from '@/composables/useLinkCards'
import { usePins } from '@/composables/usePins'
import { paperVars } from '@/render/design'
import { useAuthStore } from '@/stores/auth'
import { useDesignStore } from '@/stores/design'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useShareStore } from '@/stores/share'
import { useUiStore } from '@/stores/ui'

/**
 * ナレッジ（/ と /n/:id）。左に木、中央に本文、右にメタデータ。
 * 900px 以下では木をドロワーに畳み、1100px 以下ではメタデータを本文の下へ回す。
 * 360px でも本文が 1 行 15 字以上入る幅を残すため、本文の外の余白から先に削る。
 *
 * 木の幅・本文の幅（読む幅）・右の情報欄の幅・本文の左の余白は、境目のつまみで変えられる（端末ごとに保存）。
 * 読みやすい行長は人と画面で違い、長いパスの木や広い表・図を見るときだけ広げたいことがあるため。
 * つまみはそれぞれ「そのつまみの左にあるもの」の幅を変える: 本文と情報欄の間 = 本文、器の右端 = 情報欄。
 * 器の右端で器全体（本文＋情報欄）の幅を変える形にしていたときは、情報欄の右端を引いても情報欄が広がらず、
 * 「右のサイドバーの幅を変えられない」と受け取られた（2026-11-02）。
 * つまみを出すのは木が並んでいる幅（900px 超）だけ。ドロワー・タブの狭い画面では幅を動かす余地がない。
 */

// --- 画面の部品と幅 ---
const route = useRoute()
const router = useRouter()
const knowledge = useKnowledgeStore()
const ui = useUiStore()
const share = useShareStore()
/** 紙のデザイン（decisions §42）。タグ design:<name> と全体の既定を重ねたもの。一覧が引けるまでは標準で描く。 */
const design = useDesignStore()
void design.ensure()
const nodeDesign = computed(() => (current.value ? design.resolve(current.value.node.tags) : null))
const narrow = useMediaQuery('(max-width: 900px)')
/** 情報欄が本文の下に回る幅（下の CSS の 1100px と同じ）。そこでは目次をボタンからも開けるようにする。 */
const metaBelow = useMediaQuery('(max-width: 1100px)')

const treeEl = ref<HTMLElement | null>(null)
const docWrapEl = ref<HTMLElement | null>(null)
const metaRef = ref<InstanceType<typeof MetaPane> | null>(null)
const treeWidth = usePaneWidth('knowledge-tree', null, { min: 180, max: 560 })
const metaWidth = usePaneWidth('knowledge-meta', null, { min: 220, max: 640 })
// 本文の列の幅。上限を大きくとるのは、広い画面で画面いっぱいまで広げられるようにするため（実際は画面幅で頭打ちになる）。
// 以前の knowledge-doc は器全体の幅で意味が違うので、名前を変えて読み直さない
const articleRef = ref<HTMLElement | null>(null)
const articleWidth = usePaneWidth('knowledge-article', null, { min: 360, max: 3000 })
const knowledgeStyle = computed(() => widthVar('--tree-w', treeWidth.value))
/*
 * 器の左の余白。既定は中央寄せ（左右の余白が同じ）で、広い画面では木と本文の間が大きく空く。
 * 動かすと器を左に寄せ、余白をこの値（px）に固定する。ドロワーの狭い画面には効かせない（つまみも出さない）。
 */
const docAreaEl = ref<HTMLElement | null>(null)
const docLeft = usePaneWidth('knowledge-doc-left', null, { min: 0, max: 1200 })
const docWrapStyle = computed(() => ({
  ...widthVar('--meta-w', metaWidth.value),
  ...widthVar('--article-w', articleWidth.value),
  ...(narrow.value ? {} : widthVar('--doc-left', docLeft.value)),
}))
/** 器の左端が doc-area の左端からどれだけ離れているか（中央寄せのときは auto で決まった値）。 */
function measureDocLeft(): number {
  if (!docWrapEl.value || !docAreaEl.value) return 0
  return docWrapEl.value.getBoundingClientRect().left - docAreaEl.value.getBoundingClientRect().left
}
/**
 * 中央寄せで左右に余白があるあいだは、器の中の幅を変えると右端は変化量の半分しか動かない（scale 2）。
 * 左に寄せたあと、または器が画面いっぱいで余白が無いときは、右端が変化量どおりに動く（scale 1）。
 */
function centeredScale(): number {
  return docLeft.value === null && !narrow.value && measureDocLeft() > 1 ? 2 : 1
}

// --- 表示するノードの読み込み ---
const current = ref<GetNodeResponse | null>(null)
const loading = ref(false)
const error = ref<string | null>(null)

/**
 * 開くノードは URL の 2 つの形で決まる（decisions §35）。
 * `/n/<id>` は固定のリンク（移動・作り直しでも同じノード）。`/p/<パス>` は読めるリンクで、開くたびに
 * サーバーでパスを引く（GET /api/nodes/resolve）。共有したパスが移動していれば行き先へ置き換えて知らせる。
 * パスのリンクは同じパスに作り直されると別のノードを指すので、確実に同じものを指したいときは固定のリンクを使う。
 */
const pathParam = computed(() => {
  if (route.name !== 'node-path') return null
  const raw = route.params.path
  const segments = Array.isArray(raw) ? raw : typeof raw === 'string' && raw ? [raw] : []
  return segments.length > 0 ? `/${segments.join('/')}` : null
})
const resolvedId = ref<string | null>(null)
/** 共有されたパスから移動して来たとき。行き先のパスと合っているあいだだけ出す。 */
const movedNotice = ref<{ from: string; to: string; at: string; by: string } | null>(null)

watch(
  pathParam,
  async (path) => {
    resolvedId.value = null
    if (!path) return
    loading.value = true
    error.value = null
    try {
      const resolved = await api().resolveNode(path)
      if (pathParam.value !== path) return
      if (resolved.moved) {
        movedNotice.value = { ...resolved.moved, to: resolved.node.path }
        void router.replace(pathLink(resolved.node.path))
        return
      }
      resolvedId.value = resolved.node.id
    } catch (e) {
      if (pathParam.value !== path) return
      current.value = null
      error.value = e instanceof Error ? e.message : String(e)
      loading.value = false
    }
  },
  { immediate: true },
)

const nodeId = computed(() => (typeof route.params.id === 'string' ? route.params.id : route.name === 'node-path' ? resolvedId.value : null))

/** `/p/<パス>` の URL。段ごとに符号化する（かな漢字・空白を含む段でも URL として壊れないように）。 */
function pathLink(path: string): string {
  return `/p/${path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`
}

async function load(id: string): Promise<void> {
  loading.value = true
  error.value = null
  try {
    current.value = await api().getNode(id)
  } catch (e) {
    current.value = null
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

watch(nodeId, (id) => {
  if (!id) return
  void load(id)
  // 読まれ方（decisions §57）。ノードへ移ったときだけ数える（保存・保護などの後の読み直しでは数えない）。
  // 数えられなくても画面は困らないので、失敗は黙って捨てる
  void api().recordRead(id).catch(() => undefined)
}, { immediate: true })

/**
 * タスクの担当を外す（人はいつでも外せる）。落ちたエージェントの担当を、期限を待たずに空けるため。
 * 外したことは版の履歴に残る。
 */
// --- 操作: タスクの解放・保護・保管・完全削除・移動・復元・引退 ---
const releasing = ref(false)
async function release(): Promise<void> {
  const target = current.value
  if (!target?.lease?.live || releasing.value) return
  if (!window.confirm(`${target.lease.actor} の担当を外しますか？ 外すと、ほかのエージェントがこのタスクを引き継げるようになります。`)) return
  releasing.value = true
  try {
    await api().releaseTask(target.node.id)
    await load(target.node.id)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    releasing.value = false
  }
}

/**
 * 保護を立てる・外す（人だけ、decisions §7）。保護したノードへのエージェントの変更は、作成者のものでも変更提案になる。
 * 切り替えは版を 1 つ進めるので、それより前に出ていた変更提案は承認しても衝突になる（土台が head でなくなるため）。
 * 黙って衝突させると、承認しようとして初めて気づくことになるので、待っている変更提案があるときは先に件数を見せて確かめる。
 * 外すほうは、待っている変更提案が無くても確かめる（エージェントが承認なしで書き換えられるようになりうるため）。
 */
const protecting = ref(false)
const protectError = ref<string | null>(null)
async function setProtected(value: boolean): Promise<void> {
  const target = current.value
  if (!target || protecting.value) return
  const pending = target.pending_proposals
  const conflictNote = pending > 0 ? `このノードには承認待ちの変更提案が ${pending} 件あります。切り替えると版が進むため、これらは承認しても反映されず衝突になります。` : ''
  const question = value
    ? `${conflictNote}このノードを保護しますか？`
    : `${conflictNote}保護を外すと、作成したエージェントなどが承認なしでこのノードを書き換えられるようになる場合があります。保護を外しますか？`
  if ((pending > 0 || !value) && !window.confirm(question)) return
  protecting.value = true
  protectError.value = null
  try {
    await api().setProtected(target.node.id, { protected: value, base_rev: target.node.rev })
    await load(target.node.id)
  } catch (e) {
    protectError.value = e instanceof Error ? e.message : String(e)
  } finally {
    protecting.value = false
  }
}

/**
 * 削除（保管）。理由を必須にするのは、ほかのエージェントや人が「なぜ消えたか」を後から読めるようにするため
 * （エージェントがそのパスを引くと、削除した人・日時・理由が返る）。実体は消さず、版はすべて残る。
 * 確認を window.confirm にしないのは、理由の入力と同じ場所で、何が起きるかを読んでから決めてほしいため。
 */
const deleteOpen = ref(false)
const deleteReason = ref('')
const deleting = ref(false)
const actionError = ref<string | null>(null)

async function archiveCurrent(): Promise<void> {
  const target = current.value
  const reason = deleteReason.value.trim()
  if (!target || !reason || deleting.value) return
  deleting.value = true
  actionError.value = null
  try {
    await api().archiveNode(target.node.id, { base_rev: target.node.rev, reason })
    deleteOpen.value = false
    deleteReason.value = ''
    // 木・リンクの名前の写しからも外す（保管済みは木に出ない）
    void knowledge.refresh()
    await load(target.node.id)
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  } finally {
    deleting.value = false
  }
}

/**
 * 完全に消す（decisions §35）。引退・保管済みのノードだけ、チームのオーナーだけ（サーバーが確かめる。画面はメンバーには出さない）。
 * 戻せない操作なので、開いたらまず dry_run で影響（消える版の数・提案・断る理由）を見せ、パスの打ち込みと理由で確かめる。
 * 生きたノードから指されているあいだは押せない（相手のリンクが黙って切れるため。先に相手を直してもらう）。
 */
const auth = useAuthStore()
const canPurge = computed(() => auth.me?.user_role !== 'member')
const purgeOpen = ref(false)
const purgePlan = ref<PurgePlan | null>(null)
const purgeConfirm = ref('')
const purgeReason = ref('')
const purging = ref(false)
const purgeReady = computed(
  () => !!current.value && !!purgePlan.value && purgePlan.value.blockers.length === 0 && purgeConfirm.value === current.value.node.path && !!purgeReason.value.trim(),
)

async function openPurge(): Promise<void> {
  const target = current.value
  if (!target) return
  purgeOpen.value = true
  purgePlan.value = null
  actionError.value = null
  try {
    purgePlan.value = (await api().purgeNode(target.node.id, { base_rev: target.node.rev, dry_run: true })).plan
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  }
}

async function purgeCurrent(): Promise<void> {
  const target = current.value
  if (!target || !purgeReady.value || purging.value) return
  purging.value = true
  actionError.value = null
  try {
    await api().purgeNode(target.node.id, { base_rev: target.node.rev, confirm_path: purgeConfirm.value, reason: purgeReason.value.trim() })
    purgeOpen.value = false
    // もう読めないので、ナレッジの入口へ。木・名前の写しからも外す
    void knowledge.refresh()
    void router.replace('/knowledge')
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  } finally {
    purging.value = false
  }
}

/**
 * 移す（decisions §31）。計画を見てから実行する中身は MovePanel に分けた。移したあとは id が同じなので
 * 同じ URL のまま読み直し、木は新しいパスまで開く（古い段は消えているので、木ごと読み直す）。
 */
const moveOpen = ref(false)
async function onMoved(path: string): Promise<void> {
  const target = current.value
  moveOpen.value = false
  if (!target) return
  await knowledge.refresh()
  void knowledge.reveal(path)
  await load(target.node.id)
  // 移したことは見出しの上のパスで確かめてもらう（パネルを閉じると下の方に取り残されるため、先頭へ戻す）
  docAreaEl.value?.scrollTo({ top: 0 })
  window.scrollTo({ top: 0 })
}

/** 削除の取り消し（人だけ）。戻したことも理由つきで版に残る。 */
const restoreOpen = ref(false)
const restoreReason = ref('')
const restoring = ref(false)

async function restoreCurrent(): Promise<void> {
  const target = current.value
  const reason = restoreReason.value.trim()
  if (!target || !reason || restoring.value) return
  restoring.value = true
  actionError.value = null
  try {
    await api().restoreNode(target.node.id, { base_rev: target.node.rev, reason })
    restoreOpen.value = false
    restoreReason.value = ''
    void knowledge.refresh()
    await load(target.node.id)
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  } finally {
    restoring.value = false
  }
}

/**
 * 引退（decisions §28）。役目を終えた（完了・取り下げ・廃止・置き換え）が、経緯として読めるよう残す。
 * 削除と違ってパス・木・リンクはそのままで、既定の検索と状況画面の一覧から外れる。
 * 専用の API を持たず、ふつうの変更（status と理由のタグ）として送る: 版に残り、楽観ロックもそのまま効く。
 * タグは全置換なので、今のタグから理由のタグだけ入れ替える。
 */
const retireOpen = ref(false)
const retireLifecycle = ref<Lifecycle>('done')
const retireReason = ref('')
const unretireOpen = ref(false)
const unretireReason = ref('')
const retiring = ref(false)

function withoutLifecycle(tags: readonly string[]): string[] {
  return tags.filter((tag) => !tag.startsWith(LIFECYCLE_TAG_PREFIX))
}

async function setRetired(retire: boolean): Promise<void> {
  const target = current.value
  const reason = (retire ? retireReason.value : unretireReason.value).trim()
  if (!target || !reason || retiring.value) return
  retiring.value = true
  actionError.value = null
  try {
    const base = withoutLifecycle(target.node.tags)
    await api().mutateNode(target.node.id, {
      base_rev: target.node.rev,
      reason,
      status: retire ? 'deprecated' : 'active',
      tags: retire ? [...base, `${LIFECYCLE_TAG_PREFIX}${retireLifecycle.value}`] : base,
    })
    retireOpen.value = false
    unretireOpen.value = false
    retireReason.value = ''
    unretireReason.value = ''
    void knowledge.refresh()
    await load(target.node.id)
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : String(e)
  } finally {
    retiring.value = false
  }
}

/**
 * 共有（docs/design/sharing.md §2）。ノード画面からは「このノード」と「このノード以下」の 2 つ。
 * 深さは書き出しダイアログで決める（下見の件数を見ながら変えたいので、ここでは聞かない）。
 * 木の複数選択は木の上の「選ぶ」から（ストアの selecting）。
 */
const slideViewerRef = ref<InstanceType<typeof SlideViewer> | null>(null)
function openSlides(): void {
  void slideViewerRef.value?.open()
}

// --- 共有・書き出し・取り込み ---
const shareMenuOpen = ref(false)
function shareNode(withChildren: boolean): void {
  const target = current.value
  shareMenuOpen.value = false
  if (!target) return
  const name = target.node.title ?? target.node.path
  share.openExport(withChildren ? { ids: [], prefixes: [target.node.path] } : { ids: [target.node.id], prefixes: [] }, withChildren ? `${name} 以下` : name)
}
/**
 * リンクのコピー（decisions §35）。パスのリンクは読めて話題にしやすく、固定のリンクは移動・作り直しに強い。
 * どちらが向くかは使う人が決めるので、両方を並べて違いを添える。
 */
const copiedNote = ref<string | null>(null)

/** ピン止め（decisions §45）。状況画面の上に置く人ごとの目印で、ノードの版は作らない。 */
const pins = usePins()
onMounted(() => {
  if (!pins.loaded.value) void pins.load()
})
async function togglePin(): Promise<void> {
  const target = current.value
  if (!target) return
  if (pins.isPinned(target.node.id)) await pins.unpin(target.node.id)
  else await pins.pin(target.node.id)
  copiedNote.value = pins.error.value ?? (pins.isPinned(target.node.id) ? '状況画面にピン止めしました' : 'ピンを外しました')
}

/** リンクカード（decisions §48）。本文に URL だけの段落があるときだけ「取り直す」を出す。 */
const cardUrls = computed(() => (current.value ? extractCardUrls(current.value.body ?? '') : []))
async function refreshLinkCards(): Promise<void> {
  const target = current.value
  shareMenuOpen.value = false
  if (!target) return
  try {
    const { queued } = await api().refreshLinkCards(target.node.id)
    forgetLinkCards(cardUrls.value)
    copiedNote.value = queued > 0 ? `リンクカード ${queued} 件の取り直しを頼みました。少し待って開き直すと反映されます` : 'さっき取り直したばかりです。1 分ほど待ってからもう一度どうぞ'
  } catch {
    copiedNote.value = 'リンクカードの取り直しを頼めませんでした'
  }
}

async function copyLink(kind: 'path' | 'id'): Promise<void> {
  const target = current.value
  shareMenuOpen.value = false
  if (!target) return
  const href = router.resolve(kind === 'path' ? pathLink(target.node.path) : `/n/${target.node.id}`).href
  const url = new URL(href, window.location.origin).toString()
  try {
    await navigator.clipboard.writeText(url)
    copiedNote.value = kind === 'path' ? 'パスのリンクをコピーしました' : '固定のリンクをコピーしました'
  } catch {
    // クリップボードが使えない（http で開いた・許可が無い）ときは、選んで写せるように出す
    copiedNote.value = url
  }
}
function onShareMenuKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') shareMenuOpen.value = false
}

function exportSelection(): void {
  ui.drawerOpen = false
  share.exportSelection()
}

function openImport(): void {
  ui.drawerOpen = false
  share.importOpen = true
}

// --- 画面の追従（watch・onMounted） ---
// 別のノードへ移ったら、開きかけの入力を捨てる（前のノードの理由で消さないように）
watch(nodeId, () => {
  shareMenuOpen.value = false
  copiedNote.value = null
  protectError.value = null
  deleteOpen.value = false
  moveOpen.value = false
  restoreOpen.value = false
  retireOpen.value = false
  unretireOpen.value = false
  retireReason.value = ''
  unretireReason.value = ''
  deleteReason.value = ''
  restoreReason.value = ''
  purgeOpen.value = false
  purgePlan.value = null
  purgeConfirm.value = ''
  purgeReason.value = ''
  actionError.value = null
})

/**
 * ノードを指さずに開いたら（/knowledge）、何も開かずに木から選んでもらう。以前は最新の仕様を自動で開いていたが、
 * 入口で毎回同じノードを開くと、そのノードだけが読まれ方（§57）で水増しされるため。狭い画面では木を開いておく。
 */
watch(
  nodeId,
  (id) => {
    if (id || route.name === 'node-path') return
    if (narrow.value) ui.drawerOpen = true
  },
  { immediate: true },
)

// 表示中のノードの祖先だけを木で開く（初めは全部畳んでいるので、開かないと木の中で見失う）
watch(
  () => current.value?.node.path,
  (path) => {
    if (path) void knowledge.reveal(path)
  },
  { immediate: true },
)

// 他の画面からナレッジへ来たときも読み直す（木は起動時に一度読むだけなので、その後に増えた分が出ない）
onMounted(() => {
  if (knowledge.loaded) void knowledge.loadTree()
})

function select(id: string): void {
  ui.drawerOpen = false
  void router.push(`/n/${id}`)
}

// 広い画面に戻ったらドロワーの状態を捨てる（戻ったときに覆いが残らないように）
watch(narrow, (isNarrow) => {
  if (!isNarrow) ui.drawerOpen = false
})
</script>

<template>
  <div class="knowledge" :class="{ narrow }" :style="knowledgeStyle">
    <div v-if="narrow && ui.drawerOpen" class="backdrop" @click="ui.drawerOpen = false" />

    <nav ref="treeEl" class="tree-pane" :class="{ open: ui.drawerOpen }" aria-label="ノードの木">
      <div class="tree-head">
        <span class="kicker">ノード</span>
        <span class="count tnum">{{ knowledge.total }}</span>
        <span class="tree-head-spacer" />
        <button
          type="button"
          class="btn btn-ghost pick-toggle"
          :aria-pressed="share.selecting"
          @click="share.selecting ? share.stopSelecting() : share.startSelecting()"
        >
          {{ share.selecting ? '選ぶのをやめる' : '選んで書き出す' }}
        </button>
      </div>
      <TreeToolbar />
      <div v-if="share.selecting" class="pick-bar" role="region" aria-label="書き出すノードの選択">
        <p class="pick-count tnum" aria-live="polite">
          <template v-if="share.hasSelection">{{ share.selectedCount }} 件を選んでいます</template>
          <template v-else>チェックで選びます。段を選ぶとその下全部</template>
        </p>
        <div class="pick-actions">
          <button type="button" class="btn btn-ghost" :disabled="!share.hasSelection" @click="share.clear()">外す</button>
          <button type="button" class="btn btn-primary" :disabled="!share.hasSelection" @click="exportSelection">書き出す</button>
        </div>
      </div>
      <p v-if="knowledge.error" class="pane-error">{{ knowledge.error }}</p>
      <PathTree :selected-id="nodeId" @select="select" />
      <div class="tree-foot">
        <RouterLink :to="{ name: 'new' }" class="tree-foot-link" @click="ui.drawerOpen = false">新しく作る</RouterLink>
        <button type="button" class="tree-foot-link" @click="openImport">取り込む</button>
        <RouterLink to="/activity" class="tree-foot-link" @click="ui.drawerOpen = false">最近の更新</RouterLink>
        <RouterLink to="/archive-log" class="tree-foot-link" @click="ui.drawerOpen = false">削除の記録</RouterLink>
        <RouterLink to="/attachments" class="tree-foot-link" @click="ui.drawerOpen = false">使われていない添付</RouterLink>
        <RouterLink to="/health" class="tree-foot-link" @click="ui.drawerOpen = false">整理の点検</RouterLink>
      </div>
    </nav>
    <PaneResizer
      v-if="!narrow"
      v-model="treeWidth"
      class="resize-tree"
      :min="180"
      :max="560"
      :measure="() => treeEl?.offsetWidth ?? 0"
      label="ノードの木の幅"
    />

    <section ref="docAreaEl" class="doc-area">
      <p v-if="error" class="state-error">{{ error }}</p>
      <div v-else-if="!current && !nodeId && knowledge.loaded && knowledge.total === 0 && !knowledge.filtered && !knowledge.error" class="state empty">
        <p class="empty-title">まだノードがありません</p>
        <p>ノードはエージェントが MCP で書くか、手元の Markdown を <code>synapstor import</code> で取り込むと増えます。</p>
        <p><RouterLink to="/connect">エージェントをつなぐ</RouterLink>から始めてください。</p>
      </div>
      <div v-else-if="!current" class="state">{{ loading || (!knowledge.loaded && !knowledge.error) ? '読み込んでいます…' : 'ノードを選んでください' }}</div>

      <template v-else>
        <div ref="docWrapEl" class="doc-wrap" :class="{ 'left-set': docLeft !== null && !narrow }" :style="docWrapStyle">
          <article ref="articleRef" class="sheet doc" :style="paperVars(nodeDesign?.vars ?? {})">
            <header class="doc-head">
              <p class="crumb">
                <span class="path">{{ current.node.path }}</span>
              </p>
              <h1 class="display title">{{ current.node.title ?? current.node.path }}</h1>
              <p class="byline">
                <span class="tag tag-outline">{{ kindLabel(current.node.kind) }}</span>
                <span v-if="current.node.status === 'draft'" class="tag tag-outline draft">下書き</span>
                <span v-if="current.node.status === 'archived'" class="tag tag-outline">保管済み</span>
                <span v-if="current.node.status === 'deprecated'" class="tag tag-outline">引退</span>
                <span class="tnum">r{{ current.node.rev }}</span>
                <span>·</span>
                <ActorLabel :actor="current.node.author" />
                <span class="tnum">{{ relativeTime(current.node.updated_at) }}</span>
              </p>
              <div class="actions">
                <RouterLink v-if="current.node.status !== 'archived'" :to="`/n/${current.node.id}/edit`" class="btn btn-primary">編集する</RouterLink>
                <RouterLink :to="`/n/${current.node.id}/history`" class="btn btn-secondary">版を見る</RouterLink>
                <button type="button" class="btn btn-secondary" @click="openSlides">スライドで見る</button>
                <button
                  v-if="current.node.status !== 'archived'"
                  type="button"
                  class="btn btn-secondary"
                  :aria-pressed="pins.isPinned(current.node.id)"
                  :disabled="pins.busy.value || (!pins.isPinned(current.node.id) && pins.full.value)"
                  :title="!pins.isPinned(current.node.id) && pins.full.value ? `ピンは ${pins.limit.value} 件までです。状況画面で外してから置いてください` : '状況画面のいちばん上に置きます（版は作りません）'"
                  @click="togglePin"
                >
                  {{ pins.isPinned(current.node.id) ? 'ピンを外す' : 'ピン止め' }}
                </button>
                <div v-if="current.node.status !== 'archived'" class="share-menu" @keydown="onShareMenuKey">
                  <button
                    type="button"
                    class="btn btn-secondary"
                    aria-haspopup="menu"
                    :aria-expanded="shareMenuOpen"
                    aria-controls="share-menu"
                    @click="shareMenuOpen = !shareMenuOpen"
                  >
                    共有…
                  </button>
                  <div v-if="shareMenuOpen" class="menu-backdrop" @click="shareMenuOpen = false" />
                  <div v-if="shareMenuOpen" id="share-menu" class="menu" role="menu">
                    <button type="button" role="menuitem" class="menu-item" @click="copyLink('path')">
                      パスのリンクをコピー
                      <span class="menu-hint">読めるリンク。移動したら行き先を案内します</span>
                    </button>
                    <button type="button" role="menuitem" class="menu-item" @click="copyLink('id')">
                      固定のリンクをコピー
                      <span class="menu-hint">移動しても同じノードを指します</span>
                    </button>
                    <button v-if="cardUrls.length > 0" type="button" role="menuitem" class="menu-item" @click="refreshLinkCards">
                      リンクカードを取り直す
                      <span class="menu-hint">URL だけの段落の題名・説明をリンク先から読み直します</span>
                    </button>
                    <button type="button" role="menuitem" class="menu-item" @click="shareNode(false)">
                      このノードを書き出す
                      <span class="menu-hint">Markdown・HTML・スライド・PDF</span>
                    </button>
                    <button type="button" role="menuitem" class="menu-item" @click="shareNode(true)">
                      このノード以下を書き出す
                      <span class="menu-hint">下のノードもまとめて。深さを選べます</span>
                    </button>
                  </div>
                </div>
                <button
                  v-if="current.node.status !== 'archived'"
                  type="button"
                  class="btn btn-secondary"
                  :aria-expanded="moveOpen"
                  aria-controls="move-panel"
                  @click="moveOpen = !moveOpen"
                >
                  移す…
                </button>
                <RouterLink
                  v-if="current.node.status !== 'archived'"
                  :to="{ name: 'new', query: { under: current.node.path } }"
                  class="btn btn-secondary"
                >
                  この下に作る
                </RouterLink>
                <!-- テンプレート（タグ template、decisions §59）は中身を写して新しいノードを作る -->
                <RouterLink
                  v-if="(current.node.status === 'draft' || current.node.status === 'active') && isTemplate(current.node.tags)"
                  :to="{ name: 'new', query: { template: current.node.id } }"
                  class="btn btn-primary"
                >
                  このテンプレートから作る
                </RouterLink>
                <button
                  v-if="current.node.status === 'draft' || current.node.status === 'active'"
                  type="button"
                  class="btn btn-secondary"
                  :aria-expanded="retireOpen"
                  aria-controls="retire-panel"
                  @click="retireOpen = !retireOpen"
                >
                  引退にする…
                </button>
                <button
                  v-if="current.node.status !== 'archived'"
                  type="button"
                  class="btn btn-danger"
                  :aria-expanded="deleteOpen"
                  aria-controls="delete-panel"
                  @click="deleteOpen = !deleteOpen"
                >
                  削除…
                </button>
              </div>

              <p v-if="copiedNote" class="copied-note" role="status">{{ copiedNote }}</p>
              <p v-if="movedNotice && movedNotice.to === current.node.path" class="moved-note" role="status">
                {{ movedNotice.from }} は {{ formatDateTime(movedNotice.at) }} に <ActorLabel :actor="movedNotice.by" /> がここへ移動しました。
              </p>

              <MovePanel v-if="moveOpen && current.node.status !== 'archived'" :key="`${current.node.id}-${current.node.rev}`" :node="current.node" @close="moveOpen = false" @moved="onMoved" />

              <form v-if="deleteOpen && current.node.status !== 'archived'" id="delete-panel" class="confirm-panel" @submit.prevent="archiveCurrent">
                <p class="confirm-title">このナレッジを削除しますか</p>
                <p class="confirm-text">
                  木と検索から外れ、編集できなくなります。版はすべて残り、「削除の記録」と、ほかのエージェントがこのパスを引いたときに、
                  削除した人・日時・理由が伝わります。あとから元に戻せます。
                </p>
                <div class="field">
                  <label for="delete-reason">理由（必須）</label>
                  <textarea id="delete-reason" v-model="deleteReason" class="input" rows="2" maxlength="500" placeholder="例: 内容が古く、/projects/x/knowledge/y に書き直した" />
                </div>
                <div class="confirm-actions">
                  <button type="submit" class="btn btn-danger" :disabled="!deleteReason.trim() || deleting">{{ deleting ? '削除しています…' : '削除する' }}</button>
                  <button type="button" class="btn btn-ghost" @click="deleteOpen = false">やめる</button>
                </div>
              </form>

              <form v-if="retireOpen && (current.node.status === 'draft' || current.node.status === 'active')" id="retire-panel" class="confirm-panel retired-note" @submit.prevent="setRetired(true)">
                <p class="confirm-title">このナレッジを引退にしますか</p>
                <p class="confirm-text">
                  役目を終えたものとして、場所と版はそのまま残します。既定の検索と状況画面の一覧から外れ、エージェントが読むと
                  「現役ではない」と伝わります。あとから取り消せます。
                </p>
                <div class="field">
                  <span class="field-label">理由の種類</span>
                  <div class="lifecycle-choices">
                    <label v-for="value in LIFECYCLES" :key="value" class="lifecycle-choice">
                      <input v-model="retireLifecycle" type="radio" name="lifecycle" :value="value" />
                      {{ LIFECYCLE_LABELS[value] }}
                    </label>
                  </div>
                  <p v-if="retireLifecycle === 'superseded'" class="confirm-text">後継のノードの「置き換える相手」にこのノードを入れると、読む人が後継へたどれます。</p>
                </div>
                <div class="field">
                  <label for="retire-reason">理由（必須）</label>
                  <textarea id="retire-reason" v-model="retireReason" class="input" rows="2" maxlength="500" placeholder="例: 取り込み済み。経緯として残す" />
                </div>
                <div class="confirm-actions">
                  <button type="submit" class="btn btn-primary" :disabled="!retireReason.trim() || retiring">{{ retiring ? '引退にしています…' : '引退にする' }}</button>
                  <button type="button" class="btn btn-ghost" @click="retireOpen = false">やめる</button>
                </div>
              </form>

              <div v-if="current.deprecated" class="archived-note retired-note" role="status">
                <p class="confirm-title">
                  このナレッジは引退しています<template v-if="current.deprecated.lifecycle">（{{ LIFECYCLE_LABELS[current.deprecated.lifecycle] }}）</template>
                </p>
                <p class="archived-by">
                  <ActorLabel :actor="current.deprecated.by" />
                  <span>が</span>
                  <time class="tnum" :datetime="current.deprecated.at">{{ formatDateTime(current.deprecated.at) }}</time>
                  <span>に引退（r{{ current.deprecated.rev }}）</span>
                </p>
                <p class="archived-reason">理由: {{ current.deprecated.reason ?? '（理由なし）' }}</p>
                <p v-if="current.deprecated.successors.length > 0" class="archived-reason">
                  後継:
                  <template v-for="(successor, i) in current.deprecated.successors" :key="successor.node_id">
                    <template v-if="i > 0">、</template>
                    <RouterLink :to="`/n/${successor.node_id}`">{{ successor.path }}</RouterLink>
                  </template>
                </p>
                <div class="confirm-actions">
                  <button v-if="!unretireOpen" type="button" class="btn btn-secondary" @click="unretireOpen = true">引退を取り消す…</button>
                  <button v-if="canPurge && !purgeOpen" type="button" class="btn btn-danger" aria-controls="purge-panel" @click="openPurge">完全に消す…</button>
                </div>
                <form v-if="unretireOpen" class="restore-form" @submit.prevent="setRetired(false)">
                  <div class="field">
                    <label for="unretire-reason">取り消す理由（必須）</label>
                    <textarea id="unretire-reason" v-model="unretireReason" class="input" rows="2" maxlength="500" placeholder="例: また必要になった" />
                  </div>
                  <div class="confirm-actions">
                    <button type="submit" class="btn btn-primary" :disabled="!unretireReason.trim() || retiring">{{ retiring ? '取り消しています…' : '引退を取り消す' }}</button>
                    <button type="button" class="btn btn-ghost" @click="unretireOpen = false">やめる</button>
                  </div>
                </form>
              </div>

              <div v-if="current.archived" class="archived-note" role="status">
                <p class="confirm-title">このナレッジは削除されています（保管済み）</p>
                <p class="archived-by">
                  <ActorLabel :actor="current.archived.by" />
                  <span>が</span>
                  <time class="tnum" :datetime="current.archived.at">{{ formatDateTime(current.archived.at) }}</time>
                  <span>に削除（r{{ current.archived.rev }}）</span>
                </p>
                <p class="archived-reason">理由: {{ current.archived.reason ?? '（理由なし）' }}</p>
                <div class="confirm-actions">
                  <button v-if="!restoreOpen" type="button" class="btn btn-secondary" @click="restoreOpen = true">元に戻す…</button>
                  <button v-if="canPurge && !purgeOpen" type="button" class="btn btn-danger" aria-controls="purge-panel" @click="openPurge">完全に消す…</button>
                  <RouterLink to="/archive-log" class="btn btn-ghost">削除の記録</RouterLink>
                </div>
                <form v-if="restoreOpen" class="restore-form" @submit.prevent="restoreCurrent">
                  <div class="field">
                    <label for="restore-reason">戻す理由（必須）</label>
                    <textarea id="restore-reason" v-model="restoreReason" class="input" rows="2" maxlength="500" placeholder="例: 誤って削除した" />
                  </div>
                  <div class="confirm-actions">
                    <button type="submit" class="btn btn-primary" :disabled="!restoreReason.trim() || restoring">{{ restoring ? '戻しています…' : '元に戻す' }}</button>
                    <button type="button" class="btn btn-ghost" @click="restoreOpen = false">やめる</button>
                  </div>
                </form>
              </div>
              <form v-if="purgeOpen" id="purge-panel" class="confirm-panel" @submit.prevent="purgeCurrent">
                <p class="confirm-title">このナレッジを完全に消しますか</p>
                <p class="confirm-text">
                  版・変更提案・承認の記録をすべて消し、<strong>元に戻せません</strong>。残るのは「削除の記録」の 1 行
                  （パス・題・版の数・消した人・日時・理由）だけで、このパスを引いた人とエージェントにはそれが伝わります。
                </p>
                <p class="confirm-text">
                  秘密の取り消しには使えません。バックアップ・書き出したファイル・エージェントの手元と、ほかのノードの版の本文に書かれた文字は残ります。
                </p>
                <p v-if="!purgePlan && !actionError" class="confirm-text">影響を調べています…</p>
                <template v-if="purgePlan">
                  <p class="confirm-text tnum">
                    消える版 {{ purgePlan.revisions }} 件<template v-if="purgePlan.proposals > 0">（承認待ちの変更提案 {{ purgePlan.proposals }} 件を含む）</template><template v-if="purgePlan.attachments > 0">。本文の添付 {{ purgePlan.attachments }} 件はファイルとして残ります</template>
                  </p>
                  <div v-if="purgePlan.blockers.length > 0" class="purge-blockers" role="alert">
                    <p class="confirm-text">次の理由で、今は消せません。先に相手のリンク・関係を外すか、相手を引退・削除してください。</p>
                    <ul>
                      <li v-for="(blocker, i) in purgePlan.blockers" :key="i">
                        <RouterLink v-if="blocker.node_id" :to="`/n/${blocker.node_id}`">{{ blocker.message }}</RouterLink>
                        <template v-else>{{ blocker.message }}</template>
                      </li>
                    </ul>
                  </div>
                  <template v-else>
                    <div class="field">
                      <label for="purge-confirm">確かめるため、パス <code>{{ current.node.path }}</code> を打ち込んでください</label>
                      <input id="purge-confirm" v-model="purgeConfirm" class="input" type="text" autocomplete="off" spellcheck="false" />
                    </div>
                    <div class="field">
                      <label for="purge-reason">理由（必須。記録に残ります）</label>
                      <textarea id="purge-reason" v-model="purgeReason" class="input" rows="2" maxlength="500" placeholder="例: 誤った手順で、経緯として残す価値も無い" />
                    </div>
                  </template>
                </template>
                <div class="confirm-actions">
                  <button type="submit" class="btn btn-danger" :disabled="!purgeReady || purging">{{ purging ? '消しています…' : '完全に消す' }}</button>
                  <button type="button" class="btn btn-ghost" @click="purgeOpen = false">やめる</button>
                </div>
              </form>
              <p v-if="actionError" class="action-error" role="alert">{{ actionError }}</p>
              <RouterLink v-if="current.pending_proposals > 0" :to="{ path: '/proposals', query: { node: current.node.id } }" class="awaiting">
                このノードに、あなたの承認待ちの変更提案が {{ current.pending_proposals }} 件あります
              </RouterLink>
            </header>

            <RenderedMarkdown :body="current.body" :base-path="current.node.path" :design-vars="nodeDesign?.vars" :design="nodeDesign?.design" />
          </article>
          <SlideViewer ref="slideViewerRef" :node="current.node" :body="current.body" />

          <MetaPane
            ref="metaRef"
            class="meta-pane"
            :node="current.node"
            :outline="current.outline"
            :backlinks="current.backlinks"
            :lease="current.lease"
            :releasing="releasing"
            :protecting="protecting"
            :protect-error="protectError"
            @release="release"
            @protect="setProtected"
            @design-changed="load(current.node.id)"
          />
          <OutlineSheet v-if="metaBelow && current.outline.length > 1" :outline="current.outline" />
          <PaneResizer
            v-if="!narrow"
            v-model="articleWidth"
            class="resize-article"
            :min="360"
            :max="3000"
            :scale="centeredScale"
            :measure="() => articleRef?.offsetWidth ?? 0"
            label="本文の幅"
          />
          <PaneResizer
            v-if="!narrow"
            v-model="metaWidth"
            class="resize-meta"
            :min="220"
            :max="640"
            :scale="centeredScale"
            :measure="() => metaRef?.$el?.offsetWidth ?? 0"
            label="情報欄の幅"
          />
          <PaneResizer
            v-if="!narrow"
            v-model="docLeft"
            class="resize-doc-left"
            :min="0"
            :max="1200"
            :measure="measureDocLeft"
            label="本文の左の余白"
          />
        </div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.knowledge {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: var(--tree-w, var(--size-pane-notelist)) minmax(0, 1fr);
  position: relative;
}
/* つまみは境目に置く（PaneResizer が中心を left に合わせる） */
.resize-tree {
  left: var(--tree-w, var(--size-pane-notelist));
}

/* --- 木 --------------------------------------------------------------- */
.tree-pane {
  overflow-y: auto;
  padding: var(--space-3) var(--space-2) var(--space-6);
  border-right: var(--border-hairline) solid var(--color-rule-2);
  background: var(--color-desk);
}
.tree-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: 0 var(--space-2) var(--space-2);
}
.count {
  font-size: var(--text-2xs);
  color: var(--color-muted);
}
/* 削除したノードは木に出ないので、辿り着ける入口を木の下に置く。取り込みも木を増やす操作なのでここに */
.tree-foot {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-4);
  margin-top: var(--space-4);
  padding: var(--space-2);
  border-top: var(--border-hairline) solid var(--color-rule-2);
}
.tree-foot-link {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  color: var(--color-muted);
  text-decoration: none;
  cursor: pointer;
}
.tree-foot-link:hover {
  color: var(--color-ink);
}
.tree-head-spacer {
  flex: 1;
}
.pick-toggle {
  font-size: var(--text-2xs);
  min-height: var(--size-control-xs);
  padding: 0 var(--space-2);
}
.pick-toggle[aria-pressed='true'] {
  color: var(--color-accent-d);
}
/* 選んでいる数と「書き出す」。木を下へ送っても見えるよう、木の上に貼り付ける */
.pick-bar {
  position: sticky;
  top: calc(-1 * var(--space-3));
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin: 0 0 var(--space-2);
  padding: var(--space-2);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
}
.pick-count {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}
.pick-actions {
  display: flex;
  gap: var(--space-1);
}
.pane-error {
  color: var(--color-rubric);
  font-size: var(--text-xs);
  padding: 0 var(--space-2);
}

/* --- 本文 ------------------------------------------------------------- */
.doc-area {
  overflow-y: auto;
  min-width: 0;
}

.doc-wrap {
  display: grid;
  /* 本文の列の既定幅。器の既定（--size-page + 情報欄）から gap と左右の余白を引いた値で、つまみを足す前と同じ見た目になる */
  --article-default: calc(var(--size-page) - var(--space-8) - var(--space-6) * 2);
  grid-template-columns: minmax(0, var(--article-w, var(--article-default))) var(--meta-w, var(--size-pane-propose));
  gap: var(--space-8);
  align-items: start;
  /* 器は中身の幅ちょうど。画面が狭ければ本文の列が縮む（情報欄の幅は保つ） */
  max-width: calc(var(--article-w, var(--article-default)) + var(--meta-w, var(--size-pane-propose)) + var(--space-8) + var(--space-6) * 2);
  margin: 0 auto;
  padding: var(--space-6) var(--space-6) var(--space-12);
  position: relative;
}
/* 本文と情報欄の間（gap の真ん中）。本文の幅を変える */
.resize-article {
  left: calc(100% - var(--space-6) - var(--meta-w, var(--size-pane-propose)) - var(--space-8) / 2);
}
/*
 * 器の右端 = 情報欄の右端。情報欄の幅を変える。
 * 端ちょうどに置くと、はみ出した半分で doc-area に横スクロールが出るので、右の余白の内側に置く。
 */
.resize-meta {
  left: calc(100% - var(--space-6) / 2);
}
/* 左の余白を決めたら中央寄せをやめて左に寄せる。器の幅は右側で受け止める */
.doc-wrap.left-set {
  margin-left: var(--doc-left);
  margin-right: auto;
}
/* 器の左端（左の余白の内側）。木のつまみと重ならないよう、余白の中に置く */
.resize-doc-left {
  left: calc(var(--space-6) / 2);
}

.doc {
  padding: var(--space-10) var(--space-10) var(--space-12);
  min-width: 0;
}

.doc-head {
  margin-bottom: var(--space-8);
}

.crumb {
  margin: 0 0 var(--space-2);
}
.path {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}

/* 文書名は表題の声（金の用途 3 の「文書名」に当たるが、文字は墨のまま。罫で十分なため） */
.title {
  margin: 0 0 var(--space-3);
  font-size: var(--doc-title);
  line-height: var(--leading-display);
  overflow-wrap: anywhere;
}

.byline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0 0 var(--space-4);
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.draft {
  border-style: dashed;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.actions .btn {
  text-decoration: none;
}

/* 共有のメニュー。ボタンの下に開き、外を押すと閉じる */
.share-menu {
  position: relative;
}
.menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 20;
}
.menu {
  position: absolute;
  top: calc(100% + var(--space-1));
  left: 0;
  z-index: 21;
  width: min(var(--size-menu-lg), calc(100vw - 2 * var(--space-4)));
  display: flex;
  flex-direction: column;
  padding: var(--space-1);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  box-shadow: var(--shadow-md);
}
.menu-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  min-height: var(--size-tap);
  padding: var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  font-family: var(--font-ui);
  font-size: var(--text-sm);
  color: var(--color-ink);
  text-align: left;
  cursor: pointer;
}
.menu-item:hover,
.menu-item:focus-visible {
  background: color-mix(in srgb, var(--color-ink) 5%, transparent);
}
.menu-hint {
  font-size: var(--text-2xs);
  color: var(--color-muted);
}

/* 削除の確認と、削除済みの知らせ。消す操作は朱の文字だけで示し、面は塗らない（design.md: 朱の塗りを作らない） */
.confirm-panel,
/* 完全に消すのを断る理由の一覧。押せない理由と直しに行く先を並べる */
.purge-blockers ul {
  margin: 0 0 var(--space-2);
  padding-left: var(--space-4);
  font-size: var(--text-sm);
}

/* リンクのコピー・パスのリンクの移動案内。操作の結果を知らせるだけなので、帯ほど目立たせない */
.copied-note,
.moved-note {
  margin: var(--space-3) 0 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.archived-note {
  margin-top: var(--space-4);
  padding: var(--space-3) var(--space-4);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-left: var(--border-marker) solid var(--color-rubric);
  border-radius: var(--radius-md);
  font-size: var(--text-sm);
}
.confirm-panel p,
.archived-note p {
  margin: 0 0 var(--space-2);
}
.confirm-title {
  color: var(--color-ink);
  font-weight: var(--weight-ui-strong);
}
.confirm-text,
.archived-reason {
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.archived-by {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
}
.confirm-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.confirm-actions .btn {
  text-decoration: none;
}
.restore-form {
  margin-top: var(--space-3);
}
/* 引退は削除ほど強く知らせなくてよいので、朱ではなく罫の色の印にする */
.retired-note {
  border-left-color: var(--color-rule-2);
}
.field-label {
  display: block;
  margin-bottom: var(--space-1);
}
.lifecycle-choices {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-4);
}
.lifecycle-choice {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}
.field {
  margin-bottom: var(--space-3);
}
.action-error {
  margin: var(--space-2) 0 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}

/* あなたの番です（金の用途 4）。枠だけで示し、塗らない */
.awaiting {
  display: block;
  margin-top: var(--space-4);
  padding: var(--space-2) var(--space-3);
  border: var(--border-hairline) solid var(--color-accent);
  border-radius: var(--radius-md);
  color: var(--color-accent-d);
  font-size: var(--text-sm);
  text-decoration: none;
}
.awaiting:hover {
  background: color-mix(in srgb, var(--color-accent) 10%, transparent);
}

.meta-pane {
  position: sticky;
  top: var(--space-6);
  padding-top: var(--space-4);
}

.state,
.state-error {
  padding: var(--space-10) var(--space-6);
  color: var(--color-muted);
}
.state-error {
  color: var(--color-rubric);
}
/* 0 件のときは「選んで」と言っても選べるものが無いので、増やしかたを案内する */
.empty p {
  margin: 0 0 var(--space-2);
}
.empty .empty-title {
  color: var(--color-ink);
}

/* --- 狭い画面 ----------------------------------------------------------- */
@media (max-width: 1100px) {
  .doc-wrap {
    grid-template-columns: minmax(0, 1fr);
    max-width: calc(var(--article-w, var(--article-default)) + var(--space-6) * 2);
  }
  /* 情報欄が本文の下に回ると、器の右端は本文の右端になる。本文のつまみをそこへ移し、情報欄のつまみは出さない */
  .resize-article {
    left: calc(100% - var(--space-6) / 2);
  }
  .resize-meta {
    display: none;
  }
  .meta-pane {
    position: static;
    padding: 0 var(--space-2);
  }
}

@media (max-width: 900px) {
  .knowledge {
    grid-template-columns: minmax(0, 1fr);
  }
  /* 木はドロワー。動かすのは transform だけ（design.md: Motion） */
  .tree-pane {
    position: fixed;
    top: 0;
    bottom: 0;
    left: 0;
    z-index: 50;
    width: min(var(--size-menu-xl), 86vw);
    box-shadow: var(--shadow-lg);
    transform: translateX(-100%);
    transition: transform var(--dur-3) var(--ease-out);
    visibility: hidden;
  }
  .tree-pane.open {
    transform: none;
    visibility: visible;
  }
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 45;
    background: var(--color-scrim-soft);
  }
}

@media (max-width: 720px) {
  .doc-wrap {
    padding: 0 0 var(--space-10);
    gap: var(--space-6);
  }
  .doc {
    padding: var(--space-6) var(--space-4) var(--space-8);
    box-shadow: none;
  }
  .meta-pane {
    padding: 0 var(--space-4);
  }
}

@media (prefers-reduced-motion: reduce) {
  .tree-pane {
    transition: none;
  }
}
</style>
