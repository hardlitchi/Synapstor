import { LIMITS, type NodeSummary, type TreeChild, type TreeStatus } from '@synapstor/shared'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { api } from '@/api'
import { EXPAND_MAX_LEVELS, expandBreadthFirst } from '@/layout/treeExpand'
import { ALL_STATUSES, isAllStatuses, normalizeStatuses, parseStoredStatuses } from '@/layout/treeFilter'

/**
 * 左の木（段ごとに遅延して読む）、パス・id からノードの 1 行を引く写し、受信箱の件数（ヘッダーの「承認待ち」）。
 *
 * 木は全件を読まない。ノードが数千・数万になっても最初の表示が重くならないよう、最上段と
 * 開いている段だけを読み、畳んだ段は開いたときに読む（GET /api/tree）。以前は一覧を 100 件で
 * 読んで木に組んでいたため、101 件目からが木にも本文のリンクにも出なかった。
 *
 * 開いているノードの本文はここに持たない。本文は画面ごとに読み直す
 * （編集画面と閲覧画面が同じ写しを共有すると、保存前の文字が閲覧側に漏れるため）。
 */
/** refresh で引き直す名前の写しの数（パス・id それぞれ）。開いている文書のリンクが収まれば足りる。 */
const REFRESH_KEEP = 200

/** 木の絞り込みを覚えるキー。サーバーでなく端末ごとなのは、ペインの幅（usePaneWidth）と同じ理由。 */
const STATUS_KEY = 'synapstor.tree.status'

function readStoredStatuses(): TreeStatus[] {
  try {
    return parseStoredStatuses(window.localStorage.getItem(STATUS_KEY))
  } catch {
    return [...ALL_STATUSES]
  }
}

