import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import { authenticateBearer, closeCore, issueApiToken, startServer } from '@synapstor/server'
import { afterEach, describe, expect, it } from 'vitest'
import { backupProject, verifyBackup, checkPendingMigrations, createToken, exportMirror, initProject, listTokens, migrateDatabase, renderTerminalQr, requestLoginUrl, revokeToken } from './commands.js'
import { runCli } from './main.js'
import { AGENTS_MARKER_START, AGENTS_REFERENCE_LINE } from './snippets.js'
import { displayUrl, loadProjectConfig, localUrl } from './project.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-cli-'))
  dirs.push(dir)
  return dir
}

describe('synapstor init', () => {
  it('設定・DB・人のトークン・AGENTS.md を作り、CLAUDE.md から参照させる', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'CLAUDE.md'), '# CLAUDE.md\n\nproject rules\n')
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n')
    const lines: string[] = []
    const result = initProject({ dir, humanName: 'synaps', log: (line) => lines.push(line) })

    expect(result.createdConfig).toBe(true)
    const config = JSON.parse(readFileSync(join(dir, 'synapstor.config.json'), 'utf8'))
    expect(config).toMatchObject({ humanName: 'synaps', db: '.synapstor/synapstor.db', server: { host: '127.0.0.1', port: 7777 }, plugins: [] })
    expect(existsSync(join(dir, '.synapstor', 'synapstor.db'))).toBe(true)
    expect(result.humanToken).toMatch(/^syn_/)
    expect(lines.join('\n')).toContain(result.humanToken!)
    expect(lines.join('\n')).toContain('claude mcp add')
    expect(lines.join('\n')).toContain('mcpServers')

    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain(AGENTS_MARKER_START)
    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toContain(AGENTS_REFERENCE_LINE)
    expect(result.linked).toEqual(['CLAUDE.md'])
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.synapstor/')

    // 発行したトークンで serve の認証が通る
    const core = openSynapstorCore(result.config.dbPath)
    try {
      expect(authenticateBearer(core, `Bearer ${result.humanToken}`)?.principal).toEqual({
        actor: 'human:synaps',
        role: 'human',
        sponsor: 'human:synaps',
        isOwner: true,
      })
    } finally {
      closeCore(core)
    }
  })

  it('2 回目は設定を上書きせず、トークンも AGENTS.md の節も増やさない', () => {
    const dir = tempDir()
    const first = initProject({ dir, humanName: 'synaps' })
    const second = initProject({ dir, humanName: 'other' })
    expect(second.createdConfig).toBe(false)
    expect(second.config.humanName).toBe('synaps')
    expect(second.humanToken).toBeNull()
    expect(second.agentsMd).toBe('unchanged')
    expect(listTokens(first.config)).toHaveLength(1)
    expect(migrateDatabase(first.config)).toEqual([])
  })

  it('使えない名前は断る', () => {
    expect(() => initProject({ dir: tempDir(), humanName: 'Not OK' })).toThrow(/--name/)
  })
})

describe('synapstor token', () => {
  it('create → list → revoke', () => {
    const dir = tempDir()
    const { config } = initProject({ dir, humanName: 'synaps' })
    const { token, record } = createToken(config, { actor: 'agent:gemini-cli', label: 'laptop' })
    expect(record).toMatchObject({ actor: 'agent:gemini-cli', role: 'agent', label: 'laptop' })

    const core = openSynapstorCore(config.dbPath)
    try {
      expect(authenticateBearer(core, `Bearer ${token}`)?.principal.actor).toBe('agent:gemini-cli')
    } finally {
      closeCore(core)
    }

    expect(listTokens(config).map((t) => t.actor)).toEqual(['human:synaps', 'agent:gemini-cli'])
    expect(revokeToken(config, record.id)).toBe(true)
    expect(revokeToken(config, record.id)).toBe(false)
    expect(listTokens(config).find((t) => t.id === record.id)?.revoked_at).not.toBeNull()
  })

  it('actor の形が違えば断る', () => {
    const { config } = initProject({ dir: tempDir(), humanName: 'synaps' })
    expect(() => createToken(config, { actor: 'gemini' })).toThrow(/--actor/)
  })

  it('runCli 経由（--config 指定）でも発行できる', async () => {
    const dir = tempDir()
    initProject({ dir, humanName: 'synaps' })
    const out: string[] = []
    const err: string[] = []
    const code = await runCli(['token', 'create', '--actor', 'agent:claude-code', '--config', join(dir, 'synapstor.config.json')], {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    })
    expect(err).toEqual([])
    expect(code).toBe(0)
    expect(out.join('\n')).toMatch(/syn_[A-Za-z0-9_-]{20,}/)

    const bad = await runCli(['token', 'create', '--config', join(dir, 'synapstor.config.json')], { out: () => {}, err: (line) => err.push(line) })
    expect(bad).toBe(1)
    expect(err.join('\n')).toContain('--actor')
  })
})

