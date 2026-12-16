import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { issueApiToken, loadConfigFile, loadPlugins, startServer, type RunningServer } from '@synapstor/server'
import { parseActor } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { checklistBlocks, parseChecklist, summarizeChecklist } from './index.js'

// プラグインの dist を設定ファイル経由で読み込む（serve と同じ道筋）。先に tsc -b が要る
const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(pluginDir, '../..')

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

const agent = parseActor('agent:claude-code')

/** 投げられた SynapstorError の issues。instanceof ではなく形で見る（プラグインと serve は dist、テストは src を読むため）。 */
function issuesOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return JSON.stringify((error as { extra?: { issues?: unknown } }).extra?.issues ?? null)
  }
  throw new Error('投げられませんでした')
}

const RUNBOOK = `# API のデプロイ

\`\`\`checklist
- [x] main を最新にする
- [ ] npm run build
- [ ] serve を再起動する
\`\`\`
`

describe('checklist 記法', () => {
  it('手順の行だけを許し、済んだ数で要約する', () => {
    expect(parseChecklist('- [x] a\n\n- [ ] b').steps.map((s) => [s.done, s.text])).toEqual([
      [true, 'a'],
      [false, 'b'],
    ])
    expect(parseChecklist('- [ ] a\nただの文').problems).toEqual([expect.objectContaining({ severity: 'error', line: 1 })])
    expect(summarizeChecklist('- [x] a\n- [X] b\n- [ ] c')).toBe('2/3 done')
    expect(checklistBlocks(RUNBOOK)).toEqual(['- [x] main を最新にする\n- [ ] npm run build\n- [ ] serve を再起動する'])
  })
})

describe('synapstor.config.json の plugins から読み込む', () => {
  async function serveWithPlugin(): Promise<RunningServer> {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-plugin-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    // 設定ファイルからの相対パス（ディレクトリ = package.json の main）で指す
    writeFileSync(
      join(dir, 'synapstor.config.json'),
      JSON.stringify({ humanName: 'synaps', mirror: { enabled: false }, plugins: [relative(dir, pluginDir)] }),
    )
    const config = loadConfigFile(join(dir, 'synapstor.config.json'))
    const running = await startServer({ ...config, port: 0, webDistDir: null, mirror: null, log: () => undefined })
    cleanups.push(() => running.stop())
    return running
  }

  it('kind・記法・ツールが登録され、frontmatter と記法の検証が効く', async () => {
    const { core } = await serveWithPlugin()
    const schema = core.describeSchema(agent)
    expect(schema.kinds.find((k) => k.name === 'runbook')).toMatchObject({ plugin: 'runbook', governance: 'open' })
    expect(schema.notations.find((n) => n.fence === 'checklist')).toMatchObject({ validates: true, summarizes: true })
    expect(schema.plugin_tools.map((t) => t.name)).toEqual(['runbook__list_steps'])

    // service: タグが無ければ frontmatter のスキーマで拒否
    expect(issuesOf(() => core.createNode(agent, { path: '/runbooks/api', kind: 'runbook', tldr: 't', body: RUNBOOK }))).toContain('service:<name>')
    // 手順でない行は記法の検証で拒否
    expect(
      issuesOf(() => core.createNode(agent, { path: '/runbooks/api', kind: 'runbook', tldr: 't', tags: ['service:api'], body: '```checklist\nやること\n```\n' })),
    ).toContain('checklist (line 2)')

    const created = core.createNode(agent, { path: '/runbooks/api', kind: 'runbook', tldr: 'API のデプロイ手順', tags: ['service:api'], body: RUNBOOK })
    expect(created.outcome).toBe('applied')
    const text = (await core.callPluginTool(agent, 'runbook__list_steps', { ref: '/runbooks/api', only_open: true })) as string
    expect(text).toContain('|r1|1/3 done')
    expect(text).toContain('2. [ ] npm run build')
    expect(text).not.toContain('main を最新にする')
    expect(text).toContain('next: step 2')

    // 大きなチェックリストは collapse_blocks で記法の要約に畳まれる
    const long = Array.from({ length: 25 }, (_, i) => `- [${i < 5 ? 'x' : ' '}] step ${i}`).join('\n')
    core.createNode(agent, { path: '/runbooks/long', kind: 'runbook', tldr: 't', tags: ['service:api'], body: `## 手順\n\n\`\`\`checklist\n${long}\n\`\`\`\n` })
    expect(core.fetchNode(agent, { ref: '/runbooks/long', collapse_blocks: true }).body).toContain('[checklist: 5/25 done, 25 lines, #手順]')
  })

  it('MCP（/mcp）の tools/list に載り、エージェントが呼べる', async () => {
    const running = await serveWithPlugin()
    const token = issueApiToken(running.core, { actor: 'agent:claude-code' }).token
    running.core.createNode(agent, { path: '/runbooks/api', kind: 'runbook', tldr: 't', tags: ['service:api'], body: RUNBOOK })
    const client = new Client({ name: 'plugin-test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', running.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
    cleanups.push(() => client.close())
    const tools = await client.listTools()
    expect(tools.tools.find((t) => t.name === 'runbook__list_steps')?.inputSchema).toMatchObject({ type: 'object', properties: { ref: { type: 'string' } } })
    const result = await client.callTool({ name: 'runbook__list_steps', arguments: { ref: '/runbooks/api' } })
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain('1. [x] main を最新にする')
    // runbook でないノードを渡したら hint つきの VALIDATION_FAILED
    running.core.createNode(agent, { path: '/memory/x', kind: 'memory', tldr: 't', body: 'x' })
    const wrong = await client.callTool({ name: 'runbook__list_steps', arguments: { ref: '/memory/x' } })
    expect(wrong.isError).toBe(true)
    expect((wrong.content as Array<{ text: string }>)[0]!.text).toContain('VALIDATION_FAILED')
  })

  it('パッケージ名でも読め、見つからなければ設定の誤りとして案内する', async () => {
    const [plugin] = await loadPlugins({ rootDir: repoRoot, plugins: ['@synapstor/plugin-example-runbook'] })
    expect(plugin?.name).toBe('runbook')
    await expect(loadPlugins({ rootDir: repoRoot, plugins: ['./no/such/plugin'] })).rejects.toThrow(/プラグイン \.\/no\/such\/plugin が見つかりません/)
  })
})
