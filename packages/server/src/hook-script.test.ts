import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openSynapstorCore, type SynapstorCore } from '@synapstor/core'
import type { ConnectCodeResponse } from '@synapstor/shared'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { issueApiToken } from './auth.js'
import { closeCore, startServer, type RunningServer } from './index.js'

/**
 * synapstor コマンドを入れない端末の軽量フック（assets/synapstor-hook.sh、decisions §29）を、本物の sh・git・curl と
 * 本物の serve で動かす: 配る → コードでつなぐ → クライアントの設定に MCP とフックを書く → フックが作業コピーと
 * セッションを送る → 外す。送る中身（作業コピーの id の作りかた、資格情報を落とした remote）が synapstor hook と同じこと。
 */

const SCRIPT = fileURLToPath(new URL('../assets/synapstor-hook.sh', import.meta.url))
const tools = ['sh', 'git', 'curl', 'python3']
let missing: string[] = []

function findExecutable(tool: string): string | null {
  for (const dir of (process.env.PATH ?? '/usr/bin:/bin').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, tool)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // 次の PATH を探す
    }
  }
  return null
}

function runCmd(cmd: 'git' | '/bin/sh', args: string[], opts: { env?: Record<string, string>; cwd?: string; input?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { env: opts.env, cwd: opts.cwd, timeout: 20_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? ((error as NodeJS.ErrnoException & { code?: number }).code as unknown as number) || 1 : 0, stdout: String(stdout), stderr: String(stderr) }),
    )
    if (opts.input !== undefined) child.stdin?.end(opts.input)
    else child.stdin?.end()
  })
}

const runSh = (args: string[], opts?: { env?: Record<string, string>; cwd?: string; input?: string }) => runCmd('/bin/sh', args, opts)
const runGit = (args: string[], opts?: { env?: Record<string, string>; cwd?: string; input?: string }) => runCmd('git', args, opts)

beforeAll(() => {
  for (const tool of tools) if (!findExecutable(tool)) missing.push(tool)
})

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function setup(publicUrl?: string) {
  const core: SynapstorCore = openSynapstorCore(':memory:', { rateLimit: false })
  const server: RunningServer = await startServer({ humanName: 'synaps', core, port: 0, webDistDir: null, log: () => undefined, ...(publicUrl ? { publicUrl } : {}) })
  cleanups.push(async () => {
    await server.stop()
    closeCore(core)
  })
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'synapstor-hooksh-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  mkdirSync(home)
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: 'C', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', GIT_CONFIG_NOSYSTEM: '1' }
  const humanToken = issueApiToken(core, { actor: 'human:synaps' }).token
  return { core, server, root, home, env, humanToken }
}