describe('synapstor export', () => {
  it('ミラーを書き出す', () => {
    const dir = tempDir()
    const { config } = initProject({ dir, humanName: 'synaps' })
    const core = openSynapstorCore(config.dbPath)
    try {
      core.createNode({ actor: 'human:synaps', role: 'human' }, { path: '/notes/hello', kind: 'memory', tldr: 'あいさつ', body: '# Hello\n' })
    } finally {
      closeCore(core)
    }
    const report = exportMirror(config, { full: true })
    expect(report.written).toHaveLength(1)
    expect(readFileSync(join(dir, 'mirror', 'notes', 'hello.md'), 'utf8')).toContain('# Hello')
    expect(exportMirror(config).written).toHaveLength(0)
  })
})

describe('synapstor mcp', () => {
  it('SYNAPSTOR_TOKEN が無ければ stderr に案内して 1', async () => {
    const saved = process.env.SYNAPSTOR_TOKEN
    delete process.env.SYNAPSTOR_TOKEN
    try {
      const out: string[] = []
      const err: string[] = []
      const code = await runCli(['mcp', '--url', 'http://127.0.0.1:7777'], { out: (l) => out.push(l), err: (l) => err.push(l) })
      expect(code).toBe(1)
      expect(out).toEqual([])
      expect(err.join('\n')).toContain('SYNAPSTOR_TOKEN')
      expect(err.join('\n')).toContain('$env:SYNAPSTOR_TOKEN')
    } finally {
      if (saved !== undefined) process.env.SYNAPSTOR_TOKEN = saved
    }
  })
})

