import { closeSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Hono } from 'hono'

import { BundleExporter, BundleImporter, createUlidGenerator, type FileStore, type ImportInputFile, type SynapstorCore } from '@synapstor/core'
import { ExportRequest, ImportFields, LIMITS, SynapstorError, type ExportPreview, type ImportPlan } from '@synapstor/shared'

import type { AuthContext } from './auth.js'
import { invalidRequest, issuesOf } from './errors.js'
import { requireHumanCookie, type WebOnlyRefusal } from './routes/common.js'

/**
 * =============================================================================
 * 共有の入口（decisions §26 / docs/design/sharing.md §5・§7）
 * =============================================================================
 * - POST /api/export   本文 JSON（ExportRequest）。preview なら一覧、そうでなければ .md / .synapstor.zip を返す
 * - POST /api/import   multipart/form-data（file を 1 つ以上と、dry_run・prefix・conflict・status・expect）
 *
 * どちらも人の Cookie だけ（Bearer のエージェントは 403）。共有は人が確かめて行うもので、取り込みは
 * プロンプトインジェクションに乗ったエージェントが他人の内容を大量に入れる経路になるため。
 * Cookie の書き込みに Origin を求めるのは /api 全体のミドルウェア（app.ts）が済ませている。
 *
 * 取り込みの本文は /api の 4MB の上限の外で受ける（app.ts で /api/import を外している）。ここで流しながら
 * tmp のファイルに書き、200MB で切る。全量をメモリに載せない（compose は 512MB に絞っている）。
 */

export interface MountSharingOptions {
  core: SynapstorCore
  /** 添付の置き場。null なら書き出しにも取り込みにも添付は入らない（警告になる）。 */
  files: FileStore | null
  /** 受けたファイルを置く場所。添付と同じボリューム（/tmp は tmpfs で小さいことがある）。 */
  tmpDir?: string
}

/** multipart の 1 つのフィールドの上限と数。file 以外は短い文字列だけなので小さく切る。 */
const FIELD_MAX_BYTES = 4096
const FIELDS_MAX = 32
const PART_HEADERS_MAX_BYTES = 16 * 1024
const FILES_MAX = LIMITS.exportNodesMax

