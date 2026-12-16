import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ManualClock, openSynapstorCore } from '@synapstor/core'
import {
  LIMITS,
  type ApiErrorResponse,
  type FileRecord,
  type ListFilesResponse,
  type ListUnusedFilesResponse,
  type PurgeFileResponse,
  type UploadFileResponse,
} from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'

import { createApp, type AppConfig } from './app.js'
import { issueApiToken } from './auth.js'
import { contentDisposition, parseRange } from './files.js'

const BASE = 'http://127.0.0.1:7777'
const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
function png(width: number, height: number, text = ''): Uint8Array {
  const chunk = (type: string, data: number[]) => [...u32be(data.length), ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0]
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', [...u32be(width), ...u32be(height), 8, 6, 0, 0, 0]),
    ...(text ? chunk('tEXt', [...text].map((c) => c.charCodeAt(0))) : []),
    ...chunk('IDAT', [1, 2, 3]),
    ...chunk('IEND', []),
  ])
}

function setup(files: Partial<NonNullable<AppConfig['files']>> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-files-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const synapstor = createApp({
    core,
    config: {
      humanName: 'synaps',
      webDistDir: null,
      files: { dir, maxBytes: 1024 * 1024, quotaBytes: 10 * 1024 * 1024, minFreeBytes: 1, allowDownloads: true, ...files },
    },
  })
  cleanups.push(() => synapstor.close())
  const agent = issueApiToken(core, { actor: 'agent:gemini-cli', label: 'gemini' }).token
  const other = issueApiToken(core, { actor: 'agent:codex', label: 'codex' }).token
  const human = issueApiToken(core, { actor: 'human:synaps' }).token
  const request = (path: string, init: { method?: string; token?: string; body?: string | Uint8Array; headers?: Record<string, string> } = {}) =>
    synapstor.app.request(`${BASE}${path}`, {
      method: init.method ?? 'GET',
      headers: { ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...init.headers },
      body: init.body as never,
    })
  const upload = async (name: string, data: Uint8Array | string, token = agent) => {
    const res = await request(`/api/files?name=${encodeURIComponent(name)}`, { method: 'POST', token, body: typeof data === 'string' ? data : data, headers: { 'content-type': 'application/octet-stream' } })
    return { res, json: (await res.json()) as UploadFileResponse & ApiErrorResponse }
  }
  return { core, dir, synapstor, agent, other, human, request, upload }
}

describe('POST /api/files', () => {
  it('画像を受け、種類は中身から決め、位置情報などの塊を落としてから保存する', async () => {
    const { upload, dir } = setup()
    const { res, json } = await upload('写真.jpg', png(640, 480, 'GPS=35.6,139.7'))
    expect(res.status).toBe(201)
    // 名前が .jpg でも中身は PNG
    expect(json.file).toMatchObject({ mime: 'image/png', kind: 'image', name: '写真.jpg', width: 640, height: 480, created_by: 'agent:gemini-cli' })
    expect(json.url).toBe(`/files/${json.file.id}/${encodeURIComponent('写真.jpg')}`)
    expect(json.markdown).toBe(`![写真.jpg](${json.url})`)
    const stored = join(dir, json.file.sha256.slice(0, 2), json.file.sha256)
    expect(existsSync(stored)).toBe(true)
    // tmp は残らない
    expect(readdirSync(join(dir, '.tmp'))).toEqual([])
  })

  it('HTML はダウンロード専用で受け、リンクの記法を返す。設定で断れる', async () => {
    const a = setup()
    const { json } = await a.upload('proto.html', '<!doctype html><script>alert(1)</script>')
    expect(json.file).toMatchObject({ kind: 'download', mime: 'application/octet-stream' })
    expect(json.markdown.startsWith('[proto.html](')).toBe(true)

    const b = setup({ allowDownloads: false })
    const refused = await b.upload('proto.html', '<!doctype html>')
    expect(refused.res.status).toBe(415)
    expect(refused.json.error.code).toBe('UNSUPPORTED_FILE_TYPE')
  })

  it('実行形式・HEIC・巨大な寸法の画像は 415、上限を超えたら 413、合計の上限で 507', async () => {
    const { upload } = setup({ maxBytes: 1000, quotaBytes: 1200 })
    expect((await upload('a.exe', 'MZ\u0090\u0000')).res.status).toBe(415)
    expect((await upload('big.png', png(LIMITS.imageMaxSide + 1, 10))).res.status).toBe(415)
    const tooBig = await upload('big.bin', 'x'.repeat(1001))
    expect(tooBig.res.status).toBe(413)
    expect(tooBig.json.error.code).toBe('FILE_TOO_LARGE')
    expect((await upload('a.txt', 'a'.repeat(900))).res.status).toBe(201)
    // 同じ中身は 1 回分しか数えない
    expect((await upload('b.txt', 'a'.repeat(900))).res.status).toBe(201)
    const full = await upload('c.txt', 'b'.repeat(900))
    expect(full.res.status).toBe(507)
    expect(full.json.error.code).toBe('STORAGE_FULL')
  })

  it('4MB の本文の上限は添付には掛からない（上限は添付の設定で決まる）', async () => {
    const { upload } = setup({ maxBytes: 6 * 1024 * 1024 })
    const { res } = await upload('big.bin', new Uint8Array(5 * 1024 * 1024).fill(65))
    expect(res.status).toBe(201)
  })

  it('認証が無ければ 401、名前が無ければ 400', async () => {
    const { request, agent } = setup()
    expect((await request('/api/files?name=a.txt', { method: 'POST', body: 'abc' })).status).toBe(401)
    expect((await request('/api/files', { method: 'POST', token: agent, body: 'abc' })).status).toBe(400)
  })
})

