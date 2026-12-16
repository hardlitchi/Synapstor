import { normalizeDense } from './vectors.js'

/**
 * 埋め込み API（semantic）。OpenAI 互換の `POST /v1/embeddings`（{model, input: string[]} → data[].embedding）を話す。
 * Ollama・LM Studio・llama.cpp server・vLLM・OpenAI・各社の互換エンドポイントがこの形を受けるので、
 * 特定のベンダーの SDK に縛られない（decisions §11 のベンダー中立と同じ考え方）。
 *
 * 安全のための決まり（adr 0018、インフラ・セキュリティ担当の提案）:
 *   - URL は起動時の設定（env）だけから決め、REST・MCP・Web からは変えられない（SSRF の入口を作らない）
 *   - http はループバック・私設 IP・ドットの無いホスト名（compose のサービス名）だけ。公開のホストへは https で、
 *     しかも allowRemote（SYNAPSTOR_EMBED_ALLOW_REMOTE=on）の明示の同意があるときだけ本文を送る
 *   - リダイレクトは追わない。応答の大きさ・次元を確かめる。キーはエラー文・ログに出さない
 */

export interface EmbeddingProvider {
  /** 索引に記録するモデルの名前（違うモデルのベクトルは混ぜない）。 */
  readonly model: string
  /** 送り先のホスト名（画面に「本文を <ホスト> に送ります」と出すため）。 */
  readonly host: string
  /** 送り先がこのホスト・LAN・compose の中か。外なら送る範囲を公開済みのノードに絞る。 */
  readonly local: boolean
  /** 文書（ノード）と検索語でモデルが接頭辞を求めるとき（multilingual-e5 の passage: / query:）。 */
  embed(texts: readonly string[], purpose: 'document' | 'query'): Promise<Float32Array[]>
}

export interface OpenAICompatibleOptions {
  url: string
  model: string
  apiKey?: string | null
  allowRemote?: boolean
  documentPrefix?: string
  queryPrefix?: string
  timeoutMs?: number
  /** テスト用。既定は globalThis.fetch。 */
  fetch?: typeof fetch
}

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

export class EmbeddingConfigError extends Error {}

export class OpenAICompatibleProvider implements EmbeddingProvider {
  readonly model: string
  readonly host: string
  readonly local: boolean
  private readonly url: URL
  private readonly fetchImpl: typeof fetch

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.url = checkEmbeddingUrl(options.url, options.allowRemote === true)
    if (!/^[\w.:/@+-]{1,200}$/.test(options.model)) throw new EmbeddingConfigError('SYNAPSTOR_EMBED_MODEL が空か、使えない文字を含みます')
    this.model = options.model
    this.host = this.url.hostname
    this.local = isPrivateHost(this.url.hostname)
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  async embed(texts: readonly string[], purpose: 'document' | 'query'): Promise<Float32Array[]> {
    if (texts.length === 0) return []
    const prefix = (purpose === 'query' ? this.options.queryPrefix : this.options.documentPrefix) ?? ''
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`
    let lastError: Error | null = null
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(500 * 2 ** attempt + Math.floor(Math.random() * 250))
      let response: Response
      try {
        response = await this.fetchImpl(this.url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: this.model, input: texts.map((text) => prefix + text) }),
          redirect: 'error',
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
        })
      } catch (error) {
        lastError = new Error(`埋め込み API に届きません（${this.host}）: ${error instanceof Error ? error.name : 'error'}`)
        continue
      }
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`埋め込み API が ${response.status} を返しました（${this.host}）`)
        continue
      }
      if (!response.ok) throw new Error(`埋め込み API が ${response.status} を返しました（${this.host}）。モデル名とキーを確かめてください`)
      const length = Number(response.headers.get('content-length') ?? '0')
      if (length > MAX_RESPONSE_BYTES) {
        await response.body?.cancel()
        throw new Error('埋め込み API の応答が大きすぎます')
      }
      return parseEmbeddings(await readBounded(response), texts.length)
    }
    throw lastError ?? new Error('埋め込み API に届きません')
  }
}

/**
 * 応答を上限まで読む。content-length は書かないことも偽ることもできるので、届いた分を数えて
 * 上限を超えた時点で読むのをやめる（text() は全部をメモリに溜めてから返すため、上限の意味が無い）。
 */
async function readBounded(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel()
      throw new Error('埋め込み API の応答が大きすぎます')
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

function parseEmbeddings(text: string, expected: number): Float32Array[] {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error('埋め込み API の応答が JSON ではありません')
  }
  const data = (json as { data?: unknown }).data
  if (!Array.isArray(data) || data.length !== expected) throw new Error('埋め込み API の応答の件数が合いません')
  const ordered = [...data].sort((a, b) => Number((a as { index?: number }).index ?? 0) - Number((b as { index?: number }).index ?? 0))
  const vectors = ordered.map((item) => {
    const embedding = (item as { embedding?: unknown }).embedding
    if (!Array.isArray(embedding) || embedding.length === 0 || embedding.length > 8192 || !embedding.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new Error('埋め込み API の応答にベクトルがありません')
    }
    return normalizeDense(Float32Array.from(embedding as number[]))
  })
  const dims = vectors[0]!.length
  if (vectors.some((v) => v.length !== dims)) throw new Error('埋め込み API の応答の次元がそろっていません')
  return vectors
}

/**
 * 送り先の URL を確かめる。戻り値は解析済みの URL。
 * 「私設」はホスト名の字面で判定する（DNS は引かない）。公開の名前が私設 IP を指していても、
 * それは利用者が env に書いた送り先なので、同意を求める側（remote）に倒しておけば安全側になる。
 */
export function checkEmbeddingUrl(raw: string, allowRemote: boolean): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new EmbeddingConfigError('SYNAPSTOR_EMBED_URL が URL ではありません')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new EmbeddingConfigError('SYNAPSTOR_EMBED_URL は http か https にしてください')
  if (url.username || url.password) throw new EmbeddingConfigError('SYNAPSTOR_EMBED_URL にユーザー名・パスワードを書かないでください（キーは SYNAPSTOR_EMBED_API_KEY）')
  const local = isPrivateHost(url.hostname)
  if (url.protocol === 'http:' && !local) {
    throw new EmbeddingConfigError('公開のホストへは https で送ってください（http はこのホスト・LAN・compose の中だけ）')
  }
  if (!local && !allowRemote) {
    throw new EmbeddingConfigError(
      `ナレッジの本文を外部（${url.hostname}）に送る設定です。送ってよいなら SYNAPSTOR_EMBED_ALLOW_REMOTE=on を足してください`,
    )
  }
  return url
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  // compose のサービス名（ollama）や、LAN の名前（nas.local / home.lan / x.internal）
  if (!host.includes('.') && !host.includes(':')) return true
  if (/\.(local|lan|internal|home\.arpa)$/.test(host)) return true
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  if (host.includes(':')) return host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)
  return false
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.())
}
