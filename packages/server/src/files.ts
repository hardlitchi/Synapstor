import { Readable } from 'node:stream'
import type { Context, Hono } from 'hono'

import type { FileStore, SynapstorCore } from '@synapstor/core'
import {
  LIMITS,
  SynapstorError,
  isUlid,
  type FileRecord,
  type ListFilesResponse,
  type ListUnusedFilesResponse,
  type Principal,
  type PurgeFileResponse,
} from '@synapstor/shared'

import type { AuthContext } from './auth.js'
import { invalidRequest } from './errors.js'
import { requireHumanCookie } from './routes/common.js'

/**
 * =============================================================================
 * 添付ファイルの入口（decisions §22）
 * =============================================================================
 * - POST /api/files?name=<名前>      本文は生のバイト列（multipart にしない。全量をメモリに載せないため）
 * - GET  /api/files?ids=<id,...>     本文に出てくる添付のメタデータをまとめて引く
 * - GET  /api/files/:id              1 つのメタデータ
 * - POST /api/files/:id/archive      保管（一覧から外す）
 * - GET  /api/files/unused           どのノードの head からも指されていない添付（完全に消す候補、§38）
 * - POST /api/files/:id/purge        完全に消す（人の Cookie とチームのオーナーだけ、§38）
 * - GET  /api/nodes/:id/files        そのノードの head の本文が指す添付
 * - GET/HEAD /files/:id/:name?       中身。本文に書く URL（/api を焼き込まない）
 *
 * 中身は同じ origin から配るので、ヘッダで「文書として動かない」ようにしてから返す。
 * 全体のミドルウェア（app.ts）は、ここで付けた CSP などを上書きしない。
 */

export interface MountFilesOptions {
  store: FileStore
  core: SynapstorCore
  /** /api と同じ認証（Bearer か Cookie。enroll のセッションは通さない）。失敗は投げる。 */
  authenticate(c: Context): AuthContext
  /** 完全に消したことを認証の記録にも残す（オーナーのセッションが盗まれたときに追えるように）。 */
  recordAudit?: (c: Context, event: { kind: string; outcome: 'ok'; actor: string; detail: string }) => void
}

/** 表示する種類（PDF 以外）の CSP。sandbox で、万一 HTML として解釈されてもスクリプトも同じ origin の権限も持たない。 */
const MEDIA_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'"
/**
 * PDF の CSP。sandbox を付けると Chrome の PDF ビューアが描かないので外し、画面の全画面表示（iframe）のために
 * frame-ancestors だけ 'self' にする。PDF の中の JavaScript はブラウザの PDF ビューアの中で動き、この origin の
 * 文書としては動かない（同じ origin の DOM や Cookie には触れない）。
 */
const PDF_CSP = "default-src 'none'; object-src 'self'; frame-ancestors 'self'"

export function mountFileApi(app: Hono<any>, options: MountFilesOptions): void {
  const { store, core } = options
  const principalOf = (c: Context): Principal => (c.get('auth') as AuthContext).principal

  app.post('/api/files', async (c) => {
    const principal = principalOf(c)
    const name = c.req.query('name') ?? ''
    if (name.trim() === '') throw invalidRequest('ファイル名がありません', [{ path: 'name', message: 'query parameter name is required' }])
    const body = c.req.raw.body
    if (!body) throw new SynapstorError('VALIDATION_FAILED', 'ファイルが空です', 'Send the file contents as the request body.')
    const length = Number(c.req.header('content-length'))
    const result = await store.save(principal, name, body as unknown as AsyncIterable<Uint8Array>, Number.isFinite(length) && length > 0 ? length : undefined)
    return c.json(result, 201)
  })

  app.get('/api/files', (c) => {
    const ids = (c.req.query('ids') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '')
    if (ids.length > LIMITS.lookupMax) throw invalidRequest('id が多すぎます', [{ path: 'ids', message: `at most ${LIMITS.lookupMax}` }])
    if (ids.some((id) => !isUlid(id))) throw invalidRequest('id は ULID で指定してください', [{ path: 'ids', message: 'ULID expected' }])
    return c.json<ListFilesResponse>({ items: core.repos.files.findByIds(ids).filter(visible) })
  })

  // :id より先に置く（後だと unused が id として弾かれる）
  app.get('/api/files/unused', (c) => c.json<ListUnusedFilesResponse>({ items: store.listUnused() }))

  app.get('/api/files/:id', (c) => {
    const id = c.req.param('id')
    const file = isUlid(id) ? core.repos.files.findById(id) : null
    if (!file || !visible(file)) throw notFound(id)
    return c.json({ file })
  })

  app.post('/api/files/:id/archive', (c) => c.json({ file: store.archive(principalOf(c), c.req.param('id')) }))

  // 完全に消す（decisions §38）。戻せない操作なので、ノードの「完全に消す」（§35）と同じく人の Cookie とオーナーだけ。
  // 人のトークンが漏れても消せないようにする。dry_run で断る理由と影響を見せてから消す
  app.post('/api/files/:id/purge', async (c) => {
    const auth = requireHumanCookie(c.get('auth') as AuthContext)
    const id = c.req.param('id')
    const text = await c.req.text()
    let body: unknown = {}
    try {
      body = text.trim() === '' ? {} : JSON.parse(text)
    } catch {
      throw invalidRequest('JSON として読めません', [{ path: '(root)', message: 'invalid JSON' }])
    }
    const result = store.purgeByOwner(auth.principal, core.isOwner(auth.principal), id, body)
    if (!result.dry_run) {
      options.recordAudit?.(c, { kind: 'file.purge', outcome: 'ok', actor: auth.principal.actor, detail: `${result.plan.file.name} (${id})` })
    }
    return c.json<PurgeFileResponse>(result)
  })

  app.get('/api/nodes/:id/files', (c) => {
    const id = c.req.param('id')
    if (!isUlid(id)) throw notFound(id)
    return c.json<ListFilesResponse>({ items: core.repos.files.listForNode(id).filter(visible) })
  })
}

