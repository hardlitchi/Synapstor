import { defineStore } from 'pinia'
import { ref } from 'vue'

/**
 * 画面の開け閉めだけを持つ（データは持たない）。vellum の uiStore と同じ分けかた。
 * ドロワーと検索ダイアログは、ヘッダーとビューの両方から開くのでここに置く。
 */
export const useUiStore = defineStore('ui', () => {
  /** 狭い画面で、左の木をドロワーとして開いているか。 */
  const drawerOpen = ref(false)
  /** ⌘K の検索ダイアログ。 */
  const searchOpen = ref(false)
  /** 検索ダイアログを開くときに入れておく言葉（編集画面の検索置換から広げたとき）。 */
  const searchSeed = ref('')

  function openSearch(seed = ''): void {
    searchSeed.value = seed
    searchOpen.value = true
  }

  return { drawerOpen, searchOpen, searchSeed, openSearch }
})
