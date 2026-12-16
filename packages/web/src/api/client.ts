import type { ApiErrorResponse, ErrorCode, SynapstorErrorShape } from '@synapstor/shared'

/**
 * =============================================================================
 * fetch の共通化
 * =============================================================================
 * 認証は Cookie と Bearer のどちらでも動くようにしている（decisions §14）。
 * Web は serve が発行する HttpOnly Cookie で入るのが既定だが、別オリジンから
 * 開発するときやスマホ用の読み取り専用ビューではトークンを渡すこともあるため。
 * 画面のコードはどちらで認証しているかを知らなくてよい。
 */

export interface ApiConfig {
  /** API の置き場所。空なら同一オリジン（serve が Web も配る本番の形）。 */
  baseUrl: string
  /** Bearer トークン。null なら Cookie だけで入る。 */
  token: string | null
}

const config: ApiConfig = {
  baseUrl: (import.meta.env.VITE_SYNAPSTOR_API_BASE ?? '').replace(/\/$/, ''),
  token: null,
}

/**
 * 401（UNAUTHENTICATED）を受けたときに呼ぶ。Cookie の期限切れやログアウトは画面のどこで
 * 気づいても同じ「ログインの案内」に移りたいので、各画面のエラー表示ではなくここで拾う。
 */
let unauthenticatedHandler: (() => void) | null = null

export function onUnauthenticated(handler: (() => void) | null): void {
  unauthenticatedHandler = handler
}

export function configureApi(next: Partial<ApiConfig>): void {
  if (next.baseUrl !== undefined) config.baseUrl = next.baseUrl.replace(/\/$/, '')
  if (next.token !== undefined) config.token = next.token
}

export function apiUrl(path: string): string {
  return `${config.baseUrl}${path}`
}

/**
 * API が返したエラー。サーバーの SynapstorErrorShape をそのまま持つ。
 * 画面は code で分岐し（REVISION_CONFLICT なら衝突の画面など）、message と hint をそのまま出す。
 */
export class ApiError extends Error {
  readonly status: number
  readonly shape: SynapstorErrorShape

  constructor(status: number, shape: SynapstorErrorShape) {
    super(shape.message)
    this.name = 'ApiError'
    this.status = status
    this.shape = shape
  }

  get code(): ErrorCode {
    return this.shape.code
  }
}

export function isApiError(value: unknown, code?: ErrorCode): value is ApiError {
  return value instanceof ApiError && (code === undefined || value.code === code)
}

/** クエリ文字列を作る。配列は `a,b` に（ListNodesQuery の csv と対）、undefined は落とす。 */
export function toQuery(params: Record<string, string | number | boolean | string[] | undefined | null>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value)) {
      if (value.length > 0) search.set(key, value.join(','))
    } else {
      search.set(key, String(value))
    }
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

export async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown, options: { quiet401?: boolean } = {}): Promise<T> {
  return send<T>(method, path, body === undefined ? undefined : { data: JSON.stringify(body), contentType: 'application/json' }, options)
}

/**
 * 生のバイト列を送る（POST /api/files）。JSON に包まないのは、base64 にすると 3 割太り、
 * 50 MB の動画でメモリと時間を無駄にするため。Content-Type は octet-stream に固定する:
 * 種類はサーバーが中身から決めるので（decisions §22）、ブラウザの申告（拡張子からの推測）を渡さない。
 * fetch の POST には Origin が付くので、Cookie の書き込みの検査（serve 側）も JSON と同じに通る。
 */
export async function upload<T>(path: string, blob: Blob): Promise<T> {
  return send<T>('POST', path, { data: blob, contentType: 'application/octet-stream' })
}

/**
 * multipart/form-data で送る（POST /api/import）。Content-Type はブラウザに任せる:
 * 境界（boundary）の文字列はブラウザが FormData から決めるので、こちらで付けると壊れる。
 */
export async function postForm<T>(path: string, form: FormData): Promise<T> {
  return send<T>('POST', path, { data: form })
}

/**
 * JSON を送り、返りのバイト列をそのまま受け取る（POST /api/export の本体）。
 * 名前は Content-Disposition の filename*（RFC 5987、UTF-8）から読む。日本語の名前を
 * そのまま保存させたいので、filename=（ASCII だけ）より先に見る。
 */
export async function downloadPost(path: string, body: unknown, fallbackName: string): Promise<{ blob: Blob; filename: string }> {
  const response = await open('POST', path, { data: JSON.stringify(body), contentType: 'application/json' }, {})
  const blob = await response.blob()
  return { blob, filename: filenameFromDisposition(response.headers.get('Content-Disposition')) ?? fallbackName }
}

export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header)
  if (star?.[2]) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, ''))
    } catch {
      // 壊れた %xx。下の filename= に落とす
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header)
  return plain?.[1]?.trim() || null
}

type SendBody = { data: string | Blob; contentType: string } | { data: FormData; contentType?: undefined }

async function send<T>(
  method: 'GET' | 'POST',
  path: string,
  body: SendBody | undefined,
  options: { quiet401?: boolean } = {},
): Promise<T> {
  const response = await open(method, path, body, options)
  const text = await response.text()
  try {
    return (text ? JSON.parse(text) : null) as T
  } catch {
    return null as T
  }
}

/**
 * fetch して、失敗（通信・HTTP の 4xx/5xx）を ApiError に揃える。成功なら Response を返し、読みかたは呼び手が決める
 * （JSON か、書き出しのバイト列か）。
 */
async function open(
  method: 'GET' | 'POST',
  path: string,
  body: SendBody | undefined,
  options: { quiet401?: boolean },
): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (body?.contentType !== undefined) headers['Content-Type'] = body.contentType
  if (config.token) headers.Authorization = `Bearer ${config.token}`

  let response: Response
  try {
    response = await fetch(apiUrl(path), {
      method,
      headers,
      body: body?.data,
      // Cookie は同一オリジンで送る。別オリジンの開発時は Bearer を使う前提
      credentials: 'same-origin',
    })
  } catch {
    throw new ApiError(0, {
      code: 'INTERNAL',
      severity: 'error',
      message: 'サーバーにつながりません',
      hint: '`synapstor serve` が動いているか確かめてください',
    })
  }

  if (response.ok) return response

  const text = await response.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    // 途中のプロキシや、build していない serve の HTML が返ったとき。JSON の例外のまま投げると
    // 画面に「Unexpected token <」が出て何をすればよいか分からないので、形を揃える
    data = null
  }
  const shape = (data as Partial<ApiErrorResponse> | null)?.error
  const error = new ApiError(
    response.status,
    shape ?? {
      code: response.status === 401 ? 'UNAUTHENTICATED' : 'INTERNAL',
      severity: 'error',
      message: `HTTP ${response.status}`,
      hint: 'サーバーのログを確かめてください',
    },
  )
  if (error.code === 'UNAUTHENTICATED' && !options.quiet401) unauthenticatedHandler?.()
  throw error
}