/** 中身の配信。/api の外なので、認証はここで掛ける（Web の画面と同じく外への関所は routes/exposure.ts の全体のミドルウェアが掛ける）。 */
export function mountFileContent(app: Hono<any>, options: MountFilesOptions): void {
  const { store } = options
  const serve = (c: Context) => {
    options.authenticate(c)
    const id = c.req.param('id') ?? ''
    const found = store.find(id)
    if (!found) throw notFound(id)
    const { file, path } = found
    const etag = `"${file.sha256}"`

    const headers: Record<string, string> = {
      'content-type': file.mime,
      'x-content-type-options': 'nosniff',
      'content-security-policy': file.kind === 'pdf' ? PDF_CSP : MEDIA_CSP,
      'x-frame-options': file.kind === 'pdf' ? 'SAMEORIGIN' : 'DENY',
      // 他のサイトの <img> や <video> から読ませない（Cookie が SameSite=Strict でも、念のため読み出しの側でも塞ぐ）
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'content-disposition': contentDisposition(file, c.req.query('download') === '1'),
      // 端末に長く残さない（保管・purge の後も見え続けないように）。中身は不変なので ETag の 304 で十分軽い
      'cache-control': 'private, no-cache',
      etag,
      'accept-ranges': 'bytes',
    }

    if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers)

    // If-Range が別の版を指していれば全量を返す（中身は不変なので、違うのは別のファイルを指すときだけ）
    const ifRange = c.req.header('if-range')
    const rangeHeader = ifRange === undefined || ifRange === etag ? c.req.header('range') : undefined
    const range = rangeHeader ? parseRange(rangeHeader, file.size) : null
    if (range === 'unsatisfiable') {
      return c.body(null, 416, { ...headers, 'content-range': `bytes */${file.size}` })
    }
    const isHead = c.req.method === 'HEAD'
    if (range) {
      const length = range.end - range.start + 1
      const partial = { ...headers, 'content-range': `bytes ${range.start}-${range.end}/${file.size}`, 'content-length': String(length) }
      if (isHead) return c.body(null, 206, partial)
      return new Response(Readable.toWeb(store.stream(path, range)) as ReadableStream, { status: 206, headers: partial })
    }
    const full = { ...headers, 'content-length': String(file.size) }
    if (isHead) return c.body(null, 200, full)
    return new Response(Readable.toWeb(store.stream(path)) as ReadableStream, { status: 200, headers: full })
  }
  app.on(['GET', 'HEAD'], '/files/:id', serve)
  app.on(['GET', 'HEAD'], '/files/:id/:name', serve)
}

/** purged は見せない（行は残るが、中身もメタデータも無いものとして扱う）。 */
function visible(file: FileRecord): boolean {
  return file.status !== 'purged'
}

/**
 * `bytes=a-b` / `bytes=a-` / `bytes=-n` の 1 つだけを受ける。複数の範囲は全量を返す（null）。
 * 形が崩れているものも全量（RFC 9110 は不正な Range を無視してよいとしている）。範囲外だけが 416。
 */
export function parseRange(header: string, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, a, b] = match
  if (a === '' && b === '') return null
  let start: number
  let end: number
  if (a === '') {
    const suffix = Number(b)
    if (suffix === 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(a)
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1)
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return 'unsatisfiable'
  return { start, end }
}

/**
 * RFC 6266 の Content-Disposition。download（画面で開かない種類）は必ず attachment。
 * 名前は ASCII の代替（`"` `\` と制御文字を落とす）と、UTF-8 の filename* の両方を付ける。
 */
export function contentDisposition(file: Pick<FileRecord, 'kind' | 'name'>, forceDownload: boolean): string {
  const type = forceDownload || file.kind === 'download' ? 'attachment' : 'inline'
  const name = file.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 200) || 'file'
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

function notFound(id: string): SynapstorError {
  return new SynapstorError('NOT_FOUND', `ファイル「${id}」が見つかりません`, 'Check the file id (the part after /files/ in the URL).', { did_you_mean: [] })
}
