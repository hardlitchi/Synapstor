import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue'

import { SECURE_KEYS, secureKeysFor } from '@/render/mermaidConfig'
import { sanitizeSvg } from './useSanitize'

// vellum frontend/src/composables/useMermaid.ts からコピー（VELLUM.md）。
// 変えた点:
//   - securityLevel を 'loose' から 'strict' へ。本文はエージェントも書くので、
//     ラベルの HTML とクリック時のスクリプト（click ... call）を mermaid 側で止める。
//   - 出てきた SVG をさらに DOMPurify に通す（二重の柵。mermaid の不具合に頼らない）。
//   - 書体を tokens.css の --font-body から読む（vellum は Lora を直書きしていた）。

/**
 * =============================================================================
 * mermaid 図の描画
 * =============================================================================
 * 文書の中の ```mermaid コードブロックを、SVG の図に描き直します。
 *
 * mermaid はサイズが大きいライブラリなので、**動的 import** で読み込みます。
 * こうしておくと、図が 1 つも無いページでは mermaid が読み込まれず、
 * 最初の表示が速くなります。
 */

/** mermaid の初期化は 1 度だけで済むので、モジュール全体で共有します。 */
let mermaidReady: Promise<typeof import('mermaid').default> | null = null

/**
 * oklch などのモダンな CSS カラーフォーマットを、Mermaid が理解できる rgb(...) 形式に変換します。
 * ブラウザの計算スタイル（computed style）を利用します。
 */
