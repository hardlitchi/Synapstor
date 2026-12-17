import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { ManualClock, openSqliteRepositories, SynapstorCore } from '@synapstor/core'
import { CORE_TOOL_NAMES, parseActor } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { SYNAPSTOR_INSTRUCTIONS } from './instructions.js'
import { classifyUpstreamError, mcpEndpoint, runStdioProxy, unavailableMessage, type StdioProxyHandle } from './proxy.js'
import { createMcpServer } from './server.js'

const TOKEN = 'test-token'
const agent = parseActor('agent:claude-code')

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

/**
 * serve の代わりの小さな HTTP サーバー。server パッケージと同じく stateless の Streamable HTTP で、
 * 要求ごとに createMcpServer を作る。Bearer トークンだけを見て principal を決める。
 */
async function startUpstream(core: SynapstorCore, port = 0): Promise<{ url: string; http: HttpServer; requests: string[]; textOnlyHeaders: Array<string | undefined> }> {
  const requests: string[] = []
  const textOnlyHeaders: Array<string | undefined> = []
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      requests.push(`${req.method} ${req.url}`)
      if (req.url !== '/mcp') return void res.writeHead(404).end()
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end('unauthorized')
      if (req.method !== 'POST') return void res.writeHead(405).end()
      const flag = req.headers['x-synapstor-text-only']
      textOnlyHeaders.push(typeof flag === 'string' ? flag : undefined)
      const server = createMcpServer(core, agent, { textOnly: flag === '1' })
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res)
    })()
  })
  await new Promise<void>((resolve) => http.listen(port, '127.0.0.1', resolve))
  const address = http.address() as AddressInfo
  cleanups.push(() => new Promise<void>((resolve) => http.close(() => resolve())))
  return { url: `http://127.0.0.1:${address.port}`, http, requests, textOnlyHeaders }
}

/** プロキシの stdin / stdout を PassThrough にして、改行区切り JSON-RPC（stdio の枠組み）で話すクライアント側。 */
class PipeClientTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void
  onclose?: () => void
  onerror?: (error: Error) => void
  private readonly buffer = new ReadBuffer()

  constructor(
    private readonly toProxy: PassThrough,
    private readonly fromProxy: PassThrough,
  ) {}

  async start(): Promise<void> {
    this.fromProxy.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk)
      for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) this.onmessage?.(message)
    })
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.toProxy.write(serializeMessage(message))
  }

  async close(): Promise<void> {
    this.onclose?.()
  }
}

async function startProxy(url: string, token = TOKEN, textOnly?: boolean) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const logs: string[] = []
  const proxy: StdioProxyHandle = await runStdioProxy({ url, token, stdin, stdout, log: (m) => logs.push(m), connectTimeoutMs: 2000, ...(textOnly !== undefined ? { textOnly } : {}) })
  const client = new Client({ name: 'stdio-test', version: '1.0.0' })
  await client.connect(new PipeClientTransport(stdin, stdout))
  cleanups.push(async () => {
    await client.close()
    await proxy.close()
  })
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as CallToolResult
  return { proxy, client, call, logs }
}

function makeCore() {
  return new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock: new ManualClock(), rateLimit: false })
}

function textOf(result: CallToolResult): string {
  const first = result.content[0]
  if (!first || first.type !== 'text') throw new Error('content[0] が text ではありません')
  return first.text
}

/** 使われていないポートを 1 つ取る（いったん listen して閉じる）。 */
async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

describe('mcpEndpoint', () => {
  it('/mcp を補い、重ねない', () => {
    expect(mcpEndpoint('http://127.0.0.1:7777').href).toBe('http://127.0.0.1:7777/mcp')
    expect(mcpEndpoint('http://127.0.0.1:7777/').href).toBe('http://127.0.0.1:7777/mcp')
    expect(mcpEndpoint('http://127.0.0.1:7777/mcp').href).toBe('http://127.0.0.1:7777/mcp')
  })
})