describe('synapstor login-url', () => {
  it('トークンが無ければ、PowerShell の入れかたと読めなかったトークンファイルを案内して 1', async () => {
    const saved = { ...process.env }
    try {
      delete process.env.SYNAPSTOR_TOKEN
      process.env.SYNAPSTOR_TOKEN_FILE = join(tempDir(), 'missing-token')
      const err: string[] = []
      const code = await runCli(['login-url', '--url', 'http://127.0.0.1:7777'], { out: (l) => err.push(l), err: (l) => err.push(l) })
      expect(code).toBe(1)
      const text = err.join('\n')
      expect(text).toContain('$env:SYNAPSTOR_TOKEN = ')
      expect(text).toContain('missing-token')
    } finally {
      process.env = saved
    }
  })

  it('人のトークンなら動いている serve から新しいログイン URL をもらえ、エージェントのトークンでは断られる', async () => {
    const core = openSynapstorCore(':memory:', { rateLimit: false })
    const running = await startServer({ humanName: 'synaps', core, port: 0, webDistDir: null, log: () => undefined })
    try {
      const human = issueApiToken(core, { actor: 'human:synaps' }).token
      const agent = issueApiToken(core, { actor: 'agent:claude-code' }).token
      const issued = await requestLoginUrl({ url: running.url, token: human })
      expect(issued.login_url).toMatch(new RegExp(`^${running.url}/login\\?ticket=`))
      // もらった URL で実際にログインできる（1 回だけ）
      const first = await fetch(issued.login_url, { redirect: 'manual' })
      expect(first.status).toBe(302)
      expect(first.headers.get('set-cookie')).toContain('synapstor_session=')
      expect((await fetch(issued.login_url, { redirect: 'manual' })).status).toBe(401)

      await expect(requestLoginUrl({ url: running.url, token: agent })).rejects.toThrow(/人だけ/)
      await expect(requestLoginUrl({ url: running.url, token: 'syn_bogus' })).rejects.toThrow(/トークンが無効/)
    } finally {
      await running.stop()
      closeCore(core)
    }
  })

  it('login-url --qr は URL の行に加えて、端末向けの QR コード（半角ブロック）を出す', async () => {
    const dir = tempDir()
    const tokenFile = join(dir, '.human-token')
    const { config } = initProject({ dir, humanName: 'synaps', port: 0, tokenFile })
    const running = await startServer({ ...config, port: 0, webDistDir: null, log: () => undefined })
    const saved = { ...process.env }
    try {
      delete process.env.SYNAPSTOR_TOKEN
      delete process.env.SYNAPSTOR_PUBLIC_URL
      process.env.SYNAPSTOR_TOKEN_FILE = tokenFile
      const out: string[] = []
      const code = await runCli(['login-url', '--qr', '--url', running.url, '--config', join(dir, 'synapstor.config.json')], { out: (l) => out.push(l), err: (l) => out.push(l) })
      expect(code).toBe(0)
      const text = out.join('\n')
      const url = new RegExp(`${running.url}/login\\?ticket=[A-Za-z0-9_-]+`).exec(text)?.[0]
      expect(url).toBeTruthy()
      // URL の行はそのまま残る
      expect(out).toContain(`  ${url}`)
      // QR は上下 2 マスを 1 文字に詰めたブロック文字で、20 行ほどの正方形になる
      expect(text).toMatch(/[▀▄█]/)
      const qrLines = out.filter((line) => /[▀▄█]/.test(line)).flatMap((line) => line.split('\n')).filter((line) => /[▀▄█]/.test(line))
      expect(qrLines.length).toBeGreaterThan(10)
      // QR だけを出すのではなく、出した URL と同じものを符号化している（読み直しは重いので、同じ入力で組んだものと比べる）
      expect(text).toContain(await renderTerminalQr(url!))
    } finally {
      process.env = saved
      await running.stop()
    }
  })

  it('serve が動いていなければ案内する', async () => {
    await expect(requestLoginUrl({ url: 'http://127.0.0.1:9', token: 'syn_x' })).rejects.toThrow(/synapstor serve/)
  })
})

