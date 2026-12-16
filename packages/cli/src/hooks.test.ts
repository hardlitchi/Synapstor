import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore, type SynapstorCore } from '@synapstor/core'
import { createApp, issueApiToken, type SynapstorApp } from '@synapstor/server'
import type { ConnectClient, ConnectCodeResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { connectDevice } from './connect.js'
import { allowHookTarget, hookCommand, hookConfigPath, hookStorePath, installHooks, isSynapstorHookCommand, readHookStore, removeHooks, runHook, saveHookTokens, type HookRunEnv } from './hooks.js'
import { AGENTS_MARKER_START } from './snippets.js'

/**
 * フック: connect が各クライアントの設定にフックを登録し、フックから呼ばれた `synapstor hook` が
 * 本物の /mcp に report_status を送って、セッションの開始・生存・終了とプロジェクトの紐付けが残ることを確かめる。
 */

const PUBLIC = 'https://kb.example.com'
const LAUNCHER = ['/usr/bin/node', '/opt/synapstor/dist/bin.js']
const dirs: string[] = []
const closers: Array<() => void> = []
afterEach(() => {
  while (closers.length > 0) closers.pop()!()
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-hooks-'))
  dirs.push(dir)
  return dir
}

function server(): { core: SynapstorCore; synapstor: SynapstorApp; doFetch: typeof fetch } {
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null, publicUrl: PUBLIC } })
  closers.push(() => synapstor.close())
  const doFetch = ((input: string | URL | Request, init?: RequestInit) => synapstor.app.request(String(input), init)) as typeof fetch
  return { core, synapstor, doFetch }
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

describe('フックの登録', () => {
  it('Claude Code: ほかのフック・設定を残し、自分の分だけを足す。登録し直しても増えない', () => {
    const home = tempDir()
    const path = hookConfigPath('claude-code', { home })
    mkdirSync(join(home, '.claude'))
    const otherHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }
    writeFileSync(path, JSON.stringify({ model: 'opus', hooks: { PreToolUse: [otherHook], Stop: [{ hooks: [{ type: 'command', command: 'notify-send done' }] }] } }))

    expect(installHooks('claude-code', { home, launcher: LAUNCHER }, () => undefined)).toBe(path)
    expect(installHooks('claude-code', { home, launcher: LAUNCHER }, () => undefined)).toBe(path)
    const config = readJson(path)
    expect(config.model).toBe('opus')
    expect(config.hooks.PreToolUse).toEqual([otherHook])
    expect(config.hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: '"/usr/bin/node" "/opt/synapstor/dist/bin.js" hook start --client claude-code', timeout: 10 }] }])
    // 他人の Stop は残り、自分の Stop が 1 つだけ足される
    expect(config.hooks.Stop).toHaveLength(2)
    expect(config.hooks.Stop[0].hooks[0].command).toBe('notify-send done')
    expect(config.hooks.SessionEnd[0].hooks[0].command).toMatch(/hook end --client claude-code$/)

    expect(removeHooks('claude-code', { home }, () => undefined)).toBe(path)
    const after = readJson(path)
    expect(after.hooks).toEqual({ PreToolUse: [otherHook], Stop: [{ hooks: [{ type: 'command', command: 'notify-send done' }] }] })
    expect(removeHooks('claude-code', { home }, () => undefined)).toBeNull()
  })

  it('Gemini CLI はミリ秒、Codex は秒（SessionEnd は 3 秒まで）', () => {
    const home = tempDir()
    installHooks('gemini-cli', { home, launcher: LAUNCHER }, () => undefined)
    const gemini = readJson(hookConfigPath('gemini-cli', { home }))
    expect(Object.keys(gemini.hooks)).toEqual(['SessionStart', 'BeforeAgent', 'AfterAgent', 'SessionEnd'])
    expect(gemini.hooks.SessionStart[0].hooks[0]).toMatchObject({ type: 'command', name: 'synapstor', timeout: 10_000 })

    installHooks('codex', { home, launcher: LAUNCHER }, () => undefined)
    const codex = readJson(hookConfigPath('codex', { home }))
    expect(Object.keys(codex.hooks)).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'])
    expect(codex.hooks.SessionEnd[0].hooks[0].timeout).toBe(3)
  })

  it('Copilot CLI は ~/.copilot/hooks/synapstor.json を自分のファイルとして置く（COPILOT_HOME を見る）', () => {
    const home = tempDir()
    const copilotHome = join(home, 'custom-copilot')
    const path = installHooks('copilot-cli', { home, launcher: LAUNCHER, copilotHome }, () => undefined)
    expect(path).toBe(join(copilotHome, 'hooks', 'synapstor.json'))
    const config = readJson(path!)
    expect(config.version).toBe(1)
    expect(Object.keys(config.hooks)).toEqual(['sessionStart', 'userPromptSubmitted', 'sessionEnd'])
    expect(config.hooks.sessionStart[0]).toMatchObject({ type: 'command', timeoutSec: 10 })
    expect(config.hooks.sessionStart[0].powershell).toBe('& "/usr/bin/node" "/opt/synapstor/dist/bin.js" hook start --client copilot-cli')
    expect(removeHooks('copilot-cli', { home, copilotHome }, () => undefined)).toBe(path)
    expect(existsSync(path!)).toBe(false)
  })

  it('Antigravity は最上位にフックの名前を置き、ほかのフックを残す', () => {
    const home = tempDir()
    const path = hookConfigPath('antigravity', { home })
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
    writeFileSync(path, JSON.stringify({ guard: { PreToolUse: [{ matcher: 'run_command', hooks: [{ command: '/x.sh' }] }] } }))
    installHooks('antigravity', { home, launcher: LAUNCHER }, () => undefined)
    const config = readJson(path)
    expect(config.guard).toBeDefined()
    expect(Object.keys(config.synapstor)).toEqual(['SessionStart', 'PreInvocation', 'Stop'])
    expect(config.synapstor.SessionStart).toEqual([{ type: 'command', command: '"/usr/bin/node" "/opt/synapstor/dist/bin.js" hook start --client antigravity', timeout: 10 }])
    removeHooks('antigravity', { home }, () => undefined)
    expect(Object.keys(readJson(path))).toEqual(['guard'])
  })

  it('シェルが解釈する文字を含むパスはコマンドにしない', () => {
    expect(() => hookCommand(['/usr/bin/node', '/opt/$(rm -rf ~)/bin.js'], 'start', 'codex')).toThrow()
    expect(() => hookCommand(['C:\\Program Files\\nodejs\\node.exe', 'C:\\a"&calc&"\\bin.js'], 'start', 'codex')).toThrow()
    expect(hookCommand(['C:\\Program Files\\nodejs\\node.exe', 'C:\\npm\\synapstor\\bin.js'], 'end', 'codex')).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\npm\\synapstor\\bin.js" hook end --client codex',
    )
    expect(isSynapstorHookCommand('"/n" "/b.js" hook beat --client gemini-cli')).toBe(true)
    expect(isSynapstorHookCommand('my-tool hook start')).toBe(false)
  })
})