describe('GET /files/:id', () => {
  it('Cookie で読むときも、Web セッションの最長の寿命が効く', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-files-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new ManualClock()
    const core = openSynapstorCore(':memory:', { rateLimit: false, clock })
    const synapstor = createApp({
      core,
      config: {
        humanName: 'synaps',
        webDistDir: null,
        sessionMaxAgeMs: 7 * DAY,
        files: { dir, maxBytes: 1024 * 1024, quotaBytes: 10 * 1024 * 1024, minFreeBytes: 1, allowDownloads: true },
      },
    })
    cleanups.push(() => synapstor.close())
    const agent = issueApiToken(core, { actor: 'agent:gemini-cli' }).token
    const up = await synapstor.app.request(`${BASE}/api/files?name=a.png`, {
      method: 'POST',
      headers: { authorization: `Bearer ${agent}`, 'content-type': 'application/octet-stream' },
      body: png(1, 1) as never,
    })
    const { file } = (await up.json()) as UploadFileResponse
    const login = await synapstor.app.request(synapstor.issueLoginUrl(BASE).url)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!
    const read = () => synapstor.app.request(`${BASE}/files/${file.id}/a.png`, { headers: { cookie } })
    clock.advance(6 * DAY)
    expect((await read()).status).toBe(200)
    clock.advance(DAY)
    expect((await read()).status).toBe(401)
  })

  it('判定した種類で返し、sandbox の CSP・nosniff・CORP・attachment を付ける（全体の CSP で上書きしない）', async () => {
    const { upload, request, agent } = setup()
    const image = (await upload('a.png', png(2, 2))).json.file
    const res = await request(`/files/${image.id}/a.png`, { token: agent })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('content-security-policy')).toContain('sandbox')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(res.headers.get('content-disposition')).toMatch(/^inline;/)
    expect(res.headers.get('cache-control')).toBe('private, no-cache')

    const html = (await upload('x.html', '<script>alert(1)</script>')).json.file
    const dl = await request(`/files/${html.id}`, { token: agent })
    expect(dl.headers.get('content-type')).toBe('application/octet-stream')
    expect(dl.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(dl.headers.get('content-security-policy')).toContain('sandbox')
  })

  it('PDF は sandbox を外し、同じ origin の枠でだけ開ける', async () => {
    const { upload, request, agent } = setup()
    const pdf = (await upload('a.pdf', '%PDF-1.7\n%%EOF\n')).json.file
    const res = await request(`/files/${pdf.id}/a.pdf`, { token: agent })
    expect(res.headers.get('content-security-policy')).not.toContain('sandbox')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
  })

  it('Range（1 つの範囲）・HEAD・If-None-Match に応じる', async () => {
    const { upload, request, agent } = setup()
    const file = (await upload('a.txt', '0123456789')).json.file
    const part = await request(`/files/${file.id}`, { token: agent, headers: { range: 'bytes=2-4' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10')
    expect(await part.text()).toBe('234')
    expect((await request(`/files/${file.id}`, { token: agent, headers: { range: 'bytes=20-' } })).status).toBe(416)
    // 複数の範囲は全量
    expect((await request(`/files/${file.id}`, { token: agent, headers: { range: 'bytes=0-1,3-4' } })).status).toBe(200)
    const head = await request(`/files/${file.id}`, { method: 'HEAD', token: agent })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe('10')
    expect((await request(`/files/${file.id}`, { token: agent, headers: { 'if-none-match': `"${file.sha256}"` } })).status).toBe(304)
  })

  it('認証が要る。id は ULID だけ、名前は飾り（違う名前でも同じ中身、パスには使わない）', async () => {
    const { upload, request, agent } = setup()
    const file = (await upload('a.txt', 'hello')).json.file
    expect((await request(`/files/${file.id}/a.txt`)).status).toBe(401)
    expect(await (await request(`/files/${file.id}/..%2F..%2Fetc%2Fpasswd`, { token: agent })).text()).toBe('hello')
    expect((await request('/files/not-a-ulid', { token: agent })).status).toBe(404)
  })
})

describe('メタデータ・保管・ノードの添付', () => {
  it('本文が指す添付は「このノードの添付」に出て、本文から外すと消える', async () => {
    const { upload, request, agent, core } = setup()
    const file = (await upload('a.png', png(2, 2))).json
    const created = await request('/api/nodes', {
      method: 'POST',
      token: agent,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/notes/a', kind: 'memory', tldr: 't', body: `画像:\n\n${file.markdown}\n` }),
    })
    const node = ((await created.json()) as { node: { id: string } }).node
    const listed = (await (await request(`/api/nodes/${node.id}/files`, { token: agent })).json()) as ListFilesResponse
    expect(listed.items.map((f) => f.id)).toEqual([file.file.id])
    // リンクは「まだ無いノード」の索引に入らない
    const meta = (await (await request(`/api/files?ids=${file.file.id}`, { token: agent })).json()) as ListFilesResponse
    expect(meta.items).toHaveLength(1)
    expect(core.repos.files.listUnreferenced(10)).toHaveLength(0)
  })

  it('保管は人か上げた本人だけ', async () => {
    const { upload, request, other, agent } = setup()
    const file = (await upload('a.txt', 'x')).json.file
    expect((await request(`/api/files/${file.id}/archive`, { method: 'POST', token: other })).status).toBe(403)
    const res = await request(`/api/files/${file.id}/archive`, { method: 'POST', token: agent })
    expect(((await res.json()) as { file: FileRecord }).file.status).toBe('archived')
  })

  it('purge は同じ中身の行がすべて purged になってから実体を消す', async () => {
    const { upload, synapstor, core, request, agent, dir } = setup()
    void synapstor
    const a = (await upload('a.txt', 'same')).json.file
    const b = (await upload('b.txt', 'same')).json.file
    const { FileStore, createUlidGenerator } = await import('@synapstor/core')
    const store = new FileStore({ repos: core.repos, clock: core.clock, newId: createUlidGenerator(core.clock) }, { dir })
    const first = store.purge(a.id)
    expect(first.removedContent).toBe(false)
    expect((await request(`/files/${a.id}`, { token: agent })).status).toBe(404)
    expect((await request(`/files/${b.id}`, { token: agent })).status).toBe(200)
    expect(store.purge(b.id).removedContent).toBe(true)
    expect(existsSync(join(dir, a.sha256.slice(0, 2), a.sha256))).toBe(false)
    expect(() => core.repos.files.setStatus(a.id, 'active', new Date().toISOString())).toThrow()
  })
})

describe('完全に消す（POST /api/files/:id/purge、decisions §38）', () => {
  it('オーナーの Cookie だけ。本文（保管済みのノードも）が指していれば断り、外してから名前と理由で消す', async () => {
    const { upload, request, agent, human, synapstor, dir } = setup()
    const cookie = (await synapstor.app.request(synapstor.issueLoginUrl(BASE).url)).headers.get('set-cookie')!.split(';')[0]!
    const json = { 'content-type': 'application/json' }
    const purge = (id: string, body: unknown, auth: { token?: string; cookie?: string } = { cookie }) =>
      request(`/api/files/${id}/purge`, { method: 'POST', token: auth.token, headers: { ...json, ...(auth.cookie ? { cookie: auth.cookie, origin: BASE } : {}) }, body: JSON.stringify(body) })

    const a = (await upload('a.png', png(2, 2))).json
    const b = (await upload('b.png', png(3, 3))).json
    const create = async (path: string, body: string) =>
      ((await (await request('/api/nodes', { method: 'POST', token: agent, headers: json, body: JSON.stringify({ path, kind: 'memory', tldr: 't', body }) })).json()) as { node: { id: string; rev: number } }).node
    const na = await create('/notes/a', `前

${a.markdown}
`)
    const nb = await create('/notes/b', `${b.markdown}
`)

    // エージェントのトークンも人のトークンも通さない（戻せない操作なので Web だけ）
    expect((await purge(a.file.id, { dry_run: true }, { token: agent })).status).toBe(403)
    expect((await purge(a.file.id, { dry_run: true }, { token: human })).status).toBe(403)

    const blocked = (await (await purge(a.file.id, { dry_run: true })).json()) as PurgeFileResponse
    expect(blocked.plan.blockers.map((x) => x.path)).toEqual(['/notes/a'])

    // 本文から外す（ふだんの変更）。外した後は前の版だけが指す
    const removed = await request(`/api/nodes/${na.id}/mutations`, {
      method: 'POST',
      token: agent,
      headers: json,
      body: JSON.stringify({ base_rev: na.rev, ops: [{ op: 'replace_body', text: '前\n' }], tldr_unchanged_ack: true, reason: 'remove attachment' }),
    })
    expect(removed.status).toBe(200)
    const unused = (await (await request('/api/files/unused', { token: agent })).json()) as ListUnusedFilesResponse
    expect(unused.items.map((f) => f.id)).toContain(a.file.id)
    const plan = (await (await purge(a.file.id, { dry_run: true })).json()) as PurgeFileResponse
    expect(plan.plan).toMatchObject({ blockers: [], same_content: 0, old_revisions: 1 })

    expect((await purge(a.file.id, { confirm_name: 'x.png', reason: '誤って上げた' })).status).toBe(400)
    expect((await purge(a.file.id, { confirm_name: 'a.png' })).status).toBe(400)
    const done = (await (await purge(a.file.id, { confirm_name: 'a.png', reason: '誤って上げた' })).json()) as PurgeFileResponse
    expect(done.record).toMatchObject({ file_id: a.file.id, removed_content: true, purged_by: 'human:synaps', reason: '誤って上げた' })
    expect(done.plan.file.status).toBe('purged')
    expect(existsSync(join(dir, a.file.sha256.slice(0, 2), a.file.sha256))).toBe(false)
    expect((await request(`/files/${a.file.id}`, { token: agent })).status).toBe(404)
    // もう一度は 404（purged は戻さない）
    expect((await purge(a.file.id, { dry_run: true })).status).toBe(404)

    // 保管済みのノードの本文が指していれば断る（node_files は空になるが、戻すと見えるため）
    await request(`/api/nodes/${nb.id}/archive`, { method: 'POST', token: agent, headers: json, body: JSON.stringify({ base_rev: nb.rev, reason: 'old' }) })
    const archived = (await (await purge(b.file.id, { dry_run: true })).json()) as PurgeFileResponse
    expect(archived.plan.blockers[0]).toMatchObject({ kind: 'node', path: '/notes/b' })
    expect((await purge(b.file.id, { confirm_name: 'b.png', reason: 'x' })).status).toBe(400)
  })
})

describe('部品', () => {
  it('parseRange', () => {
    expect(parseRange('bytes=0-', 10)).toEqual({ start: 0, end: 9 })
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 })
    expect(parseRange('bytes=5-100', 10)).toEqual({ start: 5, end: 9 })
    expect(parseRange('bytes=10-', 10)).toBe('unsatisfiable')
    expect(parseRange('items=0-1', 10)).toBeNull()
  })

  it('contentDisposition は RFC 6266 の filename* を付け、引用符・改行・双方向の制御を落とす', () => {
    const value = contentDisposition({ kind: 'image', name: '設計"図‮gnp.exe\r\n.png' }, false)
    expect(value).toMatch(/^inline; filename="[^"\r\n]*"; filename\*=UTF-8''/)
    expect(value).not.toContain('‮')
    expect(value).not.toMatch(/[\r\n]/)
    expect(contentDisposition({ kind: 'download', name: 'a.zip' }, false)).toMatch(/^attachment/)
  })
})