export function mountSharing(app: Hono<any>, options: MountSharingOptions): void {
  const { core, files } = options
  const tmpRoot = options.tmpDir ?? (files ? join(files.dir, '.tmp') : join(tmpdir(), 'synapstor-import'))
  const newId = createUlidGenerator(core.clock)
  const exporter = new BundleExporter({ repos: core.repos, analyzer: core.analyzer, clock: core.clock, files })
  const importer = new BundleImporter({ core, files })
  // 同時に 1 本だけ。大きなバンドルの展開と添付の保存が重なって、serve 全体が詰まらないように
  let importing = false

  app.post('/api/export', async (c) => {
    requireHumanCookie(c.get('auth') as AuthContext, SHARING_REFUSAL)
    const body = await c.req.json().catch(() => {
      throw invalidRequest('本文が JSON ではありません', [{ path: '(root)', message: 'JSON expected' }])
    })
    const parsed = ExportRequest.safeParse(body)
    if (!parsed.success) throw invalidRequest('書き出しの指定が不正です', issuesOf(parsed.error))
    const selection = exporter.select(parsed.data)
    if (parsed.data.preview) return c.json<ExportPreview>(exporter.summarize(selection))
    if (parsed.data.format === 'md') {
      const { filename, text } = exporter.markdown(selection)
      return c.body(text, 200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': attachment(filename) })
    }
    const { filename, stream } = exporter.bundle(selection)
    return new Response(Readable.toWeb(Readable.from(stream)) as ReadableStream, {
      status: 200,
      headers: { 'content-type': 'application/zip', 'content-disposition': attachment(filename), 'cache-control': 'no-store' },
    })
  })

  app.post('/api/import', async (c) => {
    const auth = requireHumanCookie(c.get('auth') as AuthContext, SHARING_REFUSAL)
    if (importing) {
      throw new SynapstorError('RATE_LIMITED', 'ほかの取り込みが終わるまで待ってください', 'Another import is running. Retry in a few seconds.', { retry_after_s: 5 })
    }
    const boundary = boundaryOf(c.req.header('content-type'))
    if (!boundary) throw invalidRequest('multipart/form-data で送ってください', [{ path: '(root)', message: 'multipart/form-data with a boundary expected' }])
    const length = Number(c.req.header('content-length'))
    if (Number.isFinite(length) && length > LIMITS.importUploadMaxBytes) throw uploadTooLarge()
    const body = c.req.raw.body
    if (!body) throw invalidRequest('ファイルがありません', [{ path: 'file', message: 'at least one file is required' }])

    importing = true
    const dir = join(tmpRoot, `import-${newId()}`)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const form = await receiveMultipart(body as unknown as AsyncIterable<Uint8Array>, boundary, dir)
      const fields = ImportFields.safeParse(form.fields)
      if (!fields.success) throw invalidRequest('取り込みの指定が不正です', issuesOf(fields.error))
      const dryRun = fields.data.dry_run === '1' || fields.data.dry_run === 'true' || c.req.query('dry_run') === '1'
      // Web では計画を見てからでないと入れさせない（確かめていないものが入る経路を残さない）。CLI は端末の人が
      // 自分のファイルを入れるもので、--dry-run は任意（core は expect を求めない）
      if (!dryRun && !fields.data.expect) {
        throw new SynapstorError(
          'VALIDATION_FAILED',
          '取り込む前に計画（dry_run）を確かめてください',
          'Send the same files with dry_run=1 first, review the plan, then import with expect=<plan.sha256>.',
          { issues: [{ path: 'expect', message: 'required unless dry_run is set' }] },
        )
      }
      const inputs: ImportInputFile[] = form.files.map((file) => ({ name: file.name, path: file.path }))
      const plan = await importer.run(auth.principal, inputs, {
        ...(fields.data.prefix !== undefined ? { prefix: fields.data.prefix } : {}),
        ...(fields.data.conflict ? { conflict: fields.data.conflict } : {}),
        ...(fields.data.status ? { status: fields.data.status } : {}),
        ...(fields.data.expect ? { expect: fields.data.expect } : {}),
        dryRun,
        source: 'web',
        // serve はほかの API と MCP も受けている。2000 件の解析・書き込みの間もイベントループを返す
        yieldToEventLoop: true,
      })
      return c.json<ImportPlan>(plan)
    } finally {
      importing = false
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

/** 共有は人の Cookie だけ。エージェントにも同じ文言で断る（共有は人が確かめて行うもの。ファイル先頭の説明）。 */
const SHARING_REFUSAL: WebOnlyRefusal = {
  message: '共有（書き出し・取り込み）は Web 画面からだけできます',
  hint: 'Sharing is done by a human in the Synapstor web UI (or with `synapstor export` / `synapstor import` on the host).',
  forAgentsToo: true,
}

function uploadTooLarge(): SynapstorError {
  return new SynapstorError(
    'PAYLOAD_TOO_LARGE',
    `アップロードが大きすぎます（上限 ${Math.floor(LIMITS.importUploadMaxBytes / 1024 / 1024)}MB）`,
    'Split the files into several imports, or use `synapstor import <file>` on the host.',
  )
}

/** RFC 6266 の attachment。名前は ASCII の代替と UTF-8 の filename*。 */
function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

export function boundaryOf(contentType: string | undefined): string | null {
  if (!contentType || !/^multipart\/form-data\s*;/i.test(contentType)) return null
  const match = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType)
  return match ? (match[1] ?? match[2] ?? null) : null
}

// --- multipart をストリームで受ける -------------------------------------------------------

export interface ReceivedForm {
  fields: Record<string, string>
  files: Array<{ name: string; path: string; size: number }>
}

/**
 * multipart/form-data を流しながら読み、`file` のパートは dir の下のファイルに書く。
 * 全体で LIMITS.importUploadMaxBytes を超えたらその場で切る（最後まで受けてから断ると、ディスクを無駄に使うため）。
 * 保存先の名前は連番だけで、送られた名前は表示用に持つだけ（パスに使わない）。
 */
export async function receiveMultipart(body: AsyncIterable<Uint8Array>, boundary: string, dir: string, maxBytes = LIMITS.importUploadMaxBytes): Promise<ReceivedForm> {
  const form: ReceivedForm = { fields: {}, files: [] }
  const opening = Buffer.from(`--${boundary}`)
  const delimiter = Buffer.from(`\r\n--${boundary}`)
  let state: 'preamble' | 'headers' | 'body' | 'done' = 'preamble'
  let pending = Buffer.alloc(0)
  let total = 0
  let part: { kind: 'file'; fd: number; name: string; path: string; size: number } | { kind: 'field'; name: string; chunks: Buffer[]; size: number } | { kind: 'skip' } | null = null
  let fieldCount = 0

  const write = (data: Buffer) => {
    if (!part || data.length === 0) return
    if (part.kind === 'file') {
      writeSync(part.fd, data)
      part.size += data.length
    } else if (part.kind === 'field') {
      part.size += data.length
      if (part.size > FIELD_MAX_BYTES) throw invalidRequest(`フィールド ${part.name} が長すぎます`, [{ path: part.name, message: 'too long' }])
      part.chunks.push(data)
    }
  }
  const finish = () => {
    if (!part) return
    if (part.kind === 'file') {
      closeSync(part.fd)
      form.files.push({ name: part.name, path: part.path, size: part.size })
    } else if (part.kind === 'field') {
      form.fields[part.name] = Buffer.concat(part.chunks).toString('utf8')
    }
    part = null
  }
  const begin = (headerText: string) => {
    const disposition = /^content-disposition:\s*form-data(.*)$/im.exec(headerText)?.[1] ?? ''
    const name = paramOf(disposition, 'name')
    const filename = paramOf(disposition, 'filename*') ?? paramOf(disposition, 'filename')
    if (filename !== null) {
      if (name !== 'file') return void (part = { kind: 'skip' })
      if (form.files.length >= FILES_MAX) throw invalidRequest('ファイルが多すぎます', [{ path: 'file', message: `at most ${FILES_MAX} files` }])
      const path = join(dir, `${String(form.files.length).padStart(4, '0')}.part`)
      part = { kind: 'file', fd: openSync(path, 'wx', 0o600), name: cleanUploadName(filename), path, size: 0 }
      return
    }
    if (name === null || ++fieldCount > FIELDS_MAX) return void (part = { kind: 'skip' })
    part = { kind: 'field', name, chunks: [], size: 0 }
  }

  try {
    for await (const chunk of body) {
      total += chunk.length
      if (total > maxBytes) throw uploadTooLarge()
      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk])
      for (;;) {
        if (state === 'preamble') {
          const at = pending.indexOf(opening)
          if (at === -1) {
            pending = pending.subarray(Math.max(0, pending.length - opening.length))
            break
          }
          pending = pending.subarray(at + opening.length)
          state = 'headers'
          continue
        }
        if (state === 'headers') {
          // 区切りの直後: `--` なら終わり、`\r\n` なら次のパートのヘッダ
          if (pending.length < 2) break
          if (pending[0] === 0x2d && pending[1] === 0x2d) {
            state = 'done'
            break
          }
          const end = pending.indexOf('\r\n\r\n')
          if (end === -1) {
            if (pending.length > PART_HEADERS_MAX_BYTES) throw invalidRequest('multipart のヘッダが長すぎます', [{ path: '(root)', message: 'part headers too long' }])
            break
          }
          const headerText = pending.subarray(pending[0] === 0x0d && pending[1] === 0x0a ? 2 : 0, end).toString('utf8')
          pending = pending.subarray(end + 4)
          begin(headerText)
          state = 'body'
          continue
        }
        if (state === 'body') {
          const at = pending.indexOf(delimiter)
          if (at === -1) {
            // 区切りの途中かもしれない末尾だけを残して書く
            const keep = Math.min(pending.length, delimiter.length - 1)
            write(pending.subarray(0, pending.length - keep))
            pending = pending.subarray(pending.length - keep)
            break
          }
          write(pending.subarray(0, at))
          finish()
          pending = pending.subarray(at + delimiter.length)
          state = 'headers'
          continue
        }
        break
      }
      if (state === 'done') break
    }
  } catch (error) {
    if (part && (part as { kind: string }).kind === 'file') closeSync((part as { fd: number }).fd)
    throw error
  }
  if (state !== 'done') {
    if (part && (part as { kind: string }).kind === 'file') closeSync((part as { fd: number }).fd)
    throw invalidRequest('multipart の終わりがありません', [{ path: '(root)', message: 'truncated multipart body' }])
  }
  return form
}

/** `name="x"`、`filename="a.md"`、`filename*=UTF-8''a%20b.md`。 */
function paramOf(disposition: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const quoted = new RegExp(`;\\s*${escaped}="((?:[^"\\\\]|\\\\.)*)"`, 'i').exec(disposition)
  if (quoted) return quoted[1]!.replace(/\\(.)/g, '$1')
  const bare = new RegExp(`;\\s*${escaped}=([^;\\s]+)`, 'i').exec(disposition)
  if (!bare) return null
  if (key.endsWith('*')) {
    const ext = /^utf-8''(.*)$/i.exec(bare[1]!)
    try {
      return ext ? decodeURIComponent(ext[1]!) : null
    } catch {
      return null
    }
  }
  return bare[1]!
}

/** 表示用の名前。区切りより後ろだけ、制御文字なし、長さを切る。拡張子（.md / .zip）で種類を決めるので末尾は残す。 */
function cleanUploadName(raw: string): string {
  const base = raw.replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim()
  return (cleaned || 'upload').slice(-200)
}
