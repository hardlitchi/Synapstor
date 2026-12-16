import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore, type SynapstorCore } from '@synapstor/core'
import { authenticateBearer, createApp, issueApiToken, type SynapstorApp } from '@synapstor/server'
import type { ConnectCodeResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { antigravityConfigPath, checkExchangeResponse, checkServerUrl, connectDevice, mergeMcpServer, type ConnectEnv } from './connect.js'
import { AGENTS_MARKER_START } from './snippets.js'

const PUBLIC = 'https://kb.example.com'
const dirs: string[] = []
const closers: Array<() => void> = []
afterEach(() => {
  while (closers.length > 0) closers.pop()!()
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-connect-'))
  dirs.push(dir)
  return dir
}

/** 本物の app をメモリで動かし、fetch をそこへ向ける（ネットワークを使わずに交換まで通す）。 */
function server(): { core: SynapstorCore; synapstor: SynapstorApp; code: (host?: string) => Promise<string> } {
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null, publicUrl: PUBLIC } })
  closers.push(() => synapstor.close())
  const humanToken = issueApiToken(core, { actor: 'human:synaps' }).token
  const code = async (host?: string) => {
    const res = await synapstor.app.request('http://127.0.0.1:7777/api/connect-codes', {
      method: 'POST',
      headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(host ? { host } : {}),
    })
    return ((await res.json()) as ConnectCodeResponse).code
  }
  return { core, synapstor, code }
}

function fakeEnv(synapstor: SynapstorApp, home: string, commands: string[] = []): ConnectEnv & { runs: string[][] } {
  const runs: string[][] = []
  return {
    home,
    which: (command) => commands.includes(command),
    run: async (command, args) => {
      runs.push([command, ...args])
    },
    fetch: ((input: string | URL | Request, init?: RequestInit) => synapstor.app.request(String(input), init)) as typeof fetch,
    hostname: () => 'Synaps-Laptop.local',
    launcher: ['/usr/bin/node', '/opt/synapstor/dist/bin.js'],
    runs,
  }
}

