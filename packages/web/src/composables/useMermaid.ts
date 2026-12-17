import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue'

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

/**
 * 図のソース（`%%{init: …}%%` と frontmatter の `config:`）から変えさせない設定。
 * mermaid の `secure` は既定の並びを**置き換える**ので、既定の 6 つ（secure 〜 maxEdges）も並べ直す。
 * mermaid はこの名前を、ディレクティブと frontmatter のどの深さにあっても消す（config.ts の sanitize）。
 *
 * 本文はエージェントも書くので、CSS や書体を差し込める設定は全部ここで止める:
 *   - themeCSS: 任意の CSS がそのまま <style> に入る（position: fixed で画面全体を覆える）
 *   - themeVariables / theme / darkMode / look: 配色・線の描き方をこちらの初期化から外させない。
 *     themeVariables の値は mermaid が文字種で絞るだけで、CSS の値として何でも入る
 *   - fontFamily / altFontFamily と、図ごとの *FontFamily・*Font（sequence・C4・gantt など）:
 *     書体名の欄は CSS の値や style 属性にそのまま入る
 *   - htmlLabels: ラベルを HTML（foreignObject）に戻させない（下の初期化の理由）
 *   - arrowMarkerAbsolute: マーカーを url(<ページの URL>#…) で指させない
 * 図ごとの書体の名前は mermaid 11 / 12 の defaultConfig から拾ったもの。名前が増えたときのために、
 * 実際の defaultConfig からも「書体・CSS」を名に含む設定を足す（secureKeysOf）。
 */
const SECURE_KEYS = [
  // mermaid の既定（置き換えるので並べ直す）
  'secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges',
  // CSS・配色・書体
  'themeCSS', 'themeVariables', 'theme', 'darkMode', 'look', 'handDrawnSeed',
  'fontFamily', 'altFontFamily', 'fontSize', 'fontWeight',
  'actorFontFamily', 'actorFont', 'noteFontFamily', 'noteFont', 'messageFontFamily', 'messageFont',
  'taskFontFamily', 'titleFontFamily', 'personFontFamily', 'personFont', 'systemFontFamily', 'systemFont',
  'containerFontFamily', 'containerFont', 'componentFontFamily', 'componentFont', 'boundaryFontFamily', 'boundaryFont',
  'sectionFills', 'sectionColours', 'actorColours', 'nodeColors', 'labelStyle', 'numberSectionStyles',
  // HTML のラベルと、外の URL を指すマーカー
  'htmlLabels', 'arrowMarkerAbsolute',
]

/** defaultConfig を辿り、書体・CSS・色を名に含む設定を集める（themeVariables の中は丸ごと止めているので見ない）。 */
function secureKeysOf(defaults: unknown): string[] {
  const found = new Set<string>()
  const walk = (value: unknown, depth: number): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 4) return
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'themeVariables') continue
      if (/font|css|style|colou?r|fill/i.test(key)) found.add(key)
      walk(child, depth + 1)
    }
  }
  walk(defaults, 0)
  return [...found]
}

/**
 * 図の種類ごとの look を classic に揃える。mermaid 12 は既定を 'neo'（影付き・角の丸い枠・別の線の引き方）に
 * 変え、しかも全体の look ではなく図の種類ごと（flowchart.look など）に既定を持つので、全体の 1 か所では戻らない。
 * Classical の「塗らず影を付けず、線だけ」に合わせるため、defaultConfig で look を持つ種類をすべて classic にする。
 */
function classicLooks(defaults: unknown): Record<string, { look: 'classic' }> {
  const out: Record<string, { look: 'classic' }> = {}
  if (!defaults || typeof defaults !== 'object') return out
  for (const [key, value] of Object.entries(defaults as Record<string, unknown>)) {
    if (value && typeof value === 'object' && 'look' in value) out[key] = { look: 'classic' }
  }
  return out
}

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

    mermaid.initialize({
      secure: [...new Set([...SECURE_KEYS, ...secureKeysOf(mermaid.mermaidAPI?.defaultConfig)])],
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      // ラベルを HTML（foreignObject）ではなく SVG の text で描かせる。
      // HTML のラベルは DOMPurify の SVG 用の許可リストを通らず、文字ごと消えるため。
      // 本文から HTML を差し込む道が 1 つ減る、という意味でも安全側。
      htmlLabels: false,
      look: 'classic',
      ...classicLooks(mermaid.mermaidAPI?.defaultConfig),
      flowchart: { curve: 'basis', htmlLabels: false, look: 'classic' },
      fontFamily: styles.getPropertyValue('--font-body').trim() || 'serif',
      themeVariables: {
        background: cssVar('--color-bg', '#f3f2f2'),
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
        fontSize: '14px',
      },
    })

    return mermaid
  })

  return mermaidReady
}

/** 図に一意な id を振るための連番。 */
let renderSeq = 0

/**
 * 1 つの図を描いて、sanitize 済みの SVG を返す（部品を使わない呼び手用。HTML の書き出し）。
 * 画面の図と同じ初期化・同じ柵（securityLevel 'strict' と sanitizeSvg）を通す。
 * 描けなければ例外。mermaid が計測用に body へ足した要素は、失敗しても残さない。
 */
export async function renderMermaidSvg(code: string): Promise<{ svg: string; id: string }> {
  const mermaid = await loadMermaid()
  renderSeq += 1
  const id = `mermaid-${renderSeq}`
  try {
    const { svg } = await mermaid.render(id, code)
    return { svg: sanitizeSvg(svg), id }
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
      const mermaid = await loadMermaid()
      renderSeq += 1
      renderId = `mermaid-${renderSeq}`
      const thisId = renderId
      const { svg: rendered } = await mermaid.render(thisId, code)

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
