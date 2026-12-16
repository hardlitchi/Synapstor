import type { Readable, Writable } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { classifyFetchError, classifyHttpFailure, MCP_TEXT_ONLY_HEADER, type ReachFailure } from '@synapstor/shared'
import { SYNAPSTOR_INSTRUCTIONS } from './instructions.js'
import { SERVER_NAME, SERVER_VERSION } from './server.js'

/**
 * =============================================================================
 * stdio プロキシ（`synapstor mcp`、decisions §4）
 * =============================================================================
 * 書き手は `synapstor serve` の 1 プロセスだけにしている（SQLite を複数プロセスから
 * 書かせると、ロック待ちや楽観ロックの判定をプロセスごとに持つことになるため）。
 * stdio しか話せないクライアント（多くの CLI エージェント）のために、ここは受けた要求を
 * serve の Streamable HTTP（/mcp）へそのまま中継するだけで、DB は開かない。
 *
 * serve が居ないときも起動はする。起動に失敗するとクライアントは「MCP サーバーが落ちた」
 * としか表示せず、利用者が原因に辿り着けないため。代わりに各要求で対処（serve の起動）を
 * 示すエラーを返し、stderr にも書く。serve が後から起動されたら次の要求でつなぎ直す。
 */

export const DEFAULT_SYNAPSTOR_URL = 'http://127.0.0.1:7777'

export interface StdioProxyOptions {
  /** serve の URL（`/mcp` は省略可）。既定は環境変数 SYNAPSTOR_URL か http://127.0.0.1:7777。 */
  url?: string
  /** 接続トークン。既定は環境変数 SYNAPSTOR_TOKEN。 */
  token?: string
  /** テスト用。既定は process.stdin / process.stdout。 */
  stdin?: Readable
  stdout?: Writable
  /** 診断の出力先。stdout は MCP の通信路なので、既定は stderr。 */
  log?: (message: string) => void
  /** 上流への接続（initialize）を待つ上限。 */
  connectTimeoutMs?: number
  /**
   * serve に structuredContent を省かせる（true）か、付けさせる（false）か（X-Synapstor-Text-Only、decisions §54）。
   * 省けばインスタンスの既定（SYNAPSTOR_MCP_TEXT_ONLY）に従う。
   */
  textOnly?: boolean
}

export interface StdioProxyHandle {
  /** 下流（stdio）側のサーバー。 */
  server: Server
  /** 起動時に上流へつながったか。 */
  upstreamConnected: boolean
  close(): Promise<void>
}

/** serve へつなげないときのエラー。どの要求でも同じ文で、対処（serve の起動）を示す。 */
export class UpstreamUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpstreamUnavailableError'
  }
}