describe('コンテナ向け（docs/guide/docker.md）', () => {
  it('init --token-file は人のトークンを表示せず 0600 のファイルに書く', () => {
    const dir = tempDir()
    const lines: string[] = []
    const tokenFile = join(dir, '.human-token')
    const result = initProject({ dir, humanName: 'synaps', tokenFile, log: (line) => lines.push(line) })
    const token = readFileSync(tokenFile, 'utf8').trim()
    expect(token).toBe(result.humanToken)
    expect(lines.join('\n')).not.toContain(token)
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
  })

  it('SYNAPSTOR_CONFIG で設定を探し、環境変数が設定ファイルを上書きする', () => {
    const dir = tempDir()
    initProject({ dir, humanName: 'synaps' })
    const config = loadProjectConfig(undefined, tempDir(), {
      SYNAPSTOR_CONFIG: join(dir, 'synapstor.config.json'),
      SYNAPSTOR_HOST: '0.0.0.0',
      SYNAPSTOR_PORT: '8123',
      SYNAPSTOR_PUBLIC_URL: 'https://kb.example.com',
    })
    expect(config.port).toBe(8123)
    expect(localUrl(config)).toBe('http://127.0.0.1:8123')
    expect(displayUrl(config)).toBe('https://kb.example.com')
    expect(config.allowedHosts).toContain('kb.example.com')
  })

  it('backup は VACUUM INTO で複製し、既にあるファイルは上書きしない', async () => {
    const dir = tempDir()
    const { config } = initProject({ dir, humanName: 'synaps' })
    createToken(config, { actor: 'agent:claude-code' })
    const dest = join(dir, 'backups', 'b.db')
    expect(backupProject(config, dest)).toBe(dest)
    expect(statSync(dest).mode & 0o777).toBe(0o600)
    expect(listTokens({ ...config, dbPath: dest }).map((t) => t.actor).sort()).toEqual(['agent:claude-code', 'human:synaps'])
    expect(() => backupProject(config, dest)).toThrow(/既にあります/)
    expect(verifyBackup(dest)).toEqual(['ok'])
    const out: string[] = []
    expect(await runCli(['backup', '--verify', dest], { out: (l) => out.push(l), err: (l) => out.push(l) })).toBe(0)
    expect(out.join('\n')).toContain('検査: ok')

    const err: string[] = []
    const code = await runCli(['backup', '--config', join(dir, 'synapstor.config.json')], { out: () => {}, err: (l) => err.push(l) })
    expect(code).toBe(1)
  })

  it('backup --verify は壊れたファイル・DB でないファイルを、スタックトレースではなく案内で知らせる', async () => {
    const dir = tempDir()
    const { config } = initProject({ dir, humanName: 'synaps' })
    const torn = join(dir, 'torn.db')
    backupProject(config, torn)
    // 途中のページだけを壊す。ヘッダは正しいので開けるが、integrity_check が結果を返さず例外を投げる
    const bytes = readFileSync(torn)
    bytes.fill(0x58, 4096, 4140)
    writeFileSync(torn, bytes)
    const notDb = join(dir, 'not.db')
    writeFileSync(notDb, 'x'.repeat(5000))

    const verify = async (path: string) => {
      const err: string[] = []
      const code = await runCli(['backup', '--verify', path], { out: () => {}, err: (l) => err.push(l) })
      return { code, err: err.join('\n') }
    }
    for (const path of [torn, notDb]) {
      const { code, err } = await verify(path)
      expect(code).toBe(1)
      expect(err).toContain(`壊れているか、SQLite の DB ではありません（${path}）`)
      expect(err).toContain('別のバックアップを検査してください')
    }
    expect(await verify(dir)).toEqual({ code: 1, err: expect.stringContaining('ファイルではありません') })
    // 無いファイルを検査して、空の DB を作ってしまわない
    const missing = join(dir, 'missing.db')
    expect(await verify(missing)).toEqual({ code: 1, err: expect.stringContaining('DB がありません') })
    expect(existsSync(missing)).toBe(false)
  })

  it('migrate --check は DB を書き換えずに未適用を調べ、あれば終了コード 3', async () => {
    const dir = tempDir()
    const { config } = initProject({ dir, humanName: 'synaps' })
    expect(checkPendingMigrations(config)).toEqual([])
    expect(checkPendingMigrations({ dbPath: join(dir, 'none.db') })).toBeNull()

    // schema_migrations から 1 行消して「古い DB」を作る
    const db = openSynapstorCore(config.dbPath)
    ;(db.repos as unknown as { db: { exec(sql: string): void } }).db.exec('DELETE FROM schema_migrations WHERE version = (SELECT MAX(version) FROM schema_migrations)')
    closeCore(db)
    const pending = checkPendingMigrations(config)
    expect(pending).toHaveLength(1)
    const out: string[] = []
    const code = await runCli(['migrate', '--check', '--config', join(dir, 'synapstor.config.json')], { out: (l) => out.push(l), err: () => {} })
    expect(code).toBe(3)
    expect(checkPendingMigrations(config)).toEqual(pending)
  })

  it('login-url は SYNAPSTOR_TOKEN が無ければ SYNAPSTOR_TOKEN_FILE を読み、公開 URL で見せる', async () => {
    const dir = tempDir()
    const tokenFile = join(dir, '.human-token')
    const { config } = initProject({ dir, humanName: 'synaps', port: 0, tokenFile })
    const running = await startServer({ ...config, port: 0, webDistDir: null, log: () => undefined })
    const saved = { ...process.env }
    try {
      delete process.env.SYNAPSTOR_TOKEN
      process.env.SYNAPSTOR_TOKEN_FILE = tokenFile
      process.env.SYNAPSTOR_PUBLIC_URL = 'https://kb.example.com'
      const out: string[] = []
      const code = await runCli(['login-url', '--url', running.url, '--config', join(dir, 'synapstor.config.json')], { out: (l) => out.push(l), err: (l) => out.push(l) })
      expect(code).toBe(0)
      expect(out.join('\n')).toMatch(/https:\/\/kb\.example\.com\/login\?ticket=/)
    } finally {
      process.env = saved
      await running.stop()
    }
  })
})
