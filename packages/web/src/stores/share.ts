import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { EMPTY_SCOPE, coveredBy, scopeIsEmpty, toggleScope, type ShareScope } from '@/render/share'

/**
 * 共有（書き出し・取り込み）の開け閉めと、木の複数選択（docs/design/sharing.md §2）。
 *
 * 選んだものは木（PathTree）・ナレッジ画面の帯・書き出しダイアログの 3 か所で見るのでストアに置く。
 * ダイアログは App.vue に 1 つだけ置き、どの画面からでも開けるようにする（設定画面の「取り込む」も同じもの）。
 */
export const useShareStore = defineStore('share', () => {
  /** 木を複数選択のモードにしているか。 */
  const selecting = ref(false)
  /** 木で選んだもの。 */
  const scope = ref<ShareScope>({ ...EMPTY_SCOPE })
  /** 選んだノードの id → path（段を選んだときに、その下で個別に選んでいたものを外すのに使う）。 */
  const idPaths = new Map<string, string>()
  /** 選んだ段の下にあるノードの数（木の段の descendants。表示の数だけに使う）。 */
  const prefixCounts = new Map<string, number>()

  /** 書き出しダイアログに渡す範囲と、その見出し。null なら閉じている。 */
  const exportTarget = ref<{ scope: ShareScope; label: string } | null>(null)
  const importOpen = ref(false)

  /** 選んだ数の目安（段はその下のノードの数で数える。下書きを入れるかで実際の件数は preview が決める）。 */
  const selectedCount = computed(
    () => scope.value.ids.length + scope.value.prefixes.reduce((sum, prefix) => sum + (prefixCounts.get(prefix) ?? 0), 0),
  )
  const hasSelection = computed(() => !scopeIsEmpty(scope.value))

  function toggleNode(id: string, path: string): void {
    idPaths.set(id, path)
    scope.value = toggleScope(scope.value, { kind: 'node', id }, (key) => idPaths.get(key))
  }

  /** 段を選ぶ（その下全部、段のノード自身も含む）。count は木が知っている子孫の数（段のノード自身を足す）。 */
  function togglePrefix(path: string, count: number): void {
    prefixCounts.set(path, count)
    scope.value = toggleScope(scope.value, { kind: 'prefix', path }, (key) => idPaths.get(key))
  }

  /** そのパスが選ばれているか。'self' はそれ自身を選んだ、'covered' は上の段を選んだので含まれる。 */
  function stateOf(path: string, id: string | null): 'self' | 'covered' | null {
    if (scope.value.prefixes.includes(path)) return 'self'
    if (id && scope.value.ids.includes(id)) return 'self'
    const above = coveredBy(path, scope.value.prefixes)
    return above && above !== path ? 'covered' : null
  }

  function clear(): void {
    scope.value = { ...EMPTY_SCOPE }
    idPaths.clear()
    prefixCounts.clear()
  }

  function startSelecting(): void {
    selecting.value = true
  }

  function stopSelecting(): void {
    selecting.value = false
    clear()
  }

  function openExport(target: ShareScope, label: string): void {
    exportTarget.value = { scope: { ...target, ids: [...target.ids], prefixes: [...target.prefixes] }, label }
  }

  /** 木で選んだものを書き出す。 */
  function exportSelection(): void {
    if (!hasSelection.value) return
    openExport(scope.value, `選んだ ${selectedCount.value} 件`)
  }

  return {
    selecting,
    scope,
    selectedCount,
    hasSelection,
    exportTarget,
    importOpen,
    toggleNode,
    togglePrefix,
    stateOf,
    clear,
    startSelecting,
    stopSelecting,
    openExport,
    exportSelection,
  }
})
