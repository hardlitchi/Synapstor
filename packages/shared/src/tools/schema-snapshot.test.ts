import { describe, expect, it } from 'vitest'
import { assertGeminiCompatibleSchema, toInlineJsonSchema } from './json-schema.js'
import { CORE_TOOLS } from './schemas.js'

/**
 * コアツールが tools/list で配る形の golden。
 *
 * エージェントが見るのはこの JSON Schema と description だけで、zod や変換器の版を上げると
 * 意図しないまま形が変わりうる（additionalProperties・const・anyOf・数値の上下限など）。
 * Claude は寛容なので、変わっても Claude だけで試していると気づけない。そこで出力を丸ごと
 * ファイルに残し、差分をレビューで見えるようにする。
 *
 * 形を意図して変えたときは `npx vitest run -u packages/shared` で書き直し、差分を確かめてから入れる。
 */
describe('コアツールの JSON Schema（golden）', () => {
  const tools = Object.values(CORE_TOOLS)
    .map((tool) => ({ name: tool.name, description: tool.description, inputSchema: toInlineJsonSchema(tool.input) }))
    .sort((a, b) => a.name.localeCompare(b.name))

  it('名前・description・入力スキーマが記録と一致する', async () => {
    for (const tool of tools) assertGeminiCompatibleSchema(tool.inputSchema, tool.name)
    await expect(`${JSON.stringify(tools, null, 2)}\n`).toMatchFileSnapshot('./__snapshots__/core-tools.json')
  })

  /**
   * tools/list の大きさの上限。ツール定義はツールを 1 回も呼ぶ前から会話の文脈に載る固定費で、
   * 遅延読み込みの無いクライアント（Gemini CLI・Antigravity など）では接続のたびに全部が入る。
   * 1 つずつは小さい追加でも積もるので、上限を超えたら「その引数・説明は本当に毎回見せる必要があるか」を
   * 先に考える（ツールを増やさない decisions §10 と同じ理由）。上げるときは理由をコミットに書く。
   * 2026-11-20 時点で合計 16,150 字・最大 report_status 2,893 字。
   * 2026-11-29: 利用者の依頼で attach_file と propose_mutation の op（replace_file / remove_file）を足し、合計 18,000・1 ツール 3,200 に上げた（decisions §40）。
   * 2026-12-15: 利用者の依頼「テンプレートからの作成をエージェントも」で create_node に from_template を足し、合計を 18,200 に上げた（decisions §59。新しいツールにはせず引数 1 つ）。
   */
  it('定義の大きさが上限に収まる（合計・1 ツールあたり）', () => {
    const TOTAL_MAX_CHARS = 18_200
    const PER_TOOL_MAX_CHARS = 3_200
    expect(JSON.stringify(tools).length).toBeLessThanOrEqual(TOTAL_MAX_CHARS)
    const over = tools.map((tool) => ({ name: tool.name, chars: JSON.stringify(tool).length })).filter((tool) => tool.chars > PER_TOOL_MAX_CHARS)
    expect(over).toEqual([])
  })

  /**
   * 検証に落ちたときの issues はそのまま VALIDATION_FAILED としてエージェントに返る（path と message）。
   * 文言が変わるとエージェントの直しかたが変わるので、これも golden にして差分を見えるようにする。
   * 入力は「何も渡さない」と「どのフィールドにも型の違う値（オブジェクト）を渡す」の 2 通り。
   */
  it('検証に落ちたときの issues（path と message）が記録と一致する', async () => {
    const out: Record<string, unknown> = {}
    for (const tool of Object.values(CORE_TOOLS).sort((a, b) => a.name.localeCompare(b.name))) {
      const shape = (toInlineJsonSchema(tool.input).properties ?? {}) as Record<string, unknown>
      const wrong = Object.fromEntries(Object.keys(shape).map((key) => [key, { wrong: true }]))
      out[tool.name] = {
        empty: issues(tool.input.safeParse({})),
        wrong_types: issues(tool.input.safeParse(wrong)),
      }
    }
    await expect(`${JSON.stringify(out, null, 2)}\n`).toMatchFileSnapshot('./__snapshots__/core-tools-issues.json')
  })
})

function issues(result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } }) {
  if (result.success) return 'ok'
  return result.error!.issues.map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
}