describe('stdio プロキシ（end-to-end）', () => {
  it('tools・prompts・resources を Streamable HTTP の serve へ中継し、instructions も通す', async () => {
    const core = makeCore()
    const upstream = await startUpstream(core)
    const { proxy, client, call } = await startProxy(upstream.url)
    expect(proxy.upstreamConnected).toBe(true)
    expect(client.getInstructions()).toBe(SYNAPSTOR_INSTRUCTIONS)

    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...CORE_TOOL_NAMES].sort())

    const created = await call('create_node', { path: '/memory/proxy', kind: 'memory', tldr: '中継のテスト', body: '# 中継\n\n本文\n' })
    expect(textOf(created)).toMatch(/^applied r1\n/)
    const id = (created.structuredContent as { node: { id: string; author: string } }).node.id
    // 作者は serve 側のトークンから決まる
    expect((created.structuredContent as { node: { author: string } }).node.author).toBe('agent:claude-code')
    expect(core.getNode(agent, id).node.path).toBe('/memory/proxy')

    const search = textOf(await call('search_index', { path_prefix: '/memory' }))
    expect(search.split('\n')[0]).toBe(`${id}|memory|/memory/proxy|draft|r1|-|中継のテスト`)

    const conflict = await call('propose_mutation', { ref: id, base_rev: 5, reason: 'x', title: 't' })
    expect(conflict.isError).toBe(true)
    expect(textOf(conflict)).toMatch(/^ERROR REVISION_CONFLICT: /)

    const prompt = await client.getPrompt({ name: 'synapstor_onboard' })
    expect(prompt.messages).toHaveLength(1)
    const resource = await client.readResource({ uri: `synapstor://node/${id}` })
    expect((resource.contents[0] as { text: string }).text).toContain('path: "/memory/proxy"')
    const templates = await client.listResourceTemplates()
    expect(templates.resourceTemplates[0]?.uriTemplate).toBe('synapstor://node/{id}')

    // 中継先は /mcp への POST だけ（stateless なので GET の SSE は 405 で断っている）
    expect(upstream.requests.every((r) => r.endsWith(' /mcp'))).toBe(true)
  })

  it('textOnly を X-Synapstor-Text-Only で serve に伝え、指定が無ければ付けない（decisions §54）', async () => {
    const core = makeCore()
    const upstream = await startUpstream(core)
    const lean = await startProxy(upstream.url, TOKEN, true)
    const result = await lean.call('search_index', { path_prefix: '/memory' })
    expect(result.structuredContent).toBeUndefined()
    expect(textOf(result)).toContain('no matches')
    expect(upstream.textOnlyHeaders.length).toBeGreaterThan(0)
    expect(upstream.textOnlyHeaders.every((h) => h === '1')).toBe(true)

    const before = upstream.textOnlyHeaders.length
    const plain = await startProxy(upstream.url)
    expect((await plain.call('search_index', { path_prefix: '/memory' })).structuredContent).toBeDefined()
    expect(upstream.textOnlyHeaders.slice(before).every((h) => h === undefined)).toBe(true)
  })

  it('serve が居なくても起動し、どの要求にも serve の起動を促すエラーを返す。後から起動すればつながる', async () => {
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    const { proxy, client, call, logs } = await startProxy(url)
    expect(proxy.upstreamConnected).toBe(false)
    // instructions は同じパッケージの正本で代わりに返す
    expect(client.getInstructions()).toBe(SYNAPSTOR_INSTRUCTIONS)

    const message = `Synapstor server at ${url} is not running (ECONNREFUSED). Start it with \`synapstor serve\``
    await expect(client.listTools()).rejects.toThrow(message)
    const result = await call('search_index', {})
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(message)
    await expect(client.listPrompts()).rejects.toThrow(message)
    expect(logs.some((line) => line.includes(message))).toBe(true)

    // serve を起動すると、次の要求でつなぎ直す
    await startUpstream(makeCore(), port)
    const { tools } = await client.listTools()
    expect(tools).toHaveLength(CORE_TOOL_NAMES.length)
  })

  it('トークンが違えば、トークンを直すよう伝える', async () => {
    const upstream = await startUpstream(makeCore())
    const { proxy, call } = await startProxy(upstream.url, 'wrong-token')
    expect(proxy.upstreamConnected).toBe(false)
    const result = await call('search_index', {})
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('rejected the connection token (HTTP 401)')
    expect(textOf(result)).toContain('SYNAPSTOR_TOKEN')
  })
})

describe('上流の失敗の見分け（classifyUpstreamError）', () => {
  it('プロキシの 407 と HTML の 403 はトークンの誤りにしない', () => {
    const proxyAuth = classifyUpstreamError(new StreamableHTTPError(407, 'Error POSTing to endpoint: <html>Proxy Authentication Required</html>'))
    expect(proxyAuth.kind).toBe('proxy-auth')
    expect(unavailableMessage(proxyAuth, 'http://127.0.0.1:7777')).toContain('NO_PROXY')
    const html = classifyUpstreamError(new StreamableHTTPError(403, 'Error POSTing to endpoint: <!DOCTYPE html><title>Access denied</title>'))
    expect(html.kind).toBe('not-synapstor')
    expect(unavailableMessage(html, 'http://127.0.0.1:7777')).not.toContain('token')
    expect(classifyUpstreamError(new StreamableHTTPError(-1, 'Unexpected content type: text/html')).kind).toBe('not-synapstor')
  })

  it('serve の Host の断りと、トークンの断りを分ける', () => {
    const host = JSON.stringify({ error: { code: 'FORBIDDEN', message: 'このホスト名からの接続は許可されていません', hint: 'Add the host name to server.allowedHosts in synapstor.config.json (or pass --allow-host to `synapstor serve`).' } })
    expect(classifyUpstreamError(new StreamableHTTPError(403, `Error POSTing to endpoint: ${host}`)).kind).toBe('host-forbidden')
    const auth = JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: '認証が必要です', hint: 'x' } })
    expect(classifyUpstreamError(new StreamableHTTPError(401, `Error POSTing to endpoint: ${auth}`)).kind).toBe('unauthenticated')
  })

  it('fetch の失敗は cause のコードで分ける', () => {
    const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7777'), { code: 'ECONNREFUSED' }) })
    expect(classifyUpstreamError(refused).kind).toBe('refused')
    const tls = new TypeError('fetch failed', { cause: Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }) })
    expect(classifyUpstreamError(tls).kind).toBe('tls')
  })
})