function parseToRgb(colorStr: string): string {
  if (!colorStr) return ''
  const trimmed = colorStr.trim()
  if (trimmed.startsWith('#') || trimmed.startsWith('rgb') || trimmed.startsWith('hsl') || trimmed === 'transparent') {
    return trimmed
  }

  try {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    const ctx = canvas.getContext('2d')
    if (!ctx) return trimmed

    ctx.fillStyle = trimmed
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    
    if (a === 255) {
      return `rgb(${r}, ${g}, ${b})`
    } else {
      return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`
    }
  } catch {
    return trimmed
  }
}

/**
 * mermaid を読み込み、Classical デザインシステムの色に合わせて初期化します。
 * 2 回目以降は同じ Promise を返すため、初期化は 1 度しか走りません。
 */
function loadMermaid(): Promise<typeof import('mermaid').default> {
  if (mermaidReady) return mermaidReady

  mermaidReady = import('mermaid').then((module) => {
    const mermaid = module.default

    // CSS 変数から実際の色を読み出して、図の配色をデザインシステムに揃えます
    const styles = getComputedStyle(document.documentElement)
    const cssVar = (name: string, fallback: string): string => {
      const raw = styles.getPropertyValue(name).trim()
      return raw ? parseToRgb(raw) : fallback
    }

    const accent = cssVar('--color-accent', '#b68235')
    const text = cssVar('--color-text', '#201f1d')
    const background = cssVar('--color-bg', '#f3f2f2')

    mermaid.initialize({
      secure: [...SECURE_KEYS],
      startOnLoad: false,
      securityLevel: 'strict',
      // mermaid 13 は既定で配色を CSS 変数（var(--_l) など）で渡す。値の中身を確かめられない var() は
      // sanitizeSvg が落とすので（svgStyle.ts の OPAQUE_VALUE）、図が真っ黒になる。値をじかに書かせる
      output: { cssVariables: false },
      theme: 'base',
      // ラベルはいつも SVG の text で描かれる（mermaid 13 で HTML のラベルは別のプラグインになり、入れていない）。
      // HTML のラベルは DOMPurify の SVG 用の許可リストを通らず文字ごと消えるので、そのプラグインは足さない。
      flowchart: { curve: 'basis' },
      fontFamily: styles.getPropertyValue('--font-body').trim() || 'serif',
      themeVariables: {
        background,
        // 図形は塗らず、線だけで描くのが Classical の方針です
        primaryColor: 'transparent',
        secondaryColor: 'transparent',
        tertiaryColor: 'transparent',
        primaryTextColor: text,
        secondaryTextColor: text,
        tertiaryTextColor: text,
        primaryBorderColor: accent,
        secondaryBorderColor: accent,
        tertiaryBorderColor: accent,
        lineColor: accent,
        textColor: text,
        // autonumber の番号は、文字色で塗った丸の上に載る。base のままだと番号も文字色になり、
        // 黒丸だけが並んで読めないので、背景の色で抜く
        sequenceNumberColor: background,
        fontSize: '14px',
      },
    })

    return mermaid
  })

  return mermaidReady
}

/**
 * 図を 1 つ描く。先に設定だけを読ませ、書体や CSS を差し込む設定があれば、その図に限ってその区分ごと止める
 * （理由は render/mermaidConfig.ts）。parse の結果は mermaid が覚えているので、読み直しにはならない。
 */
async function draw(id: string, code: string): Promise<string> {
  const mermaid = await loadMermaid()
  const { config } = await mermaid.parse(code)
  const { svg } = await mermaid.render(id, code, { config: { secure: secureKeysFor(config) } })
  return svg
}

/** 図に一意な id を振るための連番。 */
let renderSeq = 0

/**
 * 1 つの図を描いて、sanitize 済みの SVG を返す（部品を使わない呼び手用。HTML の書き出し）。
 * 画面の図と同じ初期化・同じ柵（securityLevel 'strict' と sanitizeSvg）を通す。
 * 描けなければ例外。mermaid が計測用に body へ足した要素は、失敗しても残さない。
 */
export async function renderMermaidSvg(code: string): Promise<{ svg: string; id: string }> {
  renderSeq += 1
  const id = `mermaid-${renderSeq}`
  try {
    return { svg: sanitizeSvg(await draw(id, code)), id }
  } catch (e) {
    document.getElementById(`d${id}`)?.remove()
    document.getElementById(id)?.remove()
    throw e
  }
}

/**
 * 1 つの mermaid 図を描画する composable。
 *
 * @param source 図のソース（`flowchart LR …` など）。変わるたびに描き直します
 * @returns
 *   - `svg`   描画済みの SVG 文字列（`v-html` で表示します）
 *   - `error` 失敗したときのメッセージ。成功時は空文字
 *   - `id`    svg に振られた id（失敗時は空文字）
 *
 * @example
 *   const { svg, error } = useMermaid(computed(() => props.code))
 */
export function useMermaid(source: Ref<string>) {
  const svg = ref('')
  const error = ref('')
  /** svg の要素に振られた id（`mermaid-3`）。全画面に同じ図をもう 1 枚出すとき、id を付け替えるのに使う。 */
  const id = ref('')

  /** いま描画中のソース。描画中に source が変わった場合の取り違えを防ぎます。 */
  let renderingFor = ''
  /** mermaid.render に渡した id（失敗時の片付けに使う）。 */
  let renderId = ''

  const render = async (): Promise<void> => {
    const code = source.value?.trim() ?? ''
    if (!code) {
      svg.value = ''
      error.value = ''
      return
    }

    renderingFor = code

    try {
      renderSeq += 1
      renderId = `mermaid-${renderSeq}`
      const thisId = renderId
      const rendered = await draw(thisId, code)

      // 描画中に別のソースへ切り替わっていたら、古い結果は捨てます
      if (renderingFor !== code) return

      // mermaid は svg に height 属性と `max-width: 640px` のようなインライン
      // スタイルを付けてきます。そのままだと図が小さいまま中央に寄るので、
      // 高さの固定を外し、幅は親に合わせて伸び縮みするように書き換えます。
      svg.value = sanitizeSvg(
        rendered
          .replace(/<svg([^>]*?)\sheight="[^"]*"/, '<svg$1')
          .replace(/max-width:\s*[\d.]+px/, 'max-width: 100%'),
      )
      id.value = thisId
      error.value = ''
    } catch {
      // 失敗した描画は、mermaid が計測用に body の末尾へ足した要素を残していく。
      // 放っておくと画面の端に崩れた図の欠片が見えるので、ここで片付ける
      document.getElementById(`d${renderId}`)?.remove()
      document.getElementById(renderId)?.remove()
      if (renderingFor !== code) return
      svg.value = ''
      id.value = ''
      error.value = '図を描けませんでした — mermaid の書き方を確かめてください'
    }
  }

  onMounted(render)
  watch(source, render)

  // 片付け：描画結果を捨てて、遅れて返ってきた結果を無視させます
  onUnmounted(() => {
    renderingFor = ''
  })

  return { svg, error, id }
}
