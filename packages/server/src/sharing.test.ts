import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import type { ApiErrorResponse, ExportPreview, ImportPlan } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'

import { createApp, type SynapstorApp } from './app.js'
import { issueApiToken } from './auth.js'
import { boundaryOf, receiveMultipart } from './sharing.js'

const BASE = 'http://127.0.0.1:7777'
const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-sharing-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const synapstor = createApp({
    core,
    config: {
      humanName: 'synaps',
      webDistDir: null,
      files: { dir: join(dir, 'files'), maxBytes: 1024 * 1024, quotaBytes: 10 * 1024 * 1024, minFreeBytes: 1, allowDownloads: true },
    },
  })
  cleanups.push(() => synapstor.close())
  const agent = issueApiToken(core, { actor: 'agent:gemini-cli', label: 'gemini' }).token
  const human = issueApiToken(core, { actor: 'human:synaps' }).token
  return { core, dir, synapstor, agent, human }
}

async function login(synapstor: SynapstorApp): Promise<string> {
  const { url } = synapstor.issueLoginUrl(BASE)
  const res = await synapstor.app.request(url)
  return res.headers.get('set-cookie')!.split(';')[0]!
}

function exportRequest(synapstor: SynapstorApp, auth: { cookie?: string; token?: string }, body: unknown) {
  return synapstor.app.request(`${BASE}/api/export`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(auth.cookie ? { cookie: auth.cookie, origin: BASE } : {}),
      ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

function importRequest(synapstor: SynapstorApp, auth: { cookie?: string; token?: string; origin?: boolean }, files: Array<{ name: string; data: Uint8Array | string }>, fields: Record<string, string> = {}) {
  const form = new FormData()
  for (const file of files) form.append('file', new Blob([typeof file.data === 'string' ? file.data : new Uint8Array(file.data)]), file.name)
  for (const [key, value] of Object.entries(fields)) form.append(key, value)
  return synapstor.app.request(`${BASE}/api/import`, {
    method: 'POST',
    headers: {
      ...(auth.cookie ? { cookie: auth.cookie } : {}),
      ...(auth.cookie && auth.origin !== false ? { origin: BASE } : {}),
      ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}),
    },
    body: form,
  })
}