export const useKnowledgeStore = defineStore('knowledge', () => {
  /** 段のパス（最上段は ''）→ その直下。読んだ段だけを持つ。 */
  const levels = ref(new Map<string, TreeChild[]>())
  /** 開いている段。初めは全部畳み、表示中のノードの祖先だけを開く（reveal）。 */
  const expanded = ref(new Set<string>())
  /** 木に出るノードの総数（保管済みを除く）。 */
  const total = ref(0)
  const loading = ref(false)
  /** 一度でも最上段を読み終えたか。読む前の 0 件と、本当に 0 件を見分けるため */
  const loaded = ref(false)
  const error = ref<string | null>(null)
  const pendingProposals = ref(0)

  /**
   * 木に見せる status の集合（空は不可）。既定は全部で、そのときは API に status を付けない
   * （絞り込みを知らない今までの呼びかたと同じ要求になる）。
   */
  const statuses = ref<TreeStatus[]>(readStoredStatuses())
  const filtered = computed(() => !isAllStatuses(statuses.value))
  /**
   * 読んだ段が今の絞り込みのものかを見る世代。絞り込みを変えたあとに、変える前の要求の返事が
   * 届いて写しを上書きしないようにする（遅い返事が勝つと、絞った木に絞る前の段が混ざる）。
   */
  let generation = 0
  /** すべて展開・すべて閉じるの世代。新しい操作が前の展開を止めるため。 */
  let expandRun = 0
  const expanding = ref(false)
  /** すべて展開が上限で止まったときの段数。止まらなかったら null。 */
  const expandLimit = ref<number | null>(null)

  /**
   * パス・id → ノードの 1 行。null は「引いたが無かった」。キーが無いものはまだ引いていない。
   * 本文のリンク（パス）とメタデータの関係（id）を名前に直すのに使う。
   */
  const byPath = ref(new Map<string, NodeSummary | null>())
  const byId = ref(new Map<string, NodeSummary | null>())

  /** 段を読んで写しに入れ、その子を返す。絞り込みが変わっていたら写しに入れない（その場合は空を返す）。 */
  async function fetchLevel(parent: string): Promise<TreeChild[]> {
    const mine = generation
    const response = await api().tree(parent || undefined, filtered.value ? statuses.value : undefined)
    if (mine !== generation) return []
    total.value = response.total
    const next = new Map(levels.value)
    next.set(parent, response.children)
    levels.value = next
    return response.children
  }

  /**
   * 最上段と、開いている段を読み直す。畳んだ段の写しは捨てる（次に開いたときに読む）。
   * 書き込みのあと・画面に戻ったときに呼ぶ。開いている段は数段なので、読む量は木の大きさによらない。
   */
  async function loadTree(): Promise<void> {
    loading.value = true
    try {
      const open = ['', ...[...expanded.value].filter((path) => isVisible(path))]
      const kept = new Map([...levels.value].filter(([path]) => open.includes(path)))
      levels.value = kept
      await Promise.all(open.map((path) => fetchLevel(path)))
      loaded.value = true
      error.value = null
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loading.value = false
    }
  }

  /** 祖先がすべて開いているか（畳んだ段の中で開いたままの段は、読み直しても見えない）。 */
  function isVisible(path: string): boolean {
    return ancestorsOf(path).every((ancestor) => expanded.value.has(ancestor))
  }

  async function toggle(path: string): Promise<void> {
    const next = new Set(expanded.value)
    if (next.has(path)) {
      next.delete(path)
      expanded.value = next
      return
    }
    next.add(path)
    expanded.value = next
    if (!levels.value.has(path)) {
      try {
        await fetchLevel(path)
      } catch (e) {
        error.value = e instanceof Error ? e.message : String(e)
      }
    }
  }

  /**
   * 見せる status を変える。読んだ段の写しは全部捨てて読み直す: 段の子・下の件数・総数が
   * 絞り込みで変わるので、畳んだ段の古い写しを残すと、開いたときに絞る前の子が出てしまうため。
   * 開いている段は loadTree がそのまま読み直す（絞った結果に無い段は、空の段になるだけで描かれない）。
   */
  async function setStatuses(next: readonly TreeStatus[]): Promise<void> {
    const normalized = normalizeStatuses(next)
    if (normalized.length === 0) return
    if (normalized.length === statuses.value.length && normalized.every((status, index) => status === statuses.value[index])) return
    statuses.value = normalized
    try {
      if (isAllStatuses(normalized)) window.localStorage.removeItem(STATUS_KEY)
      else window.localStorage.setItem(STATUS_KEY, JSON.stringify(normalized))
    } catch {
      // 覚えられないだけ。次に開いたときは全部を見せる
    }
    generation++
    expandRun++
    expanding.value = false
    expandLimit.value = null
    levels.value = new Map()
    await loadTree()
  }

  /**
   * 下を持つ段を幅優先で全部開く。上限（EXPAND_MAX_LEVELS 段）で止め、止めたら expandLimit に段数を残す
   * （木の上に「多いため N 段まで開きました」を出すため）。読み込みは treeExpand が同時 4 本に絞る。
   */
  async function expandAll(): Promise<void> {
    const run = ++expandRun
    const mine = generation
    const cancelled = () => run !== expandRun || mine !== generation
    expanding.value = true
    expandLimit.value = null
    try {
      const top = levels.value.get('') ?? (await fetchLevel(''))
      if (cancelled()) return
      const folders = (children: readonly TreeChild[]) => children.filter((child) => child.descendants > 0).map((child) => child.path)
      const outcome = await expandBreadthFirst({
        roots: folders(top),
        loadChildren: async (path) => folders(levels.value.get(path) ?? (await fetchLevel(path))),
        // 読めた段から開く。読み込み中の段を先に開くと「読み込んでいます…」が並ぶため
        onOpened: (path) => {
          expanded.value = new Set(expanded.value).add(path)
        },
        isCancelled: cancelled,
      })
      if (!cancelled() && outcome.truncated) expandLimit.value = EXPAND_MAX_LEVELS
    } catch (e) {
      if (!cancelled()) error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (run === expandRun) expanding.value = false
    }
  }

  /**
   * 開いている段を全部畳む。表示中のノードの選択は URL（KnowledgeView の nodeId）が持つので、
   * ここでは触らない（畳んでも開いている文書は閉じない）。読み込み中の展開があれば止める。
   */
  function collapseAll(): void {
    expandRun++
    expanding.value = false
    expandLimit.value = null
    expanded.value = new Set()
  }

  /**
   * そのパスの祖先を開いて、木の中で見えるようにする。表示中のノードを木で見失わないため。
   * ほかの段は開け閉めしない（利用者が開いた段はそのまま）。
   */
  async function reveal(path: string): Promise<void> {
    const ancestors = ancestorsOf(path)
    if (ancestors.length === 0) return
    const next = new Set(expanded.value)
    for (const ancestor of ancestors) next.add(ancestor)
    expanded.value = next
    try {
      await Promise.all(ancestors.filter((ancestor) => !levels.value.has(ancestor)).map((ancestor) => fetchLevel(ancestor)))
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    }
  }

  /** まだ引いていないパス・id をまとめて引く。 */
  async function resolve(request: { paths?: string[]; ids?: string[] }): Promise<void> {
    const paths = [...new Set(request.paths ?? [])].filter((path) => !byPath.value.has(path))
    const ids = [...new Set(request.ids ?? [])].filter((id) => !byId.value.has(id))
    await lookup(paths, ids, false)
  }

  /**
   * 引いて写しに入れる。URL が長くなりすぎないよう LIMITS.lookupMax 件ずつ分ける。
   * replace は写しを引き直した結果で置き換える（refresh 用）。先に空にすると、本文のリンクが
   * 「引いている途中」→「引けた」と 2 回描き直され、そのたびに図（mermaid）を組み直すことになるため。
   */
  async function lookup(paths: string[], ids: string[], replace: boolean): Promise<void> {
    if (paths.length === 0 && ids.length === 0) {
      if (replace) {
        byPath.value = new Map()
        byId.value = new Map()
      }
      return
    }
    const chunks: { paths: string[]; ids: string[] }[] = []
    for (let i = 0; i < Math.max(paths.length, ids.length); i += LIMITS.lookupMax) {
      chunks.push({ paths: paths.slice(i, i + LIMITS.lookupMax), ids: ids.slice(i, i + LIMITS.lookupMax) })
    }
    try {
      const results = await Promise.all(chunks.map((chunk) => api().lookupNodes(chunk)))
      const nextPath = replace ? new Map<string, NodeSummary | null>() : new Map(byPath.value)
      const nextId = replace ? new Map<string, NodeSummary | null>() : new Map(byId.value)
      for (const path of paths) nextPath.set(path, null)
      for (const id of ids) nextId.set(id, null)
      for (const node of results.flatMap((result) => result.items)) {
        if (nextPath.has(node.path)) nextPath.set(node.path, node)
        if (nextId.has(node.id)) nextId.set(node.id, node)
      }
      byPath.value = nextPath
      byId.value = nextId
    } catch {
      // 名前に直せないだけで本文は読めるので、画面は止めない（次の refresh で引き直す）
    }
  }

  async function loadPending(): Promise<void> {
    try {
      // 件数は pending_total で受ける。一覧そのものは要らないので 1 件だけ引く
      const response = await api().listProposals({ state: 'proposed', limit: 1 })
      pendingProposals.value = response.pending_total
    } catch {
      // 件数はおまけの表示なので、読めなくても画面は止めない
    }
  }

  /**
   * 書き込みのあと・画面に戻ったときに呼ぶ。木・名前の写し・件数のどれもが変わりうるため。
   * 名前の写しは、最近引いたキーだけを引き直して置き換える（移動・作成・保管でリンク先が変わるため）。
   * 古いキーを捨てるのは、長く使うと写しが育ち、画面に戻るたびの読み直しが重くなるため。
   * 捨てたキーは、その文書をまた開いたときに引き直す。
   */
  async function refresh(): Promise<void> {
    const recent = (keys: Iterable<string>) => [...keys].slice(-REFRESH_KEEP)
    await Promise.all([loadTree(), loadPending(), lookup(recent(byPath.value.keys()), recent(byId.value.keys()), true)])
  }

  return {
    levels,
    expanded,
    total,
    loading,
    loaded,
    error,
    pendingProposals,
    statuses,
    filtered,
    expanding,
    expandLimit,
    byPath,
    byId,
    loadTree,
    toggle,
    setStatuses,
    expandAll,
    collapseAll,
    reveal,
    resolve,
    loadPending,
    refresh,
  }
})

/** `/a/b/c` → [`/a`, `/a/b`]（自分は含めない）。 */
export function ancestorsOf(path: string): string[] {
  const segments = path.split('/').filter(Boolean)
  return segments.slice(0, -1).map((_, index) => `/${segments.slice(0, index + 1).join('/')}`)
}