describe('synapstor connect', () => {
  it('コードをトークンに換え、Claude Code（claude mcp add）と Gemini CLI（settings.json）に書き、AGENTS.md を置く', async () => {
    const { core, synapstor, code } = server()
    const home = tempDir()
    const project = tempDir()
    mkdirSync(join(home, '.gemini'))
    writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x' } } }))
    const env = fakeEnv(synapstor, home, ['claude', 'gemini'])
    const lines: string[] = []

    const result = await connectDevice({ url: PUBLIC, code: await code(), agentsDir: project, log: (l) => lines.push(l), env })

    expect(result.host).toBe('synaps-laptop')
    expect(result.configured.map((c) => c.actor)).toEqual(['agent:synaps.claude-code.synaps-laptop', 'agent:synaps.gemini-cli.synaps-laptop'])
    // claude は既存を消してから user スコープで足す
    expect(env.runs[0]).toEqual(['claude', 'mcp', 'remove', '--scope', 'user', 'synapstor'])
    const add = env.runs[1]!
    expect(add.slice(0, 8)).toEqual(['claude', 'mcp', 'add', '--transport', 'http', '--scope', 'user', 'synapstor'])
    expect(add[8]).toBe(`${PUBLIC}/mcp`)
    const claudeToken = add[10]!.replace('Authorization: Bearer ', '')
    expect(authenticateBearer(core, `Bearer ${claudeToken}`)?.principal.actor).toBe('agent:synaps.claude-code.synaps-laptop')

    // gemini の設定はほかのキーを残し、synapstor だけを足す。トークンが入るので 0600
    const settingsPath = join(home, '.gemini', 'settings.json')
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(settings.theme).toBe('dark')
    expect(settings.mcpServers.other).toEqual({ command: 'x' })
    expect(settings.mcpServers.synapstor).toMatchObject({ type: 'http', url: `${PUBLIC}/mcp` })
    expect(authenticateBearer(core, settings.mcpServers.synapstor.headers.Authorization)?.principal.actor).toBe('agent:synaps.gemini-cli.synaps-laptop')
    if (process.platform !== 'win32') expect(statSync(settingsPath).mode & 0o777).toBe(0o600)

    expect(readFileSync(join(project, 'AGENTS.md'), 'utf8')).toContain(AGENTS_MARKER_START)
    // DB や設定は作らない（端末に別の Synapstor を作らない）
    expect(existsSync(join(project, 'synapstor.config.json'))).toBe(false)
    expect(existsSync(join(project, '.synapstor'))).toBe(false)
    // 自動で書けたトークンは画面に出さない
    expect(lines.join('\n')).not.toContain(claudeToken)
  })

  it('GitHub Copilot CLI（~/.copilot がある）を見つけて mcp-config.json に書く', async () => {
    const { core, synapstor, code } = server()
    const home = tempDir()
    mkdirSync(join(home, '.copilot'))
    writeFileSync(join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { github: { type: 'http', url: 'https://x' } } }))
    const result = await connectDevice({ url: PUBLIC, code: await code(), agentsDir: null, log: () => undefined, env: fakeEnv(synapstor, home) })
    expect(result.configured.map((c) => c.actor)).toEqual(['agent:synaps.copilot-cli.synaps-laptop'])
    const config = JSON.parse(readFileSync(join(home, '.copilot', 'mcp-config.json'), 'utf8'))
    expect(config.mcpServers.github).toEqual({ type: 'http', url: 'https://x' })
    expect(config.mcpServers.synapstor).toMatchObject({ type: 'http', url: `${PUBLIC}/mcp`, tools: ['*'] })
    expect(authenticateBearer(core, config.mcpServers.synapstor.headers.Authorization)?.principal.actor).toBe('agent:synaps.copilot-cli.synaps-laptop')
  })

  it('自動で書けないクライアントは、トークンと手順を 1 回だけ表示する', async () => {
    const { synapstor, code } = server()
    const env = fakeEnv(synapstor, tempDir())
    const lines: string[] = []
    const result = await connectDevice({ url: PUBLIC, code: await code(), host: 'ci', clients: ['codex', 'antigravity'], agentsDir: null, log: (l) => lines.push(l), env })
    expect(result.configured).toEqual([])
    expect(result.manual.map((m) => m.actor)).toEqual(['agent:synaps.codex.ci', 'agent:synaps.antigravity.ci'])
    const text = lines.join('\n')
    expect(text).toContain('--bearer-token-env-var SYNAPSTOR_TOKEN')
    expect(text.match(/syn_/g)?.length).toBe(2)
  })

  it('Antigravity は設定ファイルがあれば serverUrl で書く', async () => {
    const { synapstor, code } = server()
    const home = tempDir()
    const path = antigravityConfigPath(home)
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
    writeFileSync(path, '{}')
    const result = await connectDevice({ url: PUBLIC, code: await code(), agentsDir: null, log: () => undefined, env: fakeEnv(synapstor, home) })
    expect(result.configured.map((c) => c.client)).toEqual(['antigravity'])
    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers.synapstor.serverUrl).toBe(`${PUBLIC}/mcp`)
  })

  it('クライアントが見つからなければ交換する前に止める（コードを無駄にしない）', async () => {
    const { synapstor, code } = server()
    const issued = await code()
    const env = fakeEnv(synapstor, tempDir())
    await expect(connectDevice({ url: PUBLIC, code: issued, agentsDir: null, log: () => undefined, env })).rejects.toThrow('--client')
    const ok = await connectDevice({ url: PUBLIC, code: issued, clients: ['codex'], agentsDir: null, log: () => undefined, env })
    expect(ok.manual).toHaveLength(1)
  })

  it('設定を書けないクライアントがあっても、残りのトークンを手順として出して続ける', async () => {
    const { synapstor, code } = server()
    const env = fakeEnv(synapstor, tempDir(), ['claude'])
    env.run = async (_command, args) => {
      if (args[1] === 'add') throw new Error('EACCES')
    }
    const settings = join(env.home, '.gemini', 'settings.json')
    mkdirSync(settings, { recursive: true }) // ディレクトリにして書けなくする
    const lines: string[] = []
    const result = await connectDevice({ url: PUBLIC, code: await code(), clients: ['gemini-cli', 'claude-code'], agentsDir: null, log: (l) => lines.push(l), env })
    expect(result.manual.map((m) => m.client)).toEqual(['gemini-cli', 'claude-code'])
    expect(lines.join('\n').match(/syn_/g)?.length).toBe(2)
  })

  it('コードが違えば分かる言葉で止まる', async () => {
    const { synapstor } = server()
    const env = fakeEnv(synapstor, tempDir())
    await expect(connectDevice({ url: PUBLIC, code: 'AAAA-BBBB-CCCC', clients: ['codex'], agentsDir: null, log: () => undefined, env })).rejects.toThrow('期限')
  })
})