export function mcpEndpoint(url: string): URL {
  const base = new URL(url)
  if (!base.pathname.replace(/\/+$/, '').endsWith('/mcp')) {
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/mcp`
  }
  return base
}

export async function runStdioProxy(options: StdioProxyOptions = {}): Promise<StdioProxyHandle> {
  const url = options.url ?? process.env.SYNAPSTOR_URL ?? DEFAULT_SYNAPSTOR_URL
  const token = options.token ?? process.env.SYNAPSTOR_TOKEN
  const log = options.log ?? ((message: string) => process.stderr.write(`[synapstor mcp] ${message}\n`))
  if (!token) log('SYNAPSTOR_TOKEN is not set; the server will reject requests. Issue a token with `synapstor token`.')

  const upstream = new Upstream(mcpEndpoint(url), url, token, log, options.connectTimeoutMs ?? 5000, options.textOnly)
  const upstreamConnected = await upstream.tryConnect()

  // instructions は initialize の応答に載るので、起動時に上流から取れたものを渡す。
  // つながらなかったときは同じパッケージの正本を使う（中身は serve が返すものと同じ）
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {}, prompts: {}, resources: {} },
      instructions: upstream.instructions ?? SYNAPSTOR_INSTRUCTIONS,
    },
  )

  const unavailable = (error: unknown): never => {
    if (error instanceof UpstreamUnavailableError) throw new McpError(ErrorCode.InternalError, error.message)
    throw error
  }

  server.setRequestHandler(ListToolsRequestSchema, (request) =>
    upstream.call((client) => client.listTools(request.params)).catch(unavailable),
  )
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      // callTool ではなく生の request にする。callTool は outputSchema の検証などクライアント側の
      // 解釈を挟むが、中継は上流の応答をそのまま渡すのが役目なので
      return await upstream.call((client) => client.request({ method: 'tools/call', params: request.params }, CallToolResultSchema))
    } catch (error) {
      // ツール呼び出しの失敗は isError の結果にする。JSON-RPC のエラーだとモデルに文面が届かないクライアントがある
      if (error instanceof UpstreamUnavailableError) {
        return { content: [{ type: 'text' as const, text: `ERROR SERVER_UNREACHABLE: ${error.message}` }], isError: true }
      }
      throw error
    }
  })
  server.setRequestHandler(ListPromptsRequestSchema, (request) =>
    upstream.call((client) => client.listPrompts(request.params)).catch(unavailable),
  )
  server.setRequestHandler(GetPromptRequestSchema, (request) =>
    upstream.call((client) => client.getPrompt(request.params)).catch(unavailable),
  )
  server.setRequestHandler(ListResourcesRequestSchema, (request) =>
    upstream.call((client) => client.listResources(request.params)).catch(unavailable),
  )
  server.setRequestHandler(ListResourceTemplatesRequestSchema, (request) =>
    upstream.call((client) => client.listResourceTemplates(request.params)).catch(unavailable),
  )
  server.setRequestHandler(ReadResourceRequestSchema, (request) =>
    upstream.call((client) => client.readResource(request.params)).catch(unavailable),
  )

  const transport = new StdioServerTransport(options.stdin, options.stdout)
  server.onclose = () => {
    void upstream.close()
  }
  await server.connect(transport)

  return {
    server,
    upstreamConnected,
    close: async () => {
      await server.close()
      await upstream.close()
    },
  }
}

/** 上流（serve の /mcp）への接続。切れたら次の要求でつなぎ直す。 */
class Upstream {
  instructions: string | undefined
  private client: Client | null = null
  private connecting: Promise<Client> | null = null

  constructor(
    private readonly endpoint: URL,
    private readonly displayUrl: string,
    private readonly token: string | undefined,
    private readonly log: (message: string) => void,
    private readonly timeoutMs: number,
    private readonly textOnly?: boolean,
  ) {}

  async tryConnect(): Promise<boolean> {
    try {
      await this.get()
      return true
    } catch (error) {
      if (error instanceof UpstreamUnavailableError) return false
      throw error
    }
  }

  /** 要求を上流へ送る。接続が切れていたら 1 回だけつなぎ直して送り直す（serve の再起動に追従するため）。 */
  async call<T>(work: (client: Client) => Promise<T>): Promise<T> {
    const client = await this.get()
    try {
      return await work(client)
    } catch (error) {
      if (!isConnectionError(error)) throw error
      this.log(`lost connection to ${this.displayUrl} (${describe(error)}); reconnecting`)
      await this.reset()
      const retry = await this.get()
      try {
        return await work(retry)
      } catch (again) {
        if (isConnectionError(again)) throw this.unavailable(again)
        throw again
      }
    }
  }

  async close(): Promise<void> {
    await this.reset()
  }

  private get(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client)
    this.connecting ??= this.connect().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  private async connect(): Promise<Client> {
    const client = new Client({ name: 'synapstor-stdio-proxy', version: SERVER_VERSION })
    const headers: Record<string, string> = {}
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    if (this.textOnly !== undefined) headers[MCP_TEXT_ONLY_HEADER] = this.textOnly ? '1' : '0'
    const transport = new StreamableHTTPClientTransport(this.endpoint, { requestInit: { headers } })
    try {
      await client.connect(transport, { timeout: this.timeoutMs })
    } catch (error) {
      await client.close().catch(() => {})
      throw this.unavailable(error)
    }
    client.onclose = () => {
      if (this.client === client) this.client = null
    }
    this.client = client
    this.instructions = client.getInstructions()
    this.log(`connected to ${this.endpoint.href}`)
    return client
  }

  private async reset(): Promise<void> {
    const client = this.client
    this.client = null
    if (client) await client.close().catch(() => {})
  }

  private unavailable(error: unknown): UpstreamUnavailableError {
    const message = unavailableMessage(classifyUpstreamError(error), this.displayUrl)
    this.log(`${message} (${describe(error)})`)
    return new UpstreamUnavailableError(message)
  }
}

/**
 * 上流の失敗を種類に分ける。SDK は HTTP の失敗を StreamableHTTPError（code = HTTP 状態、message に本文）にし、
 * 通信の失敗は fetch の TypeError のまま投げる。以前は 401 と 403 をどちらも「トークンが無効」、それ以外を
 * 「serve を起動して」と案内していたが、プロキシの 407・HTML の 403、Host の許可リストの 403 を取り違えていた。
 */
export function classifyUpstreamError(error: unknown): ReachFailure {
  if (error instanceof StreamableHTTPError) {
    const raw = /Error POSTing to endpoint: ([\s\S]*)$/.exec(error.message)?.[1]
    if (error.code === -1) {
      // Unexpected content type: text/html など。200 で HTML を返すのは途中のプロキシ（ログイン画面・ブロック画面）
      return { kind: 'not-synapstor', detail: error.message }
    }
    let body: unknown = raw
    try {
      body = raw === undefined ? undefined : JSON.parse(raw)
    } catch {
      // JSON でない本文（HTML）はそのまま判定に回す
    }
    return classifyHttpFailure(error.code ?? 0, null, body)
  }
  return classifyFetchError(error)
}

/** エージェントに見せる文（英語）。ツールの結果としてモデルに届き、利用者に伝える手がかりになる。 */
export function unavailableMessage(failure: ReachFailure, url: string): string {
  const where = `Synapstor server at ${url}`
  switch (failure.kind) {
    case 'refused':
      return `${where} is not running (${failure.detail}). Start it with \`synapstor serve\`, and check the port. If the URL uses "localhost", try 127.0.0.1 instead (localhost may resolve to ::1).`
    case 'unauthenticated':
      return `${where} rejected the connection token (${failure.detail}). Set SYNAPSTOR_TOKEN to a valid token (issue one with \`synapstor token\`, or run \`synapstor connect\` again).`
    case 'host-forbidden':
      return `${where} refused the host name in the URL (${failure.detail}). Use the address the server listens on (for example 127.0.0.1) or its public URL. Run \`synapstor doctor\` for details.`
    case 'forbidden':
      return `${where} refused the request (${failure.detail}${failure.message ? `: ${failure.message}` : ''}).${failure.hint ? ` ${failure.hint}` : ''}`
    case 'proxy-auth':
    case 'not-synapstor':
      return `Something other than Synapstor answered for ${url} (${failure.detail}), most likely an HTTP proxy. Add localhost,127.0.0.1,::1 to NO_PROXY for loopback servers, then restart the agent. Run \`synapstor doctor\` for details.`
    case 'tls':
      return `The TLS certificate of ${where} could not be verified (${failure.detail}). If you use a private CA or a TLS-inspecting proxy, pass its CA with NODE_EXTRA_CA_CERTS. Run \`synapstor doctor\` for details.`
    case 'dns':
      return `The host name of ${url} could not be resolved (${failure.detail}). Check the URL (SYNAPSTOR_URL).`
    default:
      return `${where} is not reachable (${failure.detail}). Check that \`synapstor serve\` is running, then run \`synapstor doctor\` for details.`
  }
}

/**
 * 「つながらない・切れた」系の失敗か。上流のツールが返したエラー（McpError）とは分ける。
 * 後者を接続エラー扱いにすると、入力の誤りを「serve を起動しろ」と誤って案内してしまうため。
 */
function isConnectionError(error: unknown): boolean {
  if (error instanceof UpstreamUnavailableError) return true
  if (error instanceof McpError) return error.code === ErrorCode.ConnectionClosed
  if (error instanceof StreamableHTTPError) return true
  if (error instanceof TypeError) return true // fetch failed（ECONNREFUSED など）は TypeError で来る
  const text = describe(error)
  return /ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed/i.test(text)
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause
    return cause instanceof Error ? `${error.message}: ${cause.message}` : error.message
  }
  return String(error)
}
