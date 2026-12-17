import { CHART_HINT, GHERKIN_HINT, parseGherkin, summarizeChart, validateChart as validateChartSource, parseWireframe, summarizeGherkin, summarizeWireframe, WIREFRAME_HINT } from '@synapstor/markdown-core'
import katex from 'katex'
import { definePlugin, type Diagnostic } from './host.js'

/**
 * =============================================================================
 * 組込みの記法（decisions §15, §16）
 * =============================================================================
 * kind と同じく、組込みの記法もプラグインと同じ registerNotation で登録する。
 *
 * - math: KaTeX で組めるかをサーバーで確かめ、組めなければ warning を返す（書き込みは通す）。
 *   エージェントは画面を見ないので、壊れた式を書いても気づけない。書いた直後の応答に
 *   warning として返せば、その場で直させられる。拒否にしないのは、KaTeX が対応していない
 *   命令を使った（GitHub の MathJax なら組める）だけの式まで書けなくなるため。
 *   対象は ```` ```math ````・`$$ … $$`・文中の `$…$`（core が 'math' として渡す）。
 * - mermaid: サーバーでは検証しない（mermaid は DOM を要し、Node で動かすと重いため。Web の描画時に
 *   エラーを出す）。fetch_node で大きな図を畳むときの一言要約（図の種類）だけを持つ。
 * - wireframe（decisions §25）: Synapstor で決めた記法なので、parser（markdown-core、DOM 非依存・線形）を
 *   サーバーでも回し、知らない部品・字下げの誤り・上限超えを warning で返す。書き込みは止めない
 *   （知らない部品も箱として描けるため）。describe_schema に短い文法（hint）を載せる。
 * - gherkin（decisions §55）: 仕様の受け入れ条件。行単位の軽い parser（markdown-core）でシナリオの形を見て warning を返す。
 *   Cucumber で実行できるかは見ない（step の定義はコード側にあるため）。
 * - chart（decisions §60）: CSV から表とグラフ。指定と本文に直に書いた CSV を markdown-core で読み、列の名前違い・
 *   数値でないセル・上限超えを warning で返す。添付の CSV（data: /files/…）は置き場を読まない（Web が描くときに同じ検査を出す）。
 * - 構成図の ```deps（旧 decisions §36）は 2026-12-03 に引退した（§46）。今の ```deps はただのコードブロック。
 */

/** parser の行（1 始まり）を Diagnostic の行（0 始まり）にする。 */
export function validateWireframe(source: string): Diagnostic[] {
  return parseWireframe(source).issues.map((issue) => ({
    severity: 'warning' as const,
    message: `wireframe: ${issue.message}`,
    ...(issue.line !== undefined ? { line: issue.line - 1 } : {}),
  }))
}

export function validateChart(source: string): Diagnostic[] {
  return validateChartSource(source).map((issue) => ({
    severity: 'warning' as const,
    message: `chart: ${issue.message}`,
    ...(issue.line !== undefined ? { line: issue.line - 1 } : {}),
  }))
}

export function validateGherkin(source: string): Diagnostic[] {
  return parseGherkin(source).issues.map((issue) => ({ severity: 'warning' as const, message: `gherkin: ${issue.message}`, line: issue.line - 1 }))
}

/** KaTeX のエラーは「KaTeX parse error: …」で始まり長いので、エージェントに返す分だけに縮める。 */
function katexMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const message = raw.replace(/^KaTeX parse error:\s*/, '').replace(/\s+/g, ' ').trim()
  return `KaTeX cannot render this math: ${message.length > 200 ? `${message.slice(0, 200)}…` : message}`
}

export function validateTex(source: string, displayMode = true): Diagnostic[] {
  if (source.trim() === '') return []
  try {
    // trust: false で \href や \includegraphics を効かせない（Web の useKatex と同じ設定）。
    // strict: 'ignore' は数式の中の和文などを「LaTeX と互換でない」と console に出させないため
    // （Web では組めるので、warning にもしない）
    katex.renderToString(source, { throwOnError: true, displayMode, trust: false, strict: 'ignore', output: 'html' })
    return []
  } catch (error) {
    return [{ severity: 'warning', message: katexMessage(error) }]
  }
}

/** mermaid の 1 行目（図の種類）。`%%` のコメントと front matter は飛ばす。 */
export function summarizeMermaid(source: string): string {
  let inFrontmatter = false
  for (const line of source.split('\n')) {
    const text = line.trim()
    if (text === '---') {
      inFrontmatter = !inFrontmatter
      continue
    }
    if (inFrontmatter || text === '' || text.startsWith('%%')) continue
    return text.split(/\s+/)[0] ?? 'diagram'
  }
  return 'diagram'
}

export const builtinNotationsPlugin = definePlugin({
  name: 'notations',
  setup(ctx) {
    ctx.registerNotation({ fence: 'math', validate: (source, context) => validateTex(source, context?.inline !== true) })
    ctx.registerNotation({ fence: 'mermaid', summarize: summarizeMermaid })
    ctx.registerNotation({ fence: 'wireframe', validate: validateWireframe, summarize: summarizeWireframe, hint: WIREFRAME_HINT })
    ctx.registerNotation({ fence: 'chart', validate: validateChart, summarize: summarizeChart, hint: CHART_HINT })
    ctx.registerNotation({ fence: 'gherkin', validate: validateGherkin, summarize: summarizeGherkin, hint: GHERKIN_HINT })
  },
})