describe('synapstor hook', () => {
  function hookEnv(doFetch: typeof fetch, home: string, opts: { remote?: string | null; cwd?: string; optedIn?: boolean } = {}): HookRunEnv & { advance: (ms: number) => void } {
    let now = Date.parse('2026-10-30T00:00:00Z')
    return {
      home,
      fetch: doFetch,
      now: () => now,
      cwd: () => opts.cwd ?? '/work/synapstor',
      env: {},
      gitRemote: async () => (opts.remote === undefined ? 'https://synaps:ghp_secret@github.com/hardlitchi/Synapstor.git' : opts.remote),
      hasAgentsMarker: () => opts.optedIn ?? true,
      advance: (ms) => {
        now += ms
      },
    }
  }

  function connectToken(core: SynapstorCore, home: string, client: ConnectClient = 'claude-code'): void {
    const issued = issueApiToken(core, { actor: `agent:${client}.laptop`, host: 'laptop' })
    saveHookTokens(home, `${PUBLIC}/mcp`, [{ client, token: issued.token, actor: `agent:${client}.laptop` }])
  }

  it('開始でセッションができて repos の合う project に付き、生存は間隔を空けて送り、終了で閉じる', async () => {
    const { core, doFetch } = server()
    const home = tempDir()
    connectToken(core, home)
    const env = hookEnv(doFetch, home)
    const mine = core.createNode(
      { actor: 'human:synaps', role: 'human' },
      { path: '/projects/synapstor', kind: 'project', tldr: 'synapstor', repos: ['git@github.com:hardlitchi/Synapstor.git'], body: '# synapstor\n' },
    )
    const payload = JSON.stringify({ session_id: 'cc-1', cwd: '/work/synapstor', hook_event_name: 'SessionStart', source: 'startup' })

    expect(await runHook('start', 'claude-code', payload, env)).toBe('started')
    let [session] = core.repos.sessions.list({ limit: 10 })
    expect(session).toMatchObject({ actor: 'agent:claude-code.laptop', host: 'laptop', source: 'hook', state: 'active', title: 'synapstor' })
    // remote の資格情報は送らない（https の remote でも、ssh で書いた repos に寄る）
    expect(session!.project_ref).toBe(mine.node.id)
    expect(JSON.stringify(core.repos.sessions.listEvents(session!.id, 10))).not.toContain('ghp_secret')

    const prompt = JSON.stringify({ session_id: 'cc-1', cwd: '/work/synapstor', prompt: '秘密の話' })
    expect(await runHook('beat', 'claude-code', prompt, env)).toBe('throttled')
    env.advance(61_000)
    expect(await runHook('beat', 'claude-code', prompt, env)).toBe('beat')
    const events = core.repos.sessions.listEvents(session!.id, 10)
    // 発言の中身は送らない
    expect(JSON.stringify(events)).not.toContain('秘密')

    expect(await runHook('end', 'claude-code', JSON.stringify({ session_id: 'cc-1', reason: 'exit' }), env)).toBe('ended')
    ;[session] = core.repos.sessions.list({ limit: 10 })
    expect(session!.state).toBe('ended')
    expect(await runHook('end', 'claude-code', JSON.stringify({ session_id: 'cc-1' }), env)).toBe('no-session')
  })

  it('作業コピーの git の状態を開始と生存に添え、読めなくても報告は送る', async () => {
    const { core, doFetch } = server()
    const home = tempDir()
    connectToken(core, home)
    let dirty = 2
    const env: HookRunEnv & { advance: (ms: number) => void } = {
      ...hookEnv(doFetch, home),
      gitState: async () => ({ worktree_id: 'c'.repeat(32), worktree_label: 'synapstor', git_branch: 'feat/x', git_ahead: 1, git_dirty: dirty }),
    }
    const payload = JSON.stringify({ session_id: 'cc-g', cwd: '/work/synapstor' })
    expect(await runHook('start', 'claude-code', payload, env)).toBe('started')
    let [worktree] = core.repos.worktrees.list({ includeGone: false, limit: 10 })
    expect(worktree).toMatchObject({ host: 'laptop', label: 'synapstor', branch: 'feat/x', ahead: 1, dirty: 2, repo_key: 'github.com/hardlitchi/synapstor' })
    expect(core.repos.sessions.list({ limit: 10 })[0]!.worktree_id).toBe(worktree!.id)

    dirty = 0
    env.advance(61_000)
    expect(await runHook('beat', 'claude-code', payload, env)).toBe('beat')
    ;[worktree] = core.repos.worktrees.list({ includeGone: false, limit: 10 })
    expect(worktree!.dirty).toBe(0)
    // remote から取った repo_key は、remote を送らない生存でも残る
    expect(worktree!.repo_key).toBe('github.com/hardlitchi/synapstor')

    const broken = { ...env, gitState: async () => Promise.reject(new Error('git missing')) }
    env.advance(61_000)
    expect(await runHook('beat', 'claude-code', payload, broken)).toBe('beat')
  })

  it('サーバーが終えたセッションに生存を送ったら、新しく始め直す', async () => {
    const { core, doFetch } = server()
    const home = tempDir()
    connectToken(core, home, 'gemini-cli')
    const env = hookEnv(doFetch, home, { remote: null })
    await runHook('start', 'gemini-cli', JSON.stringify({ session_id: 'g-1', cwd: '/tmp/scratch' }), env)
    const [first] = core.repos.sessions.list({ limit: 10 })
    // git の外の作業はプロジェクトに結び付けない
    expect(first!.project_ref).toBeNull()
    core.reportStatus({ actor: 'agent:gemini-cli.laptop', role: 'agent' }, { target: 'session', action: 'end', session_id: first!.id })
    env.advance(61_000)
    expect(await runHook('beat', 'gemini-cli', JSON.stringify({ session_id: 'g-1', cwd: '/tmp/scratch' }), env)).toBe('started')
    expect(core.repos.sessions.list({ state: 'active', limit: 10 })).toHaveLength(1)
  })

  it('通信の失敗では始め直さない。トークンを断られたら connect し直すまで送らない', async () => {
    const { core, doFetch } = server()
    const home = tempDir()
    connectToken(core, home)
    let mode: 'ok' | 'down' = 'ok'
    let calls = 0
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      calls++
      if (mode === 'down') return new Response('<html>502</html>', { status: 502 })
      return doFetch(input, init)
    }) as typeof fetch
    const env = hookEnv(flaky, home, { remote: null })
    const payload = JSON.stringify({ session_id: 'cc-9', cwd: '/w' })
    await runHook('start', 'claude-code', payload, env)
    mode = 'down'
    env.advance(61_000)
    expect(await runHook('beat', 'claude-code', payload, env)).toBe('failed')
    mode = 'ok'
    expect(await runHook('beat', 'claude-code', payload, env)).toBe('beat')
    expect(core.repos.sessions.list({ limit: 10 })).toHaveLength(1)

    // トークンを取り消す → 1 回だけ断られ、あとは送らない
    for (const t of core.repos.tokens.list()) core.repos.tokens.revoke(t.id, new Date().toISOString())
    env.advance(61_000)
    expect(await runHook('beat', 'claude-code', payload, env)).toBe('auth')
    const before = calls
    env.advance(61_000)
    expect(await runHook('beat', 'claude-code', payload, env)).toBe('disabled')
    expect(calls).toBe(before)
    // connect で新しいトークンを書けば戻る
    connectToken(core, home)
    expect(await runHook('beat', 'claude-code', payload, env)).not.toBe('disabled')
  })

  it('途中のプロキシや Host の許可リストの 403 では、フックを止めない（serve がトークンを断ったときだけ止める）', async () => {
    const { core, doFetch } = server()
    const home = tempDir()
    connectToken(core, home)
    let mode: 'proxy' | 'host' | 'ok' = 'proxy'
    const env = hookEnv(
      (async (input: string | URL | Request, init?: RequestInit) => {
        if (mode === 'proxy') return new Response('<!DOCTYPE html><title>Access denied by proxy</title>', { status: 403, headers: { 'content-type': 'text/html' } })
        if (mode === 'host') {
          return Response.json({ error: { code: 'FORBIDDEN', message: 'このホスト名からの接続は許可されていません', hint: 'Add the host name to server.allowedHosts in synapstor.config.json (or pass --allow-host to `synapstor serve`).' } }, { status: 403 })
        }
        return doFetch(input, init)
      }) as typeof fetch,
      home,
      { remote: null },
    )
    const payload = JSON.stringify({ session_id: 'cc-p', cwd: '/w' })
    expect(await runHook('start', 'claude-code', payload, env)).toBe('failed')
    mode = 'host'
    expect(await runHook('start', 'claude-code', payload, env)).toBe('failed')
    expect(readHookStore(home)!.clients['claude-code']!.disabled).toBeUndefined()
    mode = 'ok'
    expect(await runHook('start', 'claude-code', payload, env)).toBe('started')
  })

  it('Antigravity（conversationId・workspacePaths）と Copilot CLI（sessionId）の形も読む', async () => {
    const { core, doFetch } = server()
    const home = tempDir()
    connectToken(core, home, 'antigravity')
    connectToken(core, home, 'copilot-cli')
    const env = hookEnv(doFetch, home, { remote: 'git@gitlab.example.com:team/sub/Tool.git' })
    expect(await runHook('start', 'antigravity', JSON.stringify({ conversationId: 'a-1', workspacePaths: ['/w/tool'] }), env)).toBe('started')
    expect(await runHook('start', 'copilot-cli', JSON.stringify({ sessionId: 'c-1', cwd: '/w/tool', source: 'new', timestamp: 1 }), env)).toBe('started')
    const sessions = core.repos.sessions.list({ limit: 10 })
    expect(sessions).toHaveLength(2)
    // 当たる project が無ければ、フックからは project を作らずに（エラーにもせずに）始める
    expect(sessions.map((s) => s.project_ref)).toEqual([null, null])
    expect(core.repos.nodes.listByKind('project', ['draft', 'active'])).toEqual([])
  })

  it('つないでいない・壊れた入力・つながらないサーバーでも、例外を出さずに終わる', async () => {
    const home = tempDir()
    const failing = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch
    expect(await runHook('start', 'codex', '{}', hookEnvFor(failing, home))).toBe('not-connected')
    saveHookTokens(home, `${PUBLIC}/mcp`, [{ client: 'codex', token: `syn_${'a'.repeat(43)}`, actor: 'agent:codex.laptop' }])
    expect(await runHook('start', 'codex', 'not json', hookEnvFor(failing, home))).toBe('failed')
    if (process.platform !== 'win32') expect(statSync(hookStorePath(home)).mode & 0o777).toBe(0o600)

    function hookEnvFor(doFetch: typeof fetch, h: string): HookRunEnv {
      return { home: h, fetch: doFetch, now: () => 0, cwd: () => '/w', env: {}, gitRemote: async () => null, hasAgentsMarker: () => true }
    }
  })

  it('オプトイン送信ゲート: AGENTS.md マーカーも許可リストも無いフォルダでは通信ゼロで終わる', async () => {
    const { core, doFetch } = server()
    const home = tempDir()
    const repo = tempDir()
    const sub = join(repo, 'packages', 'sub')
    mkdirSync(sub, { recursive: true })
    connectToken(core, home)

    let calls = 0
    const spyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls++
      return doFetch(input, init)
    }) as typeof fetch

    const plainEnv: HookRunEnv = { home, fetch: spyFetch, now: () => 0, cwd: () => sub, env: {}, gitRemote: async () => 'git@github.com:org/private-sidejob.git' }
    expect(await runHook('start', 'claude-code', JSON.stringify({ session_id: 'p1', cwd: sub }), plainEnv)).toBe('opted-out')
    expect(calls).toBe(0)
    expect(core.repos.sessions.list({ limit: 10 })).toHaveLength(0)

    // 1. 親ディレクトリの AGENTS.md にマーカーがあれば送信する
    writeFileSync(join(repo, 'AGENTS.md'), `# AGENTS\n${AGENTS_MARKER_START}\n`)
    expect(await runHook('start', 'claude-code', JSON.stringify({ session_id: 'p2', cwd: sub }), plainEnv)).toBe('started')
    expect(calls).toBe(1)

    // 2. AGENTS.md が無くても connect.json の allowed_paths にあれば送信する
    const otherDir = tempDir()
    expect(await runHook('start', 'claude-code', JSON.stringify({ session_id: 'p3', cwd: otherDir }), { ...plainEnv, cwd: () => otherDir })).toBe('opted-out')
    allowHookTarget(home, { path: otherDir })
    expect(await runHook('start', 'claude-code', JSON.stringify({ session_id: 'p3', cwd: otherDir }), { ...plainEnv, cwd: () => otherDir })).toBe('started')

    // 3. allowed_repos に一致するリポジトリも送信する
    const repoOnlyDir = tempDir()
    allowHookTarget(home, { repo: 'https://github.com/org/allowed-repo.git' })
    const repoEnv: HookRunEnv = {
      home,
      fetch: spyFetch,
      now: () => 0,
      cwd: () => repoOnlyDir,
      env: {},
      gitRemote: async () => 'git@github.com:org/allowed-repo.git',
    }
    expect(await runHook('start', 'claude-code', JSON.stringify({ session_id: 'p4', cwd: repoOnlyDir }), repoEnv)).toBe('started')
  })
})