describe('軽量フック（synapstor-hook.sh）', () => {
  it('サーバーが配り、コードの応答にコマンドと sha256 を添える', async () => {
    const { server, humanToken } = await setup()
    const res = await fetch(`${server.url}/oauth/connect/hook.sh`)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).toBe(readFileSync(SCRIPT, 'utf8'))
    const sha = createHash('sha256').update(text).digest('hex')
    expect(res.headers.get('x-content-sha256')).toBe(sha)
    const issued = (await (await fetch(`${server.url}/api/connect-codes`, { method: 'POST', headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' }, body: '{}' })).json()) as ConnectCodeResponse
    expect(issued.script_command).toBe(`curl -fsSLo synapstor-hook.sh ${server.url}/oauth/connect/hook.sh && sh synapstor-hook.sh connect ${server.url} --code ${issued.code}`)
    expect(issued.script_sha256).toBe(sha)
  })

  it('つなぐ → フックが作業コピーとセッションを送る → 外す', async (ctx) => {
    if (missing.length > 0) ctx.skip()
    const { core, server, root, home, env, humanToken } = await setup()
    const issued = (await (await fetch(`${server.url}/api/connect-codes`, { method: 'POST', headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' }, body: '{}' })).json()) as ConnectCodeResponse
    // 既存の設定とほかのフックを壊さない
    mkdirSync(join(home, '.gemini'), { recursive: true })
    writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({ theme: 'dark', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }))
    const download = join(root, 'synapstor-hook.sh')
    writeFileSync(download, await (await fetch(`${server.url}/oauth/connect/hook.sh`)).text())

    const connected = await runSh([download, 'connect', server.url, '--code', issued.code, '--client', 'gemini-cli,codex', '--host', 'laptop'], { env, cwd: root })
    expect(connected.code, connected.stderr).toBe(0)
    expect(connected.stdout).toContain('✓ gemini-cli:')
    // Codex はトークンを設定ファイルに置かない作りなので、手順と一緒に 1 回だけ表示する
    expect(connected.stdout).toMatch(/codex mcp add synapstor --url/)

    const self = join(home, '.synapstor', 'synapstor-hook.sh')
    expect(existsSync(self)).toBe(true)
    const conf = join(home, '.synapstor', 'hook-sh.conf')
    expect(statSync(conf).mode & 0o777).toBe(0o600)
    expect(readFileSync(conf, 'utf8')).toMatch(/^token_gemini-cli=syn_/m)

    const gemini = JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'), 'utf8'))
    expect(gemini.theme).toBe('dark')
    expect(gemini.mcpServers.synapstor).toMatchObject({ type: 'http', url: `${server.url}/mcp` })
    const startHooks = gemini.hooks.SessionStart.flatMap((g: { hooks: Array<{ command: string }> }) => g.hooks.map((h) => h.command))
    expect(startHooks).toContain('echo mine')
    const mine = startHooks.find((c: string) => c.includes('synapstor-hook.sh'))
    // synapstor connect が後から入れ替えられるよう、同じ形（"<sh>" "<script>" hook <event> --client <c>）にする
    expect(mine).toMatch(/^"[^"]+" "[^"]*synapstor-hook\.sh" hook start --client gemini-cli$/)
    const codex = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8'))
    expect(codex.hooks.SessionEnd[0].hooks[0]).toMatchObject({ timeout: 3 })

    // 作業コピー: remote に資格情報入りの URL、コミット 1 つ、未コミットの変更 1 つ、AGENTS.md マーカー付き
    const repo = join(root, 'widget')
    mkdirSync(repo)
    writeFileSync(join(repo, 'AGENTS.md'), '<!-- synapstor:start -->\n')
    const git = (...args: string[]) => runGit(['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env })
    await git('init', '-q', '-b', 'feat/x')
    await git('remote', 'add', 'origin', 'https://someone:secret-token@github.com/example/widget.git')
    writeFileSync(join(repo, 'a.txt'), '1\n')
    await git('add', 'a.txt')
    await git('commit', '-q', '-m', 'init')
    writeFileSync(join(repo, 'a.txt'), '2\n')

    // マーカーも許可リストも無い無関係なフォルダでは通信せず静かに 0 で終わる（プライバシー保護）
    const privateRepo = join(root, 'private-sidejob')
    mkdirSync(privateRepo)
    const ignored = await runSh([self, 'hook', 'start', '--client', 'gemini-cli'], { env, input: JSON.stringify({ session_id: 'priv-1', cwd: privateRepo }) })
    expect(ignored).toMatchObject({ code: 0, stdout: '', stderr: '' })
    expect(core.repos.sessions.list({ limit: 10 })).toHaveLength(0)

    const payload = JSON.stringify({ session_id: 'gem-1', cwd: repo })
    const started = await runSh([self, 'hook', 'start', '--client', 'gemini-cli'], { env, input: payload })
    // フックは何も出さない
    expect(started).toMatchObject({ code: 0, stdout: '', stderr: '' })

    const sessions = core.repos.sessions.list({ limit: 10 })
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ actor: 'agent:synaps.gemini-cli.laptop', host: 'laptop', state: 'active', source: 'hook' })
    const salt = readFileSync(join(home, '.synapstor', 'worktree-salt'), 'utf8').trim()
    expect(salt).toMatch(/^[0-9a-f]{64}$/)
    // 作業コピーの id は synapstor hook（git-state.ts の worktreeId）と同じ作りかた
    const clientId = createHash('sha256').update(`${salt}\0${repo}`).digest('hex').slice(0, 32)
    const worktree = core.repos.worktrees.list({ includeGone: true, limit: 10 })[0]!
    expect(worktree).toMatchObject({ repo_key: 'github.com/example/widget', label: 'widget', branch: 'feat/x', dirty: 1, host: 'laptop' })
    expect(sessions[0]!.worktree_id).toBe(worktree.id)
    expect(createHash('sha256').update(`laptop\0${clientId}`).digest('hex').slice(0, 32)).toBe(worktree.id)
    expect(JSON.stringify(core.repos.sessions.list({ limit: 10 }))).not.toContain('secret-token')

    // 1 分以内の生存は送らない。終了で終える
    await runSh([self, 'hook', 'beat', '--client', 'gemini-cli'], { env, input: payload })
    const ended = await runSh([self, 'hook', 'end', '--client', 'gemini-cli'], { env, input: payload })
    expect(ended.code).toBe(0)
    expect(core.repos.sessions.list({ limit: 10 })[0]!.state).toBe('ended')

    // 外す: 自分のフックだけ消し、ほかの設定・フックは残す
    const removed = await runSh([self, 'remove'], { env })
    expect(removed.code).toBe(0)
    const after = JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'), 'utf8'))
    expect(after.theme).toBe('dark')
    expect(JSON.stringify(after.hooks)).not.toContain('synapstor-hook.sh')
    expect(JSON.stringify(after.hooks)).toContain('echo mine')
    expect(existsSync(conf)).toBe(false)
  })

  it('トークンを断られたら送るのをやめる。フックは失敗しても 0 で何も出さない', async (ctx) => {
    if (missing.length > 0) ctx.skip()
    const { server, root, home, env } = await setup()
    const dir = join(home, '.synapstor')
    mkdirSync(dir, { recursive: true })
    const workDir = join(root, 'opted-in-work')
    mkdirSync(workDir, { recursive: true })
    const self = join(dir, 'synapstor-hook.sh')
    writeFileSync(self, readFileSync(SCRIPT, 'utf8'))
    chmodSync(self, 0o700)
    writeFileSync(join(dir, 'hook-sh.conf'), `mcp_url=${server.url}/mcp\ntoken_codex=syn_revokedrevokedrevoked\nallowed_path=${workDir}\n`)
    const res = await runSh([self, 'hook', 'start', '--client', 'codex'], { env, input: JSON.stringify({ session_id: 'c1', cwd: workDir }) })
    expect(res).toMatchObject({ code: 0, stdout: '', stderr: '' })
    expect(existsSync(join(dir, 'hook-sh.disabled.codex'))).toBe(true)
    // 引数の誤り・未接続のクライアントでも静かに 0
    expect(await runSh([self, 'hook', 'start', '--client', 'nope'], { env })).toMatchObject({ code: 0, stdout: '' })
    expect(await runSh([self, 'hook', 'start', '--client', 'gemini-cli'], { env, input: '{}' })).toMatchObject({ code: 0, stdout: '' })
  })

  it('python3 も node も無ければ設定を書かずに手順を出し、応答の mcp_url が違えば止める', async (ctx) => {
    if (missing.length > 0) ctx.skip()
    const { server, root, env, humanToken } = await setup()
    // sh・git・curl とその周りの道具だけを置いた PATH
    const bin = join(root, 'bin')
    mkdirSync(bin)
    for (const tool of ['sh', 'git', 'curl', 'sed', 'grep', 'tr', 'cut', 'head', 'tail', 'cat', 'cp', 'mv', 'rm', 'mkdir', 'chmod', 'dirname', 'basename', 'hostname', 'sha256sum', 'od', 'date', 'find', 'timeout']) {
      const found = findExecutable(tool)
      if (found) symlinkSync(found, join(bin, tool))
    }
    const issued = (await (await fetch(`${server.url}/api/connect-codes`, { method: 'POST', headers: { authorization: `Bearer ${humanToken}`, 'content-type': 'application/json' }, body: '{}' })).json()) as ConnectCodeResponse
    const res = await runSh([SCRIPT, 'connect', server.url, '--code', issued.code, '--client', 'claude-code', '--host', 'laptop'], { env: { ...env, PATH: bin } })
    expect(res.code, res.stderr).toBe(0)
    expect(res.stdout).toContain('python3 も node も無いため')
    expect(res.stdout).toMatch(/start: "[^"]+" "[^"]+synapstor-hook\.sh" hook start --client claude-code/)

    // サーバーが別の URL の /mcp を返したら（公開 URL と違う URL でつないだ）止める
    const behindProxy = await setup('https://kb.example.com')
    const other = (await (await fetch(`${behindProxy.server.url}/api/connect-codes`, { method: 'POST', headers: { authorization: `Bearer ${behindProxy.humanToken}`, 'content-type': 'application/json' }, body: '{}' })).json()) as ConnectCodeResponse
    const wrong = await runSh([SCRIPT, 'connect', behindProxy.server.url, '--code', other.code, '--client', 'codex', '--host', 'laptop'], { env })
    expect(wrong.code).not.toBe(0)
    expect(wrong.stderr).toMatch(/違うため止めました/)
  })
})
