import { computed, shallowRef, type ComputedRef } from 'vue'

/**
 * =============================================================================
 * 数式（TeX）の組版
 * =============================================================================
 * 文書の中の `$$ … $$` / ```math / `$…$` を、KaTeX で組んだ HTML に変えます。
 *
 * KaTeX は本体と書体で数百 KB あるので、mermaid と同じく **動的 import** で
 * 読み込みます。数式が 1 つも無い文書では読み込まれません。
 *
 * 読み込みは非同期ですが、組版そのものは同期です。そこで読み込み済みの本体を
 * モジュール全体で共有する `shallowRef` に置いています。こうしておくと、
 * 読み込みが終わった瞬間に、これを参照している computed（＝画面に出ている
 * 数式すべて）がまとめて描き直されます。読み込みが終わるまでは TeX の原文を
 * そのまま出すので、文字が消える時間はありません。
 */

// vellum frontend/src/composables/useKatex.ts からコピー（VELLUM.md）。
// 変えたのは、組み上がった HTML を DOMPurify に通すことだけ（trust:false でも
// 画面へ流し込む HTML は必ず許可リストを通す、という Synapstor の決まりに揃えるため）。
import { sanitizeKatexHtml } from './useSanitize'

type Katex = typeof import('katex').default

/** 読み込み済みの KaTeX 本体。まだなら null（＝TeX の原文を出す）。 */
const katex = shallowRef<Katex | null>(null)

/** 読み込みは 1 度だけで済むので、Promise をモジュール全体で共有します。 */
let katexReady: Promise<Katex> | null = null

/**
 * KaTeX 本体と、その組版に必要な CSS を読み込みます。
 * CSS も一緒に動的 import しているのは、数式のない文書で
 * 書体ファイル（KaTeX_Main 等）まで落とさせないためです。
 */
export function loadKatex(): Promise<Katex> {
  if (katexReady) return katexReady

  katexReady = Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([module]) => {
    katex.value = module.default
    return module.default
  })

  return katexReady
}

/** 数式 1 つぶんの組版結果。 */
export interface RenderedMath {
  /** 組み上がった HTML。まだ KaTeX が読み込まれていなければ空文字。 */
  html: string
  /** TeX として読めなかったときの理由（日本語ではなく KaTeX の原文）。 */
  error: string
}

/**
 * TeX を HTML に組みます。
 *
 * @param tex         TeX の原文
 * @param displayMode 独立した数式ブロックなら true、文中の数式なら false
 *
 * 【throwOnError を false にしている理由】
 * 書きかけの式や、KaTeX が知らない命令が 1 つあるだけで文書全体の表示が
 * 止まるのは困ります。false にしておくと、KaTeX は読めなかった部分だけを
 * 朱で出し、残りはふつうに組んでくれます。
 *
 * 【trust を false にしている理由】
 * 本文はエージェントも書き、人がそれを読みます。
 * true にすると `\href` や `\htmlData` で任意の URL・属性を差し込めてしまうため、
 * 既定（false）のまま使います。
 */
export function renderMath(tex: string, displayMode: boolean, output: 'htmlAndMathml' | 'mathml' = 'htmlAndMathml'): RenderedMath {
  const engine = katex.value
  if (!engine) return { html: '', error: '' }

  try {
    return {
      html: sanitizeKatexHtml(
        engine.renderToString(tex, {
          displayMode,
          throwOnError: false,
          trust: false,
          // 読めなかった部分の色。朱は「壊れている」の合図に使う色です
          errorColor: 'var(--color-rubric)',
          // 書き出す HTML は mathml だけにする（KaTeX の CSS と書体を data: で抱えずに、ブラウザが組める）
          output,
        }),
      ),
      error: '',
    }
  } catch (e) {
    // throwOnError: false でも、閉じ括弧の不足など一部は例外で返ってきます
    return { html: '', error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 数式を描く部品のための composable。
 * 呼ばれた時点で KaTeX の読み込みを始め、読み終わったかどうかを返します。
 */
export function useKatex(): { ready: ComputedRef<boolean>; renderMath: typeof renderMath } {
  void loadKatex()
  return {
    ready: computed(() => katex.value !== null),
    renderMath,
  }
}
