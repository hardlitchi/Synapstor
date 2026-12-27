// アップロードの上限の設定（decisions §62）: 変えられるのはオーナーの Web だけ、すぐ効く、MCP の本文の上限とツールの説明も連れて動く。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import { base64Chars, LIMITS, type Actor, type ApiErrorResponse, type UploadSettingsResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'

import { createApp } from './app.js'
import { issueApiToken } from './auth.js'

const BASE = 'http://127.0.0.1:8787'
const MIB = 1024 * 1024
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
})

async function setup(quotaBytes = 500 * MIB) {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-upload-settings-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const synapstor = createApp({
    core,
    config: { humanName: 'synaps', webDistDir: null, files: { dir, maxBytes: 2 * MIB, quotaBytes, minFreeBytes: 1, allowDownloads: true } },
  })
  cleanups.push(() => synapstor.close())
  core.ensureOwner('synaps')
  core.registerUser({ actor: 'human:synaps', role: 'human', sponsor: 'human:synaps', isOwner: true }, { actor: 'bob' })
  const agent = issueApiToken(core, { actor: 'agent:codex', label: 'codex' }).token
  const human = issueApiToken(core, { actor: 'human:synaps' }).token
  const login = async (actor: Actor) => {
    const { ticket } = synapstor.tickets.issue(actor)
    const res = await synapstor.app.request(`${BASE}/api/auth/login`, { method: 'POST', body: JSON.stringify({ ticket }), headers: { 'content-type': 'application/json', origin: BASE } })
    return res.headers.get('set-cookie')!.split(';')[0]!
  }
  const ownerCookie = await login('human:synaps')
  const bobCookie = await login('human:bob')
  const request = (path: string, init: { method?: string; token?: string; cookie?: string; body?: string; headers?: Record<string, string> } = {}) =>
    synapstor.app.request(`${BASE}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.cookie ? { cookie: init.cookie, origin: BASE } : {}),
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    })
  const save = (body: unknown, auth: { token?: string; cookie?: string } = { cookie: ownerCookie }) =>
    request('/api/settings/uploads', { method: 'POST', ...auth, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const upload = (bytes: number) => request('/api/files?name=a.txt', { method: 'POST', token: agent, body: 'x'.repeat(bytes) })
  const rpc = async (method: string, params: unknown, token = agent, chunked = false) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    const res = await request('/mcp', {
      method: 'POST',
      token,
      body,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(chunked ? {} : { 'content-length': String(body.length) }) },
    })
    return { status: res.status, text: await res.text() }
  }
  const attach = (content: string, encoding: 'text' | 'base64' = 'text', token = agent, chunked = false) =>
    rpc('tools/call', { name: 'attach_file', arguments: { name: 'a.txt', content, encoding } }, token, chunked)
  return { core, request, save, upload, rpc, attach, agent, human, ownerCookie, bobCookie }
}

describe('/api/settings/uploads', () => {
  it('既定は設定ファイルの値。オーナーが変えるとすぐ効き、空に戻せて、記録が残る', async () => {
    const { core, request, save, upload, ownerCookie } = await setup()
    const initial = (await (await request('/api/settings/uploads', { cookie: ownerCookie })).json()) as UploadSettingsResponse
    expect(initial).toMatchObject({
      file_max_mb: null,
      tool_max_mb: null,
      effective: { file_max_bytes: 2 * MIB, tool_max_bytes: LIMITS.fileToolUploadMaxBytes },
      ceilings: { file_max_mb: 500, tool_max_mb: LIMITS.fileToolUploadCeilingMb },
      updated_by: null,
    })
    expect((await upload(3 * MIB)).status).toBe(413)

    const saved = (await (await save({ file_max_mb: 4, tool_max_mb: null })).json()) as UploadSettingsResponse
    expect(saved).toMatchObject({ file_max_mb: 4, effective: { file_max_bytes: 4 * MIB }, updated_by: 'human:synaps' })
    expect((await upload(3 * MIB)).status).toBe(201)

    expect((await save({ file_max_mb: null, tool_max_mb: null })).status).toBe(200)
    expect((await upload(3 * MIB)).status).toBe(413)
    const events = core.repos.oauth.listEvents({ limit: 10 }).filter((e) => e.kind === 'settings.uploads')
    expect(events.map((e) => e.detail)).toEqual(['file 4MB -> default, mcp default -> default', 'file default -> 4MB, mcp default -> default'])
  })

  it('オーナーでない人・エージェント・人のトークンからは変えられない', async () => {
    const { save, request, agent, human, bobCookie } = await setup()
    const body = { file_max_mb: 100, tool_max_mb: null }
    expect((await save(body, { cookie: bobCookie })).status).toBe(403)
    expect((await save(body, { token: agent })).status).toBe(403)
    expect((await save(body, { token: human })).status).toBe(403)
    // 見るだけなら、オーナーでない人の Web もできる
    const seen = (await (await request('/api/settings/uploads', { cookie: bobCookie })).json()) as UploadSettingsResponse
    expect(seen.file_max_mb).toBeNull()
  })

  it('範囲の外・全体の上限より大きい・MCP のほうが大きい設定は断る', async () => {
    const { save } = await setup(100 * MIB)
    for (const body of [
      { file_max_mb: 0, tool_max_mb: null },
      { file_max_mb: 1.5, tool_max_mb: null },
      { file_max_mb: 101, tool_max_mb: null },
      { file_max_mb: 100, tool_max_mb: LIMITS.fileToolUploadCeilingMb + 1 },
      { file_max_mb: 3, tool_max_mb: 4 },
      // 1 ファイルは既定（2MB）のまま
      { file_max_mb: null, tool_max_mb: 3 },
      { file_max_mb: 3 },
    ]) {
      const res = await save(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(((await res.json()) as ApiErrorResponse).error.code).toBe('VALIDATION_FAILED')
    }
  })

  it('手で壊された値は無視して既定に落とす', async () => {
    const { core, upload } = await setup()
    core.repos.settings.set({ key: 'uploads', value: '{"file_max_mb":"big"}', updated_by: 'human:synaps', updated_at: '2026-12-27T00:00:00.000Z' })
    expect((await upload(1 * MIB)).status).toBe(201)
    expect((await upload(3 * MIB)).status).toBe(413)
  })
})

describe('MCP の attach_file', () => {
  it('上限を上げると、/mcp の本文の上限（4MB）とツールの説明も合わせて広がる', async () => {
    const { save, attach, rpc } = await setup()
    const max = LIMITS.fileToolUploadCeilingMb
    const big = Buffer.alloc(max * MIB, 'abc 123\n').toString('base64')
    expect((await attach('x'.repeat(MIB + 1))).text).toContain('FILE_TOO_LARGE')
    expect((await attach(big, 'base64')).status).toBe(413)

    expect((await save({ file_max_mb: 50, tool_max_mb: max })).status).toBe(200)
    const list = (JSON.parse((await rpc('tools/list', {})).text) as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, { description: string; maxLength?: number }> } }> } }).result.tools
    const content = list.find((t) => t.name === 'attach_file')!.inputSchema.properties.content!
    expect(content.description).toContain(`max ${max} MiB`)
    expect(content.maxLength).toBe(base64Chars(max * MIB))

    // 上限ちょうどの base64 が通る（検査の正規表現が数 MB で溢れないことの確認も兼ねる）
    for (const chunked of [false, true]) {
      const ok = await attach(big, 'base64', undefined, chunked)
      expect(ok.status).toBe(200)
      expect(ok.text).toMatch(/uploaded|reused/)
    }
    expect((await attach('x'.repeat(max * MIB + 1))).text).toContain('FILE_TOO_LARGE')
    expect((await attach(`${big.slice(0, -4)}!!!!`, 'base64')).text).toContain('VALIDATION_FAILED')
  })

  it('認証を通らない相手には、広げた本文の上限を使わせない', async () => {
    const { save, attach } = await setup()
    await save({ file_max_mb: 50, tool_max_mb: 10 })
    const body = 'x'.repeat(5 * MIB)
    expect((await attach(body, 'text', 'syn_wrong')).status).toBe(413)
    expect((await attach(body, 'text', 'syn_wrong', true)).status).toBe(413)
    expect((await attach(body)).status).toBe(200)
  })

  it('大きなテキストのどこにあっても秘密を見つけ、同じ文字の長い並びで落ちない', async () => {
    const { save, attach } = await setup()
    await save({ file_max_mb: 50, tool_max_mb: 20 })
    const token = `ghp_${'a'.repeat(36)}`
    // 区切り（1MB）をまたぐ位置
    for (const at of [MIB - 10, 3 * MIB]) {
      const text = `${'x '.repeat(at / 2)}${token}${' y'.repeat(1000)}`
      expect((await attach(text)).text).toContain('GitHub token')
    }
    expect((await attach('sk-'.repeat(5 * MIB))).text).toContain('OpenAI API key')
    expect((await attach('a'.repeat(19 * MIB))).text).toContain('uploaded')
  })
})