describe('つながらないときの案内', () => {
  it('プロキシの 407 は「コードの期限切れ」と言わず、NO_PROXY を案内する', async () => {
    const env = fakeEnv(server().synapstor, tempDir())
    env.fetch = (async () => new Response('<html>Proxy Authentication Required</html>', { status: 407, headers: { 'content-type': 'text/html' } })) as typeof fetch
    const saved = { HTTPS_PROXY: process.env.HTTPS_PROXY, https_proxy: process.env.https_proxy, NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }
    process.env.HTTPS_PROXY = 'http://user:secret@proxy.corp:8080'
    delete process.env.https_proxy
    delete process.env.NO_PROXY
    delete process.env.no_proxy
    try {
      const error = await connectDevice({ url: 'http://127.0.0.1:7777', code: 'AAAA-BBBB-CCCC', clients: ['codex'], agentsDir: null, log: () => undefined, env }).catch((e: Error) => e)
      expect(error).toBeInstanceOf(Error)
      const message = (error as Error).message
      expect(message).toContain('407')
      expect(message).not.toContain('期限')
      expect(message).toContain('NO_PROXY')
      expect(message).toContain('synapstor doctor')
      // プロキシの資格情報は出さない
      expect(message).not.toContain('secret')
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('serve が居なければ ECONNREFUSED と分かる言葉で止まる', async () => {
    const env = fakeEnv(server().synapstor, tempDir())
    env.fetch = (async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7777'), { code: 'ECONNREFUSED' }) })
    }) as typeof fetch
    await expect(connectDevice({ url: 'http://localhost:7777', code: 'AAAA-BBBB-CCCC', clients: ['codex'], agentsDir: null, log: () => undefined, env })).rejects.toThrow(
      /ECONNREFUSED[\s\S]*127\.0\.0\.1/,
    )
  })
})

describe('checkServerUrl', () => {
  it('https とループバックの http は通す。LAN の http は --insecure-http が要る', () => {
    expect(checkServerUrl('https://kb.example.com/some/path', false)).toBe('https://kb.example.com')
    expect(checkServerUrl('http://127.0.0.1:7777', false)).toBe('http://127.0.0.1:7777')
    expect(() => checkServerUrl('http://192.168.1.10:7777', false)).toThrow('--insecure-http')
    expect(checkServerUrl('http://192.168.1.10:7777', true)).toBe('http://192.168.1.10:7777')
    expect(() => checkServerUrl('ftp://x', true)).toThrow()
  })
})

describe('mergeMcpServer', () => {
  it('JSON として読めない設定（コメント入りなど）は書き換えない', () => {
    const dir = tempDir()
    const path = join(dir, 'settings.json')
    writeFileSync(path, '{ // comment\n "a": 1 }')
    const lines: string[] = []
    expect(mergeMcpServer(path, { url: 'x' }, (l) => lines.push(l))).toBe(false)
    expect(readFileSync(path, 'utf8')).toContain('// comment')
    expect(lines[0]).toContain('書き換えませんでした')
  })

  it('無ければ作る', () => {
    const path = join(tempDir(), 'nested', 'mcp.json')
    expect(mergeMcpServer(path, { url: 'x' }, () => undefined)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ mcpServers: { synapstor: { url: 'x' } } })
  })
})

describe('checkExchangeResponse', () => {
  const ok = { mcp_url: `${PUBLIC}/mcp`, host: 'laptop', tokens: [{ client: 'claude-code' as const, actor: 'agent:claude-code.laptop' as const, token: `syn_${'a'.repeat(43)}`, id: 'x' }], revoked: 0 }

  it('つなぎ先の /mcp と、形の正しいトークンだけを受ける', () => {
    expect(checkExchangeResponse(ok, PUBLIC, ['claude-code']).mcp_url).toBe(`${PUBLIC}/mcp`)
  })

  it('別の URL・シェルの文字・頼んでいないクライアントは止める', () => {
    expect(() => checkExchangeResponse({ ...ok, mcp_url: 'https://evil.example/mcp' }, PUBLIC, ['claude-code'])).toThrow('止めました')
    expect(() => checkExchangeResponse({ ...ok, mcp_url: `${PUBLIC}/mcp?x=1&calc` }, PUBLIC, ['claude-code'])).toThrow()
    expect(() => checkExchangeResponse({ ...ok, tokens: [{ ...ok.tokens[0]!, token: 'syn_a"&calc&"aaaaaaaaaaaaaaaa' }] }, PUBLIC, ['claude-code'])).toThrow('tokens')
    expect(() => checkExchangeResponse(ok, PUBLIC, ['gemini-cli'])).toThrow('tokens')
    expect(() => checkExchangeResponse({ ...ok, host: 'Laptop&x' }, PUBLIC, ['claude-code'])).toThrow('host')
  })
})
