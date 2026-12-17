// @synapstor/plugin-example-runbook — プラグインの見本（docs/guide/plugins.md）。
//
// 登録点 3 つ（decisions §15）を 1 つずつ使う:
//   kind     runbook（frontmatter の zod スキーマで service:<name> タグを必須にする）
//   記法     ```checklist（1 行 1 手順の `- [ ]` / `- [x]` だけを許し、「3/5 済み」に要約する）
//   ツール   runbook__list_steps（runbook の手順を、本文を丸ごと読まずに一覧する）
//
// core は型だけを import する。実行時に core を読み込むと、serve が持っている core とは別の
// 写しを掴みうる（プラグインを別の場所に置いたとき）ので、書き込みも読み取りも必ずハンドラに
// 渡される ctx.core を通す。shared は SynapstorError（エラーの形と hint）のために実行時にも使う。
import type { Diagnostic, SynapstorPlugin } from '@synapstor/core'
import { SynapstorError } from '@synapstor/shared'
import { z } from 'zod'

export const PLUGIN_NAME = 'runbook'

// --- checklist 記法 -----------------------------------------------------------------

export interface ChecklistStep {
  done: boolean
  text: string
  /** フェンスの中の行（0 始まり）。 */
  line: number
}

const STEP = /^[-*+] \[( |x|X)\] (.+)$/

/**
 * フェンスの中身を手順に分ける。手順でも空行でもない行は problems に入れる。
 * 自由な文を許さないのは、エージェントが「どこまで済んだか」を行の形だけで確実に読めるようにするため。
 */
export function parseChecklist(source: string): { steps: ChecklistStep[]; problems: Diagnostic[] } {
  const steps: ChecklistStep[] = []
  const problems: Diagnostic[] = []
  source.split(/\r?\n/).forEach((raw, line) => {
    const trimmed = raw.trim()
    if (trimmed === '') return
    const match = STEP.exec(trimmed)
    if (match) steps.push({ done: match[1] !== ' ', text: match[2]!, line })
    else problems.push({ severity: 'error', line, message: 'Each line must be a task: "- [ ] step" or "- [x] step"' })
  })
  if (steps.length === 0 && problems.length === 0) {
    problems.push({ severity: 'warning', message: 'Empty checklist' })
  }
  return { steps, problems }
}

export function summarizeChecklist(source: string): string {
  const { steps } = parseChecklist(source)
  return `${steps.filter((s) => s.done).length}/${steps.length} done`
}

/**
 * 本文から ```checklist のフェンスを抜き出す。markdown-core に頼らず自前で読むのは、
 * プラグインが core の内部（解析器）の形に縛られないようにするため。入れ子や字下げしたフェンスは
 * 見ない（手順書のチェックリストは本文の地に置く前提）。
 */
export function checklistBlocks(body: string): string[] {
  const blocks: string[] = []
  const lines = body.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const open = /^(`{3,}|~{3,})\s*checklist\b/.exec(lines[i]!)
    if (!open) continue
    const fence = open[1]!
    const content: string[] = []
    let j = i + 1
    for (; j < lines.length; j++) {
      if (lines[j]!.startsWith(fence[0]!.repeat(fence.length)) && lines[j]!.trim().replace(/[`~]/g, '') === '') break
      content.push(lines[j]!)
    }
    blocks.push(content.join('\n'))
    i = j
  }
  return blocks
}

// --- kind -----------------------------------------------------------------

/**
 * runbook の frontmatter。どのサービスの手順書かが分からないと、障害のときに探せないので
 * `service:<name>` のタグを 1 つ以上求める。ほかのキーは素通し（zod 4 の loose）にする。
 */
export const runbookFrontmatter = z
  .object({
    tags: z
      .array(z.string())
      .refine((tags) => tags.some((tag) => /^service:[a-z0-9][a-z0-9._-]*$/.test(tag)), 'A runbook needs a "service:<name>" tag'),
  })
  .loose()

// --- ツール -----------------------------------------------------------------

/** 入力はフラット（decisions §11）。ref と真偽値 1 つだけ。 */
export const ListStepsInput = z.object({
  ref: z.string().min(1).max(512).describe('Runbook node id or path, e.g. /runbooks/api-deploy'),
  only_open: z.boolean().optional().describe('List only steps that are not done yet'),
})

const plugin: SynapstorPlugin = {
  name: PLUGIN_NAME,
  setup(ctx) {
    ctx.registerKind({
      name: 'runbook',
      description: 'Operational runbook. Needs a service:<name> tag. Put steps in ```checklist blocks.',
      // 障害対応の後にエージェントが手順を直すことが多いので、直接書けるようにする（保護したいものは protected に）
      governanceDefault: 'open',
      frontmatterSchema: runbookFrontmatter,
    })

    ctx.registerNotation({
      fence: 'checklist',
      validate: (source) => parseChecklist(source).problems,
      summarize: summarizeChecklist,
    })

    ctx.registerTool({
      name: 'list_steps',
      description: 'List the checklist steps of a runbook (done / open) without reading the whole body.',
      inputSchema: ListStepsInput,
      handler: ({ core }, input, principal) => {
        const result = core.fetchNode(principal, { ref: input.ref, max_chars: 100_000 })
        const { node } = result
        if (node.kind !== 'runbook') {
          throw new SynapstorError('VALIDATION_FAILED', `${node.path} は runbook ではありません（${node.kind}）`, 'Pass the id or path of a node whose kind is runbook (search_index with kind=runbook).', {
            issues: [{ path: 'ref', message: `kind is ${node.kind}, not runbook` }],
          })
        }
        const steps = checklistBlocks(result.body ?? '').flatMap((block) => parseChecklist(block).steps)
        const done = steps.filter((s) => s.done).length
        const shown = input.only_open ? steps.filter((s) => !s.done) : steps
        const lines = [`${node.id}|runbook|${node.path}|r${node.rev}|${done}/${steps.length} done`]
        if (steps.length === 0) lines.push('No ```checklist blocks. Add one with propose_mutation.')
        steps.forEach((step, index) => {
          if (shown.includes(step)) lines.push(`${index + 1}. [${step.done ? 'x' : ' '}] ${step.text}`)
        })
        const next = steps.findIndex((s) => !s.done)
        if (next >= 0) lines.push(`next: step ${next + 1}. To tick it, propose_mutation with base_rev=${node.rev}.`)
        return lines.join('\n')
      },
    })
  },
}

export default plugin
