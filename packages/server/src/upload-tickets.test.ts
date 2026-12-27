// attach_file を名前だけで呼ぶと出る 1 回限りの札と、その受け口 PUT /oauth/upload（decisions §63）。
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import { formatAgentActor, type ApiErrorResponse, type UploadFileResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'

import { createApp } from './app.js'
import { issueApiToken } from './auth.js'
import { UPLOAD_TICKET_MAX_PENDING, UPLOAD_TICKET_TTL_MS } from './upload-tickets.js'

const BASE = 'http://127.0.0.1:8787'
const MIB = 1024 * 1024
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-upload-tickets-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  let now = Date.parse('2026-12-27T00:00:00.000Z')
  const core = openSynapstorCore(':memory:', { rateLimit: false, clock: { now: () => new Date(now) } })
  const synapstor = createApp({
    core,
    config: { humanName: 'synaps', webDistDir: null, files: { dir, maxBytes: 5 * MIB, quotaBytes: 500 * MIB, minFreeBytes: 1, allowDownloads: true } },
  })
  cleanups.push(() => synapstor.close())
  core.registerUser({ actor: 'human:synaps', role: 'human', sponsor: 'human:synaps', isOwner: true }, { actor: 'bob' })
  const actor = formatAgentActor('human:bob', 'antigravity', 'pc')
  const issued = issueApiToken(core, { actor, label: 'antigravity', issuedBy: 'human:bob' })
  const attach = async (args: Record<string, unknown>) => {
    const res = await synapstor.app.request(`${BASE}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${issued.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'attach_file', arguments: args } }),
    })
    const { result } = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean; structuredContent?: unknown } }
    return { text: result.content[0]!.text, isError: result.isError === true, structured: JSON.stringify(result.structuredContent ?? null) }
  }
  const ticketFor = async (name: string) => /Bearer (syu_\S+?)"/.exec((await attach({ name })).text)![1]!
  const put = (ticket: string | null, body: Uint8Array | string, headers: Record<string, string> = {}) =>
    synapstor.app.request(`${BASE}/oauth/upload`, { method: 'PUT', headers: { ...(ticket ? { authorization: `Bearer ${ticket}` } : {}), ...headers }, body: body as string })
  const code = async (res: Response) => ((await res.json()) as ApiErrorResponse).error.code
  return { core, dir, actor, issued, attach, ticketFor, put, code, advance: (ms: number) => (now += ms) }
}

const zip = (size: number) => {
  const bytes = Buffer.alloc(size, 7)
  bytes.set([0x50, 0x4b, 0x03, 0x04, 0, 0])
  return bytes
}

describe('attach_file の札と PUT /oauth/upload', () => {
  it('名前だけで呼ぶと curl が返り、attach_file の上限を超えるファイルも接続の名義で上がる。札は 1 回だけ', async () => {
    const { core, actor, attach, put, code } = setup()
    const command = await attach({ name: 'release.zip' })
    expect(command.isError).toBe(false)
    expect(command.text).toContain(`"${BASE}/oauth/upload"`)
    const ticket = /Bearer (syu_\S+?)"/.exec(command.text)![1]!
    // 札は structuredContent（記録に残りやすい写し）に入れない
    expect(command.structured).not.toContain(ticket)

    const res = await put(ticket, zip(3 * MIB))
    expect(res.status).toBe(201)
    const { file, markdown } = (await res.json()) as UploadFileResponse
    expect(file).toMatchObject({ name: 'release.zip', size: 3 * MIB, created_by: actor })
    expect(markdown).toBe(`[release.zip](/files/${file.id}/release.zip)`)
    expect(core.repos.files.findById(file.id)?.status).toBe('active')

    const again = await put(ticket, zip(10))
    expect(again.status).toBe(401)
    expect(await code(again)).toBe('UNAUTHENTICATED')
  })

  it('失敗した札は使い直せて、何も残らない。1 ファイルの上限は長さを名乗らなくても掛かる', async () => {
    const { dir, ticketFor, put, code } = setup()
    const ticket = await ticketFor('a.zip')
    const big = await put(ticket, zip(5 * MIB + 1))
    expect(big.status).toBe(413)
    expect(await code(big)).toBe('FILE_TOO_LARGE')
    expect((await put(ticket, zip(10), { 'content-length': String(6 * MIB) })).status).toBe(413)
    expect((await put(ticket, '')).status).toBe(400)
    expect((await put(ticket, zip(10))).status).toBe(201)
    expect(readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.part'))).toEqual([])
  })

  it('札が無い・違う・期限切れ・接続トークンそのものは 401', async () => {
    const { issued, ticketFor, put, advance } = setup()
    const ticket = await ticketFor('a.zip')
    for (const bad of [null, 'syu_wrong', issued.token]) expect((await put(bad, zip(10))).status).toBe(401)
    advance(UPLOAD_TICKET_TTL_MS)
    expect((await put(ticket, zip(10))).status).toBe(401)
  })

  it('札を出したあとで接続を取り消す・持ち主を停止すると使えない', async () => {
    const revoked = setup()
    const first = await revoked.ticketFor('a.zip')
    revoked.core.repos.tokens.revoke(revoked.issued.record.id, '2026-12-27T00:00:00.000Z')
    expect((await revoked.put(first, zip(10))).status).toBe(401)

    const suspended = setup()
    const second = await suspended.ticketFor('a.zip')
    suspended.core.suspendUser({ actor: 'human:synaps', role: 'human', sponsor: 'human:synaps', isOwner: true }, 'human:bob')
    expect((await suspended.put(second, zip(10))).status).toBe(401)
  })

  it('テキストは流しながら秘密を検査する（区切りをまたぐ位置でも）。バイナリは見ない', async () => {
    const { ticketFor, put } = setup()
    const secret = `ghp_${'a'.repeat(36)}`
    const ticket = await ticketFor('log.txt')
    for (const at of [0, MIB - 10, 3 * MIB]) {
      const res = await put(ticket, `${'x '.repeat(at / 2)}${secret}${' y'.repeat(1000)}`)
      expect(res.status).toBe(400)
      const text = await res.text()
      expect(text).toContain('GitHub token')
      expect(text).not.toContain(secret)
    }
    expect((await put(ticket, 'あいう\n'.repeat(200_000))).status).toBe(201)
    expect((await put(await ticketFor('b.zip'), Buffer.concat([zip(100), Buffer.from(` ${secret} `)]))).status).toBe(201)
  })

  it('名前の秘密は札を出す前に断り、使わない札は溜めさせない', async () => {
    const { attach } = setup()
    expect((await attach({ name: `ghp_${'a'.repeat(36)}.txt` })).text).toContain('GitHub token')
    for (let i = 0; i < UPLOAD_TICKET_MAX_PENDING; i++) expect((await attach({ name: `${i}.png` })).isError).toBe(false)
    expect((await attach({ name: 'one-more.png' })).text).toContain('RATE_LIMITED')
  })
})
