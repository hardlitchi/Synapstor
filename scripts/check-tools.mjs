#!/usr/bin/env node
/**
 * 動いている serve の tools/list を、各ベンダーのツール定義の制約で検査する（docs/design/compat-report.md）。
 *
 *   SYNAPSTOR_URL=http://127.0.0.1:7777 SYNAPSTOR_TOKEN=syn_... node scripts/check-tools.mjs
 *   node scripts/check-tools.mjs tools.json        # MCP Inspector の --method tools/list の出力など
 *
 * 単体テスト（shared の tools.test.ts）は zod から作ったスキーマを見るが、ここでは配線を通った
 * 実際の応答を見る。SDK やプラグインの登録の途中で形が変わっても、クライアントに届く形で気付けるように。
 * 先に `npm run build` が要る（shared の dist を使う）。
 */
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { findGeminiSchemaProblems, TOOL_NAME_PATTERN } from '@synapstor/shared'

/** 名前の規則。出典と確認日は compat-report.md に書いた。 */
const NAME_RULES = [
  { vendor: 'Synapstor (decisions §11)', pattern: TOOL_NAME_PATTERN },
  { vendor: 'Claude (Messages API tools[].name)', pattern: /^[a-zA-Z0-9_-]{1,64}$/ },
  { vendor: 'Gemini (FunctionDeclaration.name)', pattern: /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/ },
  { vendor: 'OpenAI (function.name)', pattern: /^[a-zA-Z0-9_-]{1,64}$/ },
]
/** OpenAI の function.description の上限。いちばん厳しいので、これに収めておく。 */
const DESCRIPTION_MAX = 1024

async function loadTools() {
  const file = process.argv[2]
  if (file) {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return { source: file, tools: data.tools ?? data }
  }
  const url = process.env.SYNAPSTOR_URL ?? 'http://127.0.0.1:7777'
  const token = process.env.SYNAPSTOR_TOKEN
  if (!token) {
    console.error('SYNAPSTOR_TOKEN を設定するか、tools/list の JSON ファイルを引数に渡してください。')
    process.exit(2)
  }
  const client = new Client({ name: 'synapstor-check-tools', version: '0.1.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  try {
    const { tools } = await client.listTools()
    return { source: `${url}/mcp`, tools }
  } finally {
    await client.close()
  }
}

const { source, tools } = await loadTools()
const failures = []
for (const tool of tools) {
  for (const rule of NAME_RULES) {
    if (!rule.pattern.test(tool.name)) failures.push(`${tool.name}: ${rule.vendor} の名前の規則 ${rule.pattern} に合いません`)
  }
  if ((tool.description ?? '').length > DESCRIPTION_MAX) failures.push(`${tool.name}: description が ${DESCRIPTION_MAX} 字を超えています`)
  for (const problem of findGeminiSchemaProblems(tool.inputSchema)) failures.push(`${tool.name}: ${problem.at}: ${problem.message}`)
}
const names = tools.map((t) => t.name)
if (new Set(names).size !== names.length) failures.push('ツール名が重複しています')

console.log(`${source}: ${tools.length} ツール（${names.join(', ')}）`)
if (failures.length > 0) {
  for (const line of failures) console.log(`  ✗ ${line}`)
  process.exit(1)
}
console.log(`  ✓ 名前（${NAME_RULES.map((r) => r.vendor.split(' ')[0]).join(' / ')}）、description ${DESCRIPTION_MAX} 字以内、入力スキーマ（Gemini の制約）すべて合格`)
