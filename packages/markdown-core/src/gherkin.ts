// 仕様の受け入れ条件に書く ```gherkin の軽い構文検査（decisions §55）。Cucumber の parser は入れず、行単位で見る。
// 目的は「エージェントが書いた受け入れ条件がシナリオの形になっているか」を書いた直後に知らせることで、
// Cucumber で実行できるかまでは保証しない（step の定義はコード側にあり、Synapstor からは見えないため）。
// 英語と日本語のキーワード（Gherkin の公式の ja 辞書から主なもの）を受ける。DOM・依存なし、行数に線形。

export interface GherkinIssue {
  /** 1 始まりの行（フェンスの中の行）。 */
  line: number
  message: string
}

export interface GherkinScenario {
  name: string
  line: number
  tags: string[]
  steps: number
  outline: boolean
  examples: number
}

export interface GherkinDoc {
  feature: string | null
  scenarios: GherkinScenario[]
  issues: GherkinIssue[]
}

const FEATURE = ['Feature', 'Business Need', 'Ability', '機能', 'フィーチャ']
const BACKGROUND = ['Background', '背景']
const RULE = ['Rule', 'ルール']
const OUTLINE = ['Scenario Outline', 'Scenario Template', 'シナリオアウトライン', 'シナリオテンプレート', 'シナリオテンプレ', 'テンプレ']
const SCENARIO = ['Scenario', 'Example', 'シナリオ']
const EXAMPLES = ['Examples', 'Scenarios', '例', 'サンプル']
// 英語の step は後ろに空白が要る。日本語は Gherkin の辞書どおり空白なしでも続けられる（「前提ログインしている」）
const STEPS_EN = ['Given', 'When', 'Then', 'And', 'But', '*']
const STEPS_JA = ['前提', 'もし', 'ならば', 'かつ', 'しかし', '但し', 'ただし']

const HINT_KEYWORDS = 'Feature/Scenario/Given/When/Then/And/But (or 機能/シナリオ/前提/もし/ならば/かつ/しかし)'

function header(text: string, words: readonly string[]): string | null {
  for (const word of words) {
    if (text.startsWith(word)) {
      const rest = text.slice(word.length).trimStart()
      if (rest.startsWith(':') || rest.startsWith('：')) return rest.slice(1).trim()
    }
  }
  return null
}

function isStep(text: string): boolean {
  for (const word of STEPS_EN) if (text === word || text.startsWith(`${word} `)) return true
  for (const word of STEPS_JA) if (text.startsWith(word)) return true
  return false
}

/** 表の行のセル数（`| a | b |` → 2）。 */
function cellCount(text: string): number {
  const inner = text.replace(/^\|/, '').replace(/\|\s*$/, '')
  return inner.split(/(?<!\\)\|/).length
}

export function parseGherkin(source: string): GherkinDoc {
  const doc: GherkinDoc = { feature: null, scenarios: [], issues: [] }
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  let pendingTags: string[] = []
  let current: GherkinScenario | null = null
  // 'none' = まだ見出しの前、'desc' = 見出しの直後（説明の行を許す）、'steps' = step が始まった後
  let phase: 'none' | 'desc' | 'steps' = 'none'
  let inBackground = false
  let docString: string | null = null
  let tableCols: number | null = null
  let afterExamples = false

  const close = () => {
    if (current) {
      if (current.steps === 0) doc.issues.push({ line: current.line, message: `scenario "${current.name || '(no name)'}" has no steps (Given/When/Then)` })
      if (current.outline && current.examples === 0) doc.issues.push({ line: current.line, message: `scenario outline "${current.name || '(no name)'}" has no Examples table` })
    }
    current = null
  }

  lines.forEach((raw, index) => {
    const n = index + 1
    const text = raw.trim()
    if (docString !== null) {
      if (text === docString) docString = null
      return
    }
    if (text === '' || text.startsWith('#')) return
    if (text === '"""' || text === '```') {
      docString = text
      return
    }
    if (text.startsWith('|')) {
      const cols = cellCount(text)
      if (tableCols === null) tableCols = cols
      else if (cols !== tableCols) doc.issues.push({ line: n, message: `table row has ${cols} cells but the first row has ${tableCols}` })
      if (afterExamples && current) current.examples += 1
      return
    }
    tableCols = null
    if (text.startsWith('@')) {
      pendingTags.push(...text.split(/\s+/).filter((t) => t.startsWith('@')))
      return
    }
    const feature = header(text, FEATURE)
    if (feature !== null) {
      close()
      if (doc.feature !== null) doc.issues.push({ line: n, message: 'only one Feature per block' })
      doc.feature = feature
      pendingTags = []
      phase = 'desc'
      inBackground = false
      afterExamples = false
      return
    }
    const background = header(text, BACKGROUND)
    const rule = background === null ? header(text, RULE) : null
    if (background !== null || rule !== null) {
      close()
      pendingTags = []
      phase = 'desc'
      inBackground = background !== null
      afterExamples = false
      return
    }
    const outline = header(text, OUTLINE)
    const scenario = outline === null ? header(text, SCENARIO) : null
    if (outline !== null || scenario !== null) {
      close()
      current = { name: (outline ?? scenario)!, line: n, tags: pendingTags, steps: 0, outline: outline !== null, examples: 0 }
      doc.scenarios.push(current)
      pendingTags = []
      phase = 'desc'
      inBackground = false
      afterExamples = false
      return
    }
    const examples = header(text, EXAMPLES)
    if (examples !== null) {
      pendingTags = []
      if (!current || !current.outline) doc.issues.push({ line: n, message: 'Examples belongs to a Scenario Outline' })
      afterExamples = true
      // 見出しの行は数えない。表の 1 行目（見出し行）も examples に数えるが、0 か否かしか見ないので困らない
      return
    }
    if (isStep(text)) {
      afterExamples = false
      if (!current && !inBackground) doc.issues.push({ line: n, message: 'step outside a Scenario (add "Scenario: <name>" above it)' })
      if (current) current.steps += 1
      phase = 'steps'
      return
    }
    // 見出しの直後の説明は自由文でよい。step が始まった後の自由文は、多くはキーワードの綴り違い
    if (phase !== 'desc') {
      doc.issues.push({ line: n, message: `unknown line "${text.length > 40 ? `${text.slice(0, 40)}…` : text}" (expected ${HINT_KEYWORDS})` })
    }
  })
  close()
  if (docString !== null) doc.issues.push({ line: lines.length, message: `doc string opened with ${docString} is not closed` })
  if (doc.scenarios.length === 0 && doc.issues.length === 0) doc.issues.push({ line: 1, message: 'no Scenario found' })
  return doc
}

/** fetch_node で畳むときの 1 行。 */
export function summarizeGherkin(source: string): string {
  const doc = parseGherkin(source)
  const head = doc.feature ? `feature "${doc.feature}"` : 'gherkin'
  return `${head}: ${doc.scenarios.length} scenario${doc.scenarios.length === 1 ? '' : 's'}`
}

export const GHERKIN_HINT = [
  'Acceptance criteria as Gherkin. Optional "Feature: <name>", then "Scenario: <name>" with Given/When/Then/And/But steps (Japanese: シナリオ/前提/もし/ならば/かつ).',
  'Tag a scenario with the requirement id it verifies, e.g. "@AUTH-12" on the line above "Scenario:". Scenario Outline needs an "Examples:" table.',
].join(' ')
