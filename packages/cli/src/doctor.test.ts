import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import { createApp, issueApiToken } from '@synapstor/server'
import { afterEach, describe, expect, it } from 'vitest'
import { runDoctor } from './doctor.js'
import { saveHookTokens } from './hooks.js'

const dirs: string[] = []
const closers: Array<() => void> = []
afterEach(() => {
  while (closers.length > 0) closers.pop()!()
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-doctor-'))
  dirs.push(dir)
  return dir
}

function app() {
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null } })
  closers.push(() => synapstor.close())
  const seen: Array<{ url: string; authorization: string | null }> = []
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') })
    return synapstor.app.request(String(input), init)
  }) as typeof fetch
  return { core, doFetch, seen }
}

describe('synapstor doctor', () => {
  it('serve と /mcp に届けば問題なしと言う。トークンは送らない', async () => {
    const { doFetch, seen } = app()
    const lines: string[] = []
    const result = await runDoctor('http://127.0.0.1:7777', { fetch: doFetch, env: {}, home: home() }, (l) => lines.push(l))
    expect(result.ok).toBe(true)
    expect(result.health).toBe('ok')
    expect(result.mcp).toBe('ok')
    expect(lines.join('\n')).toContain('問題は見つかりませんでした')
    expect(seen.map((s) => new URL(s.url).pathname)).toEqual(['/healthz', '/mcp'])
    expect(seen.every((s) => s.authorization === null)).toBe(true)
  })

  it('NO_PROXY にループバックが無ければ知らせ、プロキシの資格情報は伏せる', async () => {
    const { doFetch } = app()
    const lines: string[] = []
    const env = { HTTPS_PROXY: 'http://alice:hunter2@proxy.corp:8080', NO_PROXY: 'localhost,.corp' }
    const result = await runDoctor('http://127.0.0.1:7777', { fetch: doFetch, env, home: home() }, (l) => lines.push(l))
    const text = lines.join('\n')
    expect(result.ok).toBe(false)
    expect(result.proxyMissing).toEqual(['127.0.0.1', '::1'])
    expect(text).toContain('NO_PROXY=localhost,127.0.0.1,::1')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('alice')
    expect(text).toContain('proxy.corp:8080')
  })

  it('プロキシの HTML や Host の断りを、serve の不在と取り違えない', async () => {
    const lines: string[] = []
    const proxyPage = (async () => new Response('<!DOCTYPE html><title>Blocked</title>', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch
    const result = await runDoctor('http://127.0.0.1:7777', { fetch: proxyPage, env: {}, home: home() }, (l) => lines.push(l))
    expect(result.ok).toBe(false)
    expect(result.health).toMatchObject({ kind: 'not-synapstor' })
    expect(lines.join('\n')).toContain('Synapstor ではないもの')

    const { doFetch } = app()
    const lan = await runDoctor('http://192.168.1.20:7777', { fetch: doFetch, env: {}, home: home() }, () => undefined)
    // Host の許可リストは /healthz にも効く
    expect(lan.health).toMatchObject({ kind: 'host-forbidden' })
  })

  it('トークンを断られて止まったフックを知らせる', async () => {
    const { core, doFetch } = app()
    const dir = home()
    const issued = issueApiToken(core, { actor: 'agent:codex.laptop', host: 'laptop' })
    saveHookTokens(dir, 'http://127.0.0.1:7777/mcp', [{ client: 'codex', token: issued.token, actor: 'agent:codex.laptop' }])
    const { readHookStore, hookStorePath } = await import('./hooks.js')
    const store = readHookStore(dir)!
    const { writeFileSync } = await import('node:fs')
    writeFileSync(hookStorePath(dir), JSON.stringify({ ...store, clients: { codex: { ...store.clients.codex, disabled: true } } }))
    const lines: string[] = []
    const result = await runDoctor('http://127.0.0.1:7777', { fetch: doFetch, env: {}, home: dir }, (l) => lines.push(l))
    expect(result.ok).toBe(false)
    expect(lines.join('\n')).toContain('フックが止まっています: codex')
    // トークンは表示しない
    expect(lines.join('\n')).not.toContain(issued.token)
  })
})