describe('connect とフック', () => {
  it('connect がフックを登録し、フックが同じトークンで報告できる。--no-hooks なら登録しない', async () => {
    const { core, synapstor, doFetch } = server()
    const humanToken = issueApiToken(core, { actor: 'human:synaps' }).token
    const code = async () =>
      (
        (await (
          await synapstor.app.request('http://127.0.0.1:7777/api/connect-codes', {
            method: 'POST',
            headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' },
            body: '{}',
          })
        ).json()) as ConnectCodeResponse
      ).code
    const home = tempDir()
    const env = { home, which: () => false, run: async () => undefined, fetch: doFetch, hostname: () => 'laptop', launcher: LAUNCHER }
    const lines: string[] = []
    const result = await connectDevice({ url: PUBLIC, code: await code(), clients: ['codex'], agentsDir: null, log: (l) => lines.push(l), env })
    expect(result.hooks.map((h) => h.client)).toEqual(['codex'])
    expect(lines.join('\n')).toContain('/hooks')
    expect(readJson(hookStorePath(home)).clients.codex.actor).toBe('agent:synaps.codex.laptop')

    const repoDir = tempDir()
    writeFileSync(join(repoDir, 'AGENTS.md'), `${AGENTS_MARKER_START}\n`)
    const run: HookRunEnv = { home, fetch: doFetch, now: () => 0, cwd: () => repoDir, env: {}, gitRemote: async () => null }
    expect(await runHook('start', 'codex', JSON.stringify({ session_id: 'x', cwd: repoDir }), run)).toBe('started')
    expect(core.repos.sessions.list({ limit: 5 })[0]).toMatchObject({ actor: 'agent:synaps.codex.laptop', source: 'hook' })

    const home2 = tempDir()
    const quiet = await connectDevice({ url: PUBLIC, code: await code(), clients: ['codex'], agentsDir: null, hooks: false, log: () => undefined, env: { ...env, home: home2 } })
    expect(quiet.hooks).toEqual([])
    expect(existsSync(hookStorePath(home2))).toBe(false)
  })
})
