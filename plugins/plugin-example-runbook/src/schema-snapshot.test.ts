import { pluginToolName, toInlineJsonSchema } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { ListStepsInput, PLUGIN_NAME, runbookFrontmatter } from './index.js'

/**
 * 見本プラグインのスキーマが、core を通ったあとエージェントにどう見えるかの golden。
 * プラグインは自分の zod を core に渡し、core（shared の toInlineJsonSchema）が変換する。
 * プラグイン側の zod と core 側の変換器の組み合わせが変わったとき、tools/list（ツール）と
 * describe_schema（frontmatter_schema）の形が黙って変わらないことをここで確かめる。
 */
describe('見本プラグインの JSON Schema（golden）', () => {
  it('ツールの入力と kind の frontmatter が記録と一致する', async () => {
    const out = {
      tool: { name: pluginToolName(PLUGIN_NAME, 'list_steps'), inputSchema: toInlineJsonSchema(ListStepsInput) },
      // describe_schema の frontmatter_schema（core の safeJsonSchema と同じ変換）。ツールの入力ではないので
      // Gemini 互換の検査は掛からない（loose は additionalProperties: true として残る）
      runbookFrontmatter: toInlineJsonSchema(runbookFrontmatter),
    }
    await expect(`${JSON.stringify(out, null, 2)}\n`).toMatchFileSnapshot('./__snapshots__/plugin-schemas.json')
  })
})