describe('POST /api/export・/api/import', () => {
  it('人の Cookie で preview → bundle を出し、別の Synapstor で dry run → expect 付きで取り込む', async () => {
    const a = setup()
    a.core.createNode({ actor: 'human:synaps', role: 'human' }, { path: '/projects/foo/a', kind: 'spec', tldr: 'A', body: '# A\n\n[B](/projects/foo/b)\n', status: 'active' })
    a.core.createNode({ actor: 'human:synaps', role: 'human' }, { path: '/projects/foo/b', kind: 'memory', tldr: 'B', body: '# B\n', status: 'active' })
    const cookieA = await login(a.synapstor)

    const preview = await exportRequest(a.synapstor, { cookie: cookieA }, { prefix: '/projects/foo', format: 'bundle', preview: true })
    expect(preview.status).toBe(200)
    expect(((await preview.json()) as ExportPreview).nodes.map((n) => n.path)).toEqual(['/projects/foo/a', '/projects/foo/b'])

    const res = await exportRequest(a.synapstor, { cookie: cookieA }, { prefix: '/projects/foo', format: 'bundle', exported_by: 'たろう' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''foo.synapstor.zip")
    const zip = new Uint8Array(await res.arrayBuffer())

    const b = setup()
    const cookieB = await login(b.synapstor)
    const dry = await importRequest(b.synapstor, { cookie: cookieB }, [{ name: 'foo.synapstor.zip', data: zip }], { dry_run: '1', prefix: '/shared/taro' })
    expect(dry.status).toBe(200)
    const plan = (await dry.json()) as ImportPlan
    expect(plan).toMatchObject({ applied: false, exported_by: 'たろう', counts: { create: 2 } })
    expect(b.core.repos.nodes.findByPath('/shared/taro/projects/foo/a')).toBeNull()

    // 計画と違う選択は 409
    const stale = await importRequest(b.synapstor, { cookie: cookieB }, [{ name: 'foo.synapstor.zip', data: zip }], { prefix: '/elsewhere', expect: plan.sha256 })
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as ApiErrorResponse).error.code).toBe('IMPORT_PLAN_STALE')

    const done = await importRequest(b.synapstor, { cookie: cookieB }, [{ name: 'foo.synapstor.zip', data: zip }], { prefix: '/shared/taro', expect: plan.sha256 })
    expect(done.status).toBe(200)
    expect(((await done.json()) as ImportPlan).applied).toBe(true)
    const node = b.core.repos.nodes.findByPath('/shared/taro/projects/foo/a')!
    expect(node.body).toContain('[B](/shared/taro/projects/foo/b)')
    expect(node.author).toBe('human:synaps')
    // tmp は残さない
    expect(readdirSync(join(b.dir, 'files', '.tmp')).filter((n) => n.startsWith('import-'))).toEqual([])
  })

  it('.md の書き出しと取り込み。0 件は 400、複数を md にすると 400', async () => {
    const a = setup()
    const created = a.core.createNode({ actor: 'human:synaps', role: 'human' }, { path: '/notes/x', kind: 'spec', tldr: 'X', body: '# X\n', status: 'active' })
    const cookie = await login(a.synapstor)
    const md = await exportRequest(a.synapstor, { cookie }, { ids: [created.node.id], format: 'md' })
    expect(md.status).toBe(200)
    expect(md.headers.get('content-type')).toContain('text/markdown')
    const text = await md.text()
    expect(text).toContain('path: "/notes/x"')
    expect((await exportRequest(a.synapstor, { cookie }, { prefix: '/nothing', format: 'bundle' })).status).toBe(400)
    a.core.createNode({ actor: 'human:synaps', role: 'human' }, { path: '/notes/y', kind: 'spec', tldr: 'Y', body: '# Y\n', status: 'active' })
    expect((await exportRequest(a.synapstor, { cookie }, { prefix: '/notes', format: 'md' })).status).toBe(400)

    // 実行には計画の sha256（expect）が要る。無ければ 400 で、hint が手順を示す
    const bare = await importRequest(a.synapstor, { cookie }, [{ name: 'x.md', data: text }], { conflict: 'rename' })
    expect(bare.status).toBe(400)
    const bareError = ((await bare.json()) as ApiErrorResponse).error
    expect(bareError.code).toBe('VALIDATION_FAILED')
    expect(bareError.hint).toContain('dry_run')
    expect(a.core.repos.nodes.findByPath('/notes/x-2')).toBeNull()
    const dry = (await (await importRequest(a.synapstor, { cookie }, [{ name: 'x.md', data: text }], { conflict: 'rename', dry_run: '1' })).json()) as ImportPlan
    const res = await importRequest(a.synapstor, { cookie }, [{ name: 'x.md', data: text }], { conflict: 'rename', expect: dry.sha256 })
    expect(res.status).toBe(200)
    expect(((await res.json()) as ImportPlan).items[0]).toMatchObject({ action: 'create', path: '/notes/x-2' })
  })

  it('Bearer（エージェントも人のトークンも）は 403、Origin の無い Cookie の書き込みも 403', async () => {
    const { synapstor, agent, human } = setup()
    const cookie = await login(synapstor)
    for (const token of [agent, human]) {
      const res = await exportRequest(synapstor, { token }, { prefix: '/x', format: 'bundle', preview: true })
      expect(res.status).toBe(403)
      const imp = await importRequest(synapstor, { token }, [{ name: 'a.md', data: '# a\n' }])
      expect(imp.status).toBe(403)
      expect(((await imp.json()) as ApiErrorResponse).error.code).toBe('FORBIDDEN')
    }
    expect((await importRequest(synapstor, { cookie, origin: false }, [{ name: 'a.md', data: '# a\n' }])).status).toBe(403)
  })

  it('壊れた zip は 400 BUNDLE_INVALID、取り込めない種類と multipart でない本文は 400', async () => {
    const { synapstor } = setup()
    const cookie = await login(synapstor)
    const broken = await importRequest(synapstor, { cookie }, [{ name: 'x.zip', data: 'PK\u0003\u0004 not a zip' }], { dry_run: '1' })
    expect(broken.status).toBe(400)
    const error = ((await broken.json()) as ApiErrorResponse).error
    expect(error.code).toBe('BUNDLE_INVALID')
    expect(error.hint).toBeTruthy()
    expect((await importRequest(synapstor, { cookie }, [{ name: 'x.html', data: '<p>' }])).status).toBe(400)
    const json = await synapstor.app.request(`${BASE}/api/import`, { method: 'POST', headers: { cookie, origin: BASE, 'content-type': 'application/json' }, body: '{}' })
    expect(json.status).toBe(400)
  })

  it('4MB を超えるアップロードも /api の上限の外で受ける', async () => {
    const { synapstor, core } = setup()
    const cookie = await login(synapstor)
    // 5MB の .md は .md の上限（本文 + 64KB）を超えるので、その 1 件だけが failed（全体は 200）
    const files = [{ name: 'big.md', data: 'a'.repeat(5 * 1024 * 1024) }, { name: 'ok.md', data: '# ok\n' }]
    const dry = (await (await importRequest(synapstor, { cookie }, files, { dry_run: '1' })).json()) as ImportPlan
    const res = await importRequest(synapstor, { cookie }, files, { expect: dry.sha256 })
    expect(res.status).toBe(200)
    const plan = (await res.json()) as ImportPlan
    expect(plan.counts).toMatchObject({ create: 1, failed: 1 })
    expect(core.repos.nodes.findByPath('/ok')).not.toBeNull()
  })
})

describe('receiveMultipart', () => {
  it('チャンクの境目に区切りがかかっても読める・上限で切る', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-mp-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const boundary = 'XyZ123'
    const body = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="prefix"\r\n\r\n/shared/a\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="../../etc/a.md"\r\nContent-Type: text/markdown\r\n\r\n# a\r\n--x\r\n` +
        `--${boundary}--\r\n`,
    )
    async function* oneByOne() {
      for (let i = 0; i < body.length; i += 3) yield body.subarray(i, i + 3)
    }
    const form = await receiveMultipart(oneByOne(), boundary, dir)
    expect(form.fields).toEqual({ prefix: '/shared/a' })
    expect(form.files).toHaveLength(1)
    expect(form.files[0]).toMatchObject({ name: 'a.md', size: '# a\r\n--x'.length })
    await expect(receiveMultipart(oneByOne(), boundary, join(dir, 'x'), 10)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' })
    expect(boundaryOf('multipart/form-data; boundary="abc"')).toBe('abc')
    expect(boundaryOf('application/json')).toBeNull()
  })
})
