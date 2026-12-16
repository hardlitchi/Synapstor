import { onBeforeUnmount, ref, type Ref } from 'vue'

/**
 * メディアクエリが当たっているかを ref で持つ。
 * 木をドロワーに畳むかどうかのように、CSS だけでは決められない振る舞い
 * （開いている状態を持つ・フォーカスを移す）の切り替えに使う。見た目だけなら CSS で書く。
 */
export function useMediaQuery(query: string): Ref<boolean> {
  const list = typeof window === 'undefined' ? null : window.matchMedia(query)
  const matches = ref(list?.matches ?? false)
  const onChange = (event: MediaQueryListEvent) => {
    matches.value = event.matches
  }
  list?.addEventListener('change', onChange)
  onBeforeUnmount(() => list?.removeEventListener('change', onChange))
  return matches
}
