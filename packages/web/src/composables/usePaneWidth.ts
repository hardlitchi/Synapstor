import { ref, watch, type Ref } from 'vue'

import { parseStoredWidth, type PaneLimits } from '@/layout/paneWidth'

/**
 * 利用者がドラッグで決めたペインの幅を、端末（ブラウザ）ごとに覚えておく。
 * サーバーに置かないのは、同じ人でも PC とタブレットで欲しい幅が違うため。
 * null は「まだ触っていない」= CSS の既定幅に任せる。既定を CSS 側（tokens.css）に残しておけば、
 * 触っていない人には今までと同じ見た目が出る。
 *
 * localStorage はプライベートモードなどで投げることがあるので、読み書きとも握りつぶす
 * （幅を覚えられないだけで、画面は動く）。
 */
export function usePaneWidth(name: string, fallback: number | null, limits: PaneLimits): Ref<number | null> {
  const key = `synapstor.pane.${name}`
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(key)
  } catch {
    raw = null
  }
  const width = ref<number | null>(parseStoredWidth(raw, fallback, limits))
  watch(width, (value) => {
    try {
      if (value === null) window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, String(value))
    } catch {
      // 覚えられないだけ。次に開いたときは既定の幅に戻る
    }
  })
  return width
}

/** null（既定）のときは style に何も足さない。CSS 変数の既定値が効くようにするため。 */
export function widthVar(name: string, value: number | null): Record<string, string> {
  return value === null ? {} : { [name]: `${value}px` }
}
