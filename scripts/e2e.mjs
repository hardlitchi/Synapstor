#!/usr/bin/env node
// =============================================================================
// e2e: 本物の `synapstor serve` に、エージェント（MCP over HTTP）と人（ブラウザ）の両方からつなぐ
// =============================================================================
// vitest の単体テストは app.request() で Hono を直接叩くので、Cookie・SSE・Web の build・
// CLI の起動まわりの食い違いは拾えない。ここでは利用者と同じ道筋（init → token → serve →
// ログイン URL → 画面のクリック）を通し、途中の画面をスクリーンショットに残す。
//
// 前提: `npm run build` と `npm run build -w @synapstor/web` が済んでいること（npm run e2e が行う）。
// ブラウザは Playwright の chromium（無ければ `npx playwright install chromium`）。
//
// 環境変数:
//   E2E_SCREENSHOT_DIR  スクリーンショットの置き場所（既定: <repo>/e2e-screenshots/）
//   E2E_HEADED=1        ブラウザを表示して動かす
//
// 後半（passkeyScenario）は、外に出した serve（publicUrl あり）に「外から」つなぐ道筋を通す。
// 外からの要求は、ブラウザに X-Forwarded-For を付けさせて作る（serve は転送ヘッダのある要求を外とみなす）。
// パスキーは Chrome DevTools Protocol の仮想認証器（WebAuthn.addVirtualAuthenticator）で作る。
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { chromium } from 'playwright'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bin = join(repo, 'packages/cli/dist/bin.js')
const webDist = join(repo, 'packages/web/dist/index.html')
const shotDir = resolve(process.env.E2E_SCREENSHOT_DIR ?? join(repo, 'e2e-screenshots'))

for (const [path, fix] of [
  [bin, 'npm run build'],
  [webDist, 'npm run build -w @synapstor/web'],
]) {
  if (!existsSync(path)) {
    console.error(`e2e: ${path} がありません。先に \`${fix}\` を実行してください（npm run e2e なら自動で行います）。`)
    process.exit(1)
  }
}
mkdirSync(shotDir, { recursive: true })

const work = mkdtempSync(join(tmpdir(), 'synapstor-e2e-'))
const config = join(work, 'synapstor.config.json')
const cleanups = []
let failed = false

function step(name) {
  console.log(`\n▶ ${name}`)
}

function assert(condition, message) {
  if (!condition) throw new Error(`検証に失敗: ${message}`)
  console.log(`  ✓ ${message}`)
}

/** CLI を同期で動かし、stdout を返す。 */
function cli(...args) {
  return cliIn(work, ...args)
}

function cliIn(dir, ...args) {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`synapstor ${args.join(' ')} が失敗しました:\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

const tokenIn = (text) => /\b(syn_[A-Za-z0-9_-]{20,})/.exec(text)?.[1]

/** 空いているポート。publicUrl（OAuth の issuer）を起動前に決めるため、--port 0 に任せずに先に取る。 */
async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

/**
 * serve を起動し、表示された URL とログイン URL を待つ。publicUrl を自分自身（ループバック）にして
 * OAuth を有効にする（本番ではリバースプロキシの外側の https を入れる、docs/guide/claude-connector.md）。
 */
async function startServe({ dir = work, configPath = config, publicHost = '127.0.0.1', env = {} } = {}) {
  const port = await freePort()
  const child = spawn(process.execPath, [bin, 'serve', '--config', configPath, '--port', String(port)], {
    cwd: dir,
    env: { ...process.env, NODE_NO_WARNINGS: '1', SYNAPSTOR_PUBLIC_URL: `http://${publicHost}:${port}`, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  cleanups.push(
    () =>
      new Promise((done) => {
        if (child.exitCode !== null) return done()
        child.once('exit', () => done())
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 3000).unref()
      }),
  )
  let output = ''
  child.stderr.on('data', (chunk) => process.stderr.write(`  [serve] ${chunk}`))
  return await new Promise((resolveStart, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve が起動しません:\n${output}`)), 15_000)
    child.on('exit', (code) => reject(new Error(`serve が終了しました（${code}）:\n${output}`)))
    child.stdout.on('data', (chunk) => {
      output += chunk
      const url = /(http:\/\/127\.0\.0\.1:\d+) で待ち受けています/.exec(output)?.[1]
      const login = /(http:\/\/\S+\/login\?ticket=\S+)/.exec(output)?.[1]
      if (url && login) {
        clearTimeout(timer)
        resolveStart({ url, login, child, publicUrl: `http://${publicHost}:${port}` })
      }
    })
  })
}

async function mcpClient(url, token) {
  const client = new Client({ name: 'synapstor-e2e', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  await client.connect(transport)
  cleanups.push(() => client.close().catch(() => undefined))
  return {
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args })
      const text = result.content?.[0]?.text ?? ''
      if (result.isError) throw new Error(`${name} がエラー: ${text}`)
      return { text, data: result.structuredContent }
    },
    listTools: () => client.listTools(),
  }
}

async function rest(url, path, { token, method = 'GET', body } = {}) {
  const response = await fetch(new URL(path, url), {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await response.json().catch(() => null)
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${JSON.stringify(data)}`)
  return data
}

async function shot(page, name, { prefix = 'e2e-' } = {}) {
  const path = join(shotDir, `${prefix}${name}.png`)
  await page.screenshot({ path, fullPage: false })
  console.log(`  📷 ${path}`)
}

async function main() {
  step('init と トークン')
  const initOut = cli('init', work, '--name', 'synaps')
  const humanToken = tokenIn(initOut)
  assert(humanToken, 'init が人のトークンを表示した')
  const agentToken = tokenIn(cli('token', 'create', '--actor', 'agent:claude-code', '--config', config))
  assert(agentToken, 'エージェントのトークンを発行した')

  step('serve を起動')
  const { url, login } = await startServe()
  console.log(`  ${url}`)

  step('人が spec を作る（Bearer の REST）')
  const spec = await rest(url, '/api/nodes', {
    token: humanToken,
    method: 'POST',
    body: {
      path: '/specs/login',
      kind: 'spec',
      status: 'active',
      title: 'ログインの方針',
      tldr: 'Web は 1 回限りの URL で Cookie を受け取る',
      body: '# ログインの方針\n\n## 入口\n\nserve が表示する 1 回限りの URL だけ。\n\n## Cookie\n\nHttpOnly と SameSite=Strict。\n',
    },
  })
  assert(spec.outcome === 'applied' && spec.node.rev === 1, '人の spec は直接入る（r1）')

  step('エージェントが MCP（Streamable HTTP）でつなぐ')
  const agent = await mcpClient(url, agentToken)
  const tools = await agent.listTools()
  assert(tools.tools.some((t) => t.name === 'propose_mutation'), 'tools/list にコアのツールがある')

  const project = await agent.call('create_node', {
    path: '/projects/synapstor',
    kind: 'project',
    title: 'Synapstor',
    tldr: 'エージェントと人の共有ナレッジ',
    body: '# Synapstor\n\nM3 の統合中。\n',
    status: 'active',
  })
  const projectId = project.data.node.id
  const memory = await agent.call('create_node', {
    path: '/memory/claude/e2e-notes',
    kind: 'memory',
    tldr: 'e2e で試したことの覚え書き',
    body: '# 覚え書き\n\n- [[specs/login]] を読んだ\n',
  })
  assert(memory.text.includes('r1'), 'エージェントの memory を作れた（text に rev）')

  const session = await agent.call('report_status', {
    target: 'session',
    action: 'start',
    ref: projectId,
    title: 'ログイン仕様の見直し',
    message: 'specs/login を読んで提案を作っています',
  })
  const sessionId = session.data?.session?.id ?? /session_id[=: ]+([0-9A-Z]{26})/.exec(session.text)?.[1]
  assert(sessionId, `report_status start で session_id が返った（${sessionId}）`)

  const fetched = await agent.call('fetch_node', { ref: '/specs/login' })
  assert(fetched.text.includes('|r1|'), 'fetch_node で spec の rev が読める')
  const proposal = await agent.call('propose_mutation', {
    ref: '/specs/login',
    base_rev: 1,
    reason: 'ログイン URL の再発行手段を追記',
    ops: [{ op: 'append', section: '入口', text: '切れたら `synapstor login-url`（人のトークンが必要）で出し直す。' }],
    tldr: 'Web は 1 回限りの URL で Cookie を受け取る（再発行は login-url）',
  })
  assert(proposal.data.outcome === 'proposed', '人の spec へのエージェントの変更は提案になる')
  const proposalRevisionId = proposal.data.revision.id

  step('ブラウザ: 未ログインならログインの案内')
  const browser = await chromium.launch({ headless: process.env.E2E_HEADED !== '1' })
  cleanups.push(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ja-JP' })
  const page = await context.newPage()
  const consoleErrors = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(String(error)))

  await page.goto(url)
  await page.getByRole('heading', { name: 'ログインしてください' }).waitFor()
  assert(await page.getByText('synapstor login-url').first().isVisible(), '案内に login-url の手順がある')
  await shot(page, '01-login-gate')

  step('ブラウザ: 1 回限りの URL でログイン')
  await page.goto(login)
  // ログインの後は / へ戻り、画面が状況ダッシュボードへ送る（decisions §57）
  await page.waitForURL(new RegExp(`^${url}/(dashboard)?$`))
  await page.getByRole('link', { name: 'Synapstor' }).first().waitFor()
  const cookies = await context.cookies()
  const sessionCookie = cookies.find((c) => c.name === 'synapstor_session')
  assert(sessionCookie?.httpOnly && sessionCookie.sameSite === 'Strict', 'HttpOnly・SameSite=Strict の Cookie を受け取った')
  await page.goto(`${url}/p/specs/login`)
  await page.getByText('ログインの方針').first().waitFor()
  await shot(page, '02-knowledge')

  // 同じ URL は 2 回使えない
  const reuse = await fetch(login, { redirect: 'manual' })
  assert(reuse.status === 401, '使ったログイン URL は 401')

  step('ブラウザ: 変更提案を開いて承認する')
  const badge = page.locator('.nav .pending')
  await badge.waitFor()
  assert((await badge.textContent())?.trim() === '1', 'ヘッダーの承認待ちの件数が 1')
  await page.getByRole('link', { name: /変更提案/ }).first().click()
  await page.waitForURL(/\/proposals/)
  await page.getByText('ログイン URL の再発行手段を追記').first().click()
  await page.waitForURL(new RegExp(`/proposals/${proposalRevisionId}`))
  await page.getByText('synapstor login-url').first().waitFor()
  await shot(page, '03-proposal')
  await page.getByRole('button', { name: '承認する' }).click()
  await page.getByText(/承認しました。\/specs\/login は r2 になりました。/).waitFor()
  await shot(page, '04-approved')

  const after = await rest(url, `/api/nodes/${spec.node.id}`, { token: humanToken })
  assert(after.node.rev === 2 && after.body.includes('synapstor login-url'), '承認で spec が r2 になり、本文に入った')
  const reviewed = await agent.call('list_revisions', { ref: '/specs/login' })
  assert(/r2\|applied/.test(reviewed.text), 'エージェントからも r2 が applied に見える')

  step('ブラウザ: ダッシュボードにエージェントのセッション')
  await page.getByRole('link', { name: '状況' }).first().click()
  await page.waitForURL(/\/dashboard/)
  await page.getByText('ログイン仕様の見直し').first().waitFor()
  assert(await page.getByText('specs/login を読んで提案を作っています').first().isVisible(), 'セッションの最新の一言が出る')
  // SSE: 画面を開いたまま、エージェントが報告すると読み直される（再読み込みしない）
  await agent.call('report_status', { target: 'session', action: 'update', session_id: sessionId, message: '承認されたので仕上げています' })
  await page.getByText('承認されたので仕上げています').first().waitFor({ timeout: 10_000 })
  console.log('  ✓ SSE で report_status の更新が画面に届いた')
  await shot(page, '05-dashboard')

  step('スマホ幅のダッシュボード')
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ja-JP' })
  await phone.addCookies(cookies)
  const phonePage = await phone.newPage()
  await phonePage.goto(`${url}/dashboard`)
  await phonePage.getByText('ログイン仕様の見直し').first().waitFor()
  await shot(phonePage, '06-dashboard-phone')
  await phone.close()

  step('版の一覧（list_revisions の上限 50 と揃っているか）')
  await page.goto(`${url}/n/${spec.node.id}/history`)
  await page.getByText('ログイン URL の再発行手段を追記').first().waitFor()
  assert(!(await page.locator('.error').count()), '版の画面がエラーにならない')
  await shot(page, '07-history')

  step('ブラウザ: 人が編集画面で保存する（Cookie + Origin の書き込み）')
  await page.goto(`${url}/n/${spec.node.id}/edit`)
  const source = page.getByRole('textbox', { name: 'Markdown のソース' })
  await source.waitFor()
  await source.fill(`${await source.inputValue()}\n## ログアウト\n\nCookie のセッションを行ごと消す。\n`)
  await page.getByRole('checkbox', { name: '要約はこのままでよい' }).check()
  await page.getByPlaceholder('変更の理由（任意）').fill('ログアウトの節を追加')
  await page.getByRole('button', { name: '保存する' }).click()
  await page.getByText('保存しました（r3）').waitFor()
  await shot(page, '08-edit-saved')
  const edited = await agent.call('fetch_node', { ref: '/specs/login', sections: ['ログアウト'] })
  assert(edited.text.includes('行ごと消す'), 'Web で保存した節をエージェントが読める')

  step('ログアウト')
  await page.goto(`${url}/`)
  await page.getByRole('button', { name: 'ログアウト', exact: true }).click()
  await page.getByRole('heading', { name: 'ログインしてください' }).waitFor()
  const me = await page.evaluate(async () => (await fetch('/api/auth/me')).status)
  assert(me === 401, 'ログアウト後の /api/auth/me は 401')

  step('login-url（人のトークンで serve に出してもらう）')
  const issued = spawnSync(process.execPath, [bin, 'login-url', '--url', url], { encoding: 'utf8', env: { ...process.env, SYNAPSTOR_TOKEN: humanToken } })
  const fresh = /(http:\/\/\S+\/login\?ticket=\S+)/.exec(issued.stdout)?.[1]
  assert(issued.status === 0 && fresh, 'synapstor login-url が新しい URL を表示した')
  await page.goto(fresh)
  await page.waitForURL(new RegExp(`^${url}/(dashboard)?$`))
  await page.getByRole('button', { name: 'ログアウト', exact: true }).waitFor()
  console.log('  ✓ 新しい URL でもう一度ログインできた')
  const denied = spawnSync(process.execPath, [bin, 'login-url', '--url', url], { encoding: 'utf8', env: { ...process.env, SYNAPSTOR_TOKEN: agentToken } })
  assert(denied.status === 1 && denied.stderr.includes('人だけ'), 'エージェントのトークンでは login-url を断る')

  step('OAuth: SDK のクライアントが同意画面を経てつなぐ（Claude のカスタムコネクタと同じ流れ）')
  const callbackPort = await freePort()
  const provider = new MemoryOAuthProvider(`http://127.0.0.1:${callbackPort}/callback`)
  const mcpUrl = new URL('/mcp', url)
  const firstTry = new Client({ name: 'synapstor-e2e-oauth', version: '0.0.0' })
  let unauthorized = false
  try {
    await firstTry.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }))
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error
    unauthorized = true
  }
  assert(unauthorized && provider.authorizationUrl, 'トークンなしの接続で 401 → メタデータの発見 → 動的登録 → 認可 URL まで進んだ')
  assert(provider.authorizationUrl.searchParams.get('code_challenge_method') === 'S256', 'PKCE S256 を使っている')
  assert(provider.client?.client_id, `動的登録で client_id を受け取った（${provider.client?.client_id}）`)

  // claude.ai から開かれるのと同じく、別サイト（about:blank）のリンクから認可 URL を開く。
  // SameSite=Strict の Cookie が付かない遷移なので、中継ページを経て同意画面に Cookie が届くかを見る
  const consentPage = await context.newPage()
  // 戻り先（Claude なら https://claude.ai/api/mcp/auth_callback）の代わりに、ループバックで待つ小さなサーバー。
  // page.route はリダイレクトの先を横取りできないので、本物の待ち受けにする
  let callbackUrl = null
  const callbackServer = createHttpServer((req, res) => {
    callbackUrl = new URL(req.url, `http://127.0.0.1:${callbackPort}`)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<p>戻りました</p>')
  })
  await new Promise((done) => callbackServer.listen(callbackPort, '127.0.0.1', done))
  cleanups.push(() => new Promise((done) => callbackServer.close(() => done())))
  await consentPage.setContent(`<a id="connect" href="${provider.authorizationUrl.href.replace(/&/g, '&amp;')}">接続</a>`)
  await consentPage.click('#connect')
  await consentPage.getByRole('heading', { name: 'アプリの接続を許可しますか' }).waitFor()
  assert(await consentPage.getByText('自己申告').isVisible(), '同意画面にクライアント名が自己申告と出る')
  assert(await consentPage.getByText('ループバック').first().isVisible(), '戻り先がループバックなので警告が出る')
  const agentName = consentPage.getByLabel('このアプリが書いた変更に付く名前')
  assert((await agentName.inputValue()) === 'claude-code', '戻り先がループバックなので、既定の名前は claude-code')
  await agentName.fill('claude-e2e')
  await shot(consentPage, '09-oauth-consent')
  await consentPage.getByRole('button', { name: '許可する' }).click()
  await consentPage.waitForURL(`http://127.0.0.1:${callbackPort}/**`)
  assert(callbackUrl?.searchParams.get('code'), '許可すると戻り先に code が付いて戻る')
  assert(callbackUrl.searchParams.get('iss') === url, '戻り先に iss（RFC 9207）が付く')
  await consentPage.close()

  const oauthTransport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider })
  await oauthTransport.finishAuth(callbackUrl.searchParams.get('code'))
  assert(provider.savedTokens?.access_token?.startsWith('syn_at_') && provider.savedTokens.refresh_token, 'code をアクセストークンとリフレッシュトークンに交換した')
  const oauthClient = new Client({ name: 'synapstor-e2e-oauth', version: '0.0.0' })
  await oauthClient.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }))
  cleanups.push(() => oauthClient.close().catch(() => undefined))
  const oauthTools = await oauthClient.listTools()
  assert(oauthTools.tools.some((t) => t.name === 'create_node'), 'OAuth のトークンで tools/list が通る')
  const viaOAuth = await oauthClient.callTool({
    name: 'create_node',
    arguments: { path: '/memory/claude-web/oauth', kind: 'memory', tldr: 'OAuth でつないで書いた', body: '# OAuth\n\nカスタムコネクタと同じ流れでつないだ。\n' },
  })
  assert(!viaOAuth.isError, 'OAuth の接続で create_node が通る')
  const written = await rest(url, '/api/nodes?path_prefix=/memory/claude-web', { token: humanToken })
  assert(written.items[0]?.author === 'agent:claude-e2e', `作者は同意画面で決めたエージェント（${written.items[0]?.author}）`)

  step('ブラウザ: 設定で接続中のアプリを確かめて取り消す')
  await page.goto(`${url}/settings`)
  await page.getByRole('heading', { name: '接続中のアプリ' }).waitFor()
  await page.getByText('claude-e2e').first().waitFor()
  await shot(page, '10-settings')
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: '取り消す' }).first().click()
  await page.getByText('接続中のアプリはありません').waitFor()
  const afterRevoke = await fetch(mcpUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${provider.savedTokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert(afterRevoke.status === 401, '取り消した接続のトークンは 401')

  // 401（未ログインの /api/auth/me）と 403（パスキーが未登録のときのログインの準備）は想定どおりの応答
  const relevantErrors = consoleErrors.filter((text) => !/401|403|Unauthorized|Forbidden/.test(text))
  assert(relevantErrors.length === 0, `ブラウザのコンソールにエラーが無い${relevantErrors.length ? `: ${relevantErrors.join(' / ')}` : ''}`)

  await passkeyScenario(browser)
}

/**
 * 外に出した serve とパスキー（decisions §14）:
 *   外から開くと閉じている → ホストのログイン URL で入る → パスキーの登録を強いられる → 登録すると使える
 *   → ログアウト → パスキーでログイン → ログアウト → Claude の接続（同意画面）でパスキーでログインして許可
 *
 * RP ID は publicUrl のホスト名なので、IP アドレスではなく localhost にする（WebAuthn は IP を RP ID にできない）。
 * スマホの幅で動かし、ログインと同意の画面がスマホで使えることも見る。
 */
async function passkeyScenario(browser) {
  step('パスキー: 外に出した serve（publicUrl = http://localhost:<port>）を新しく用意')
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-e2e-passkey-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'synapstor.config.json')
  assert(tokenIn(cliIn(dir, 'init', dir, '--name', 'synaps')), 'init が人のトークンを表示した')
  const { login, publicUrl: pub } = await startServe({ dir, configPath, publicHost: 'localhost' })
  assert(login.startsWith(`${pub}/login?ticket=`), `ログイン URL は publicUrl で出る（${pub}）`)

  // 外（リバースプロキシ越し）からのブラウザ。スマホの幅で動かす
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'ja-JP',
    extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.50' },
  })
  cleanups.push(() => context.close().catch(() => undefined))
  const page = await context.newPage()
  const errors = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })
  page.on('pageerror', (error) => errors.push(String(error)))

  step('パスキー: 未登録のうちは、外からの Web と /api は 403')
  const gate = await page.goto(`${pub}/`)
  assert(gate.status() === 403, '外からの / は 403')
  await page.getByRole('heading', { name: 'まだ外からは開けません' }).waitFor()
  assert(await page.getByText('docker compose exec synapstor synapstor login-url').first().isVisible(), '403 の画面にホストで実行するコマンドがある')
  await shot(page, 'p01-gate-no-passkey')
  const api403 = await page.evaluate(async () => (await fetch('/api/nodes')).status)
  assert(api403 === 403, '外からの /api は 403')
  const health = await page.evaluate(async () => (await fetch('/healthz')).status)
  assert(health === 200, '/healthz は外からも通る')

  // 仮想認証器（この page に付く。生体認証に当たるユーザー検証は常に成功）
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  })

  step('パスキー: ホストのログイン URL を外から開くと、パスキーの登録だけができる')
  await page.goto(login)
  await page.waitForURL(new RegExp(`^${pub}/(dashboard)?$`))
  await page.getByRole('heading', { name: 'パスキーを登録' }).waitFor()
  const enrollMe = await page.evaluate(async () => (await fetch('/api/auth/me')).json())
  assert(enrollMe.scope === 'enroll', 'チケットで外から入ったセッションは enroll')
  const blocked = await page.evaluate(async () => (await fetch('/api/nodes')).status)
  assert(blocked === 403, '登録するまでナレッジの /api は 403')
  await shot(page, 'p02-enroll')

  step('パスキー: 最初の登録の画面から「スマホで登録する」（パスキーが 0 件なので出せる）')
  assert(enrollMe.handoff_available === true, 'パスキーが 0 件の enroll は handoff_available')
  await page.getByRole('button', { name: 'スマホで登録する' }).click()
  const enrollDialog = page.getByRole('dialog', { name: 'スマホでパスキーを登録' })
  await enrollDialog.waitFor()
  await enrollDialog.locator('img[alt="ログイン URL の QR コード"]').waitFor()
  const enrollUrl = await enrollDialog.getAttribute('data-login-url')
  assert(enrollUrl?.startsWith(`${pub}/login?ticket=`), 'QR のダイアログにスマホ用のログイン URL がある')
  await shot(page, 'qr-enroll-390', { prefix: '' })
  await enrollDialog.getByRole('button', { name: '閉じる' }).click()
  await enrollDialog.waitFor({ state: 'detached' })

  await page.getByLabel('このパスキーの名前（任意）').fill('e2e の端末')
  await page.getByRole('button', { name: 'パスキーを登録' }).click()
  // 登録の画面にもログアウトのボタンがあるので、画面が切り替わったこと（登録の見出しが消え、ヘッダーが出る）で待つ
  await page.getByRole('heading', { name: 'パスキーを登録' }).waitFor({ state: 'detached' })
  await page.getByRole('link', { name: 'Synapstor' }).first().waitFor()
  const fullMe = await page.evaluate(async () => (await fetch('/api/auth/me')).json())
  assert(fullMe.scope === 'full', '登録するとふつうのセッションに上がる')
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
  assert(credentials.length === 1 && credentials[0].isResidentCredential, '認証器に発見可能なパスキーが 1 つできた')

  await page.goto(`${pub}/settings`)
  await page.getByRole('heading', { name: 'パスキー' }).waitFor()
  await page.getByText('e2e の端末').first().waitFor()
  assert(await page.getByText('最後の 1 つは外からは取り消せません').isVisible(), '最後の 1 つは外から取り消せないと出る')
  await shot(page, 'p03-settings-passkeys')

  await phoneHandoffScenario(browser, page, pub)

  step('パスキー: ログアウトして、パスキーでログインし直す')
  await page.getByRole('button', { name: 'ログアウト', exact: true }).click()
  await page.getByRole('heading', { name: 'ログインしてください' }).waitFor()
  const loginButton = page.getByRole('button', { name: 'パスキーでログイン' })
  await loginButton.waitFor()
  await shot(page, 'p04-login-passkey')
  await loginButton.click()
  await page.getByRole('button', { name: 'ログアウト', exact: true }).waitFor()
  const again = await page.evaluate(async () => (await fetch('/api/auth/me')).json())
  assert(again.actor === 'human:synaps' && again.scope === 'full', 'パスキーでログインできた（human:synaps）')
  const opened = await page.evaluate(async () => (await fetch('/api/nodes')).status)
  assert(opened === 200, 'パスキーがあれば外からの /api も開く（EXPOSE=all）')

  step('パスキー: ログアウトした状態で Claude の接続を始め、同意画面でパスキーでログインして許可する')
  await page.getByRole('button', { name: 'ログアウト', exact: true }).click()
  await page.getByRole('heading', { name: 'ログインしてください' }).waitFor()
  const callbackPort = await freePort()
  const provider = new MemoryOAuthProvider(`http://127.0.0.1:${callbackPort}/callback`)
  const mcpUrl = new URL('/mcp', pub)
  let unauthorized = false
  try {
    await new Client({ name: 'synapstor-e2e-passkey', version: '0.0.0' }).connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }))
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error
    unauthorized = true
  }
  assert(unauthorized && provider.authorizationUrl, 'OAuth の認可 URL まで進んだ')
  let callbackUrl = null
  const callbackServer = createHttpServer((req, res) => {
    callbackUrl = new URL(req.url, `http://127.0.0.1:${callbackPort}`)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<p>戻りました</p>')
  })
  await new Promise((done) => callbackServer.listen(callbackPort, '127.0.0.1', done))
  cleanups.push(() => new Promise((done) => callbackServer.close(() => done())))

  // 仮想認証器はこの page に付いているので、同じ page で別サイトから来たように開く
  await page.goto('about:blank')
  await page.setContent(`<a id="connect" href="${provider.authorizationUrl.href.replace(/&/g, '&amp;')}">接続</a>`)
  await page.click('#connect')
  await page.getByRole('heading', { name: 'ログインしてください' }).waitFor()
  const consentLogin = page.getByRole('button', { name: 'パスキーでログイン' })
  await consentLogin.waitFor()
  await shot(page, 'p05-consent-login')
  await consentLogin.click()
  await page.getByRole('heading', { name: 'アプリの接続を許可しますか' }).waitFor()
  console.log('  ✓ 同意画面のパスキーでログインでき、確認画面に戻った')
  await page.getByLabel('このアプリが書いた変更に付く名前').fill('claude-passkey')
  await shot(page, 'p06-consent')
  await page.getByRole('button', { name: '許可する' }).click()
  await page.waitForURL(`http://127.0.0.1:${callbackPort}/**`)
  assert(callbackUrl?.searchParams.get('code'), '許可すると戻り先に code が付いて戻る')

  const transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider })
  await transport.finishAuth(callbackUrl.searchParams.get('code'))
  const client = new Client({ name: 'synapstor-e2e-passkey', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }))
  cleanups.push(() => client.close().catch(() => undefined))
  const tools = await client.listTools()
  assert(tools.tools.some((t) => t.name === 'search_index'), '同意した接続で MCP の tools/list が通る')

  const relevant = errors.filter((text) => !/401|403|Unauthorized|Forbidden/.test(text))
  assert(relevant.length === 0, `ブラウザのコンソールにエラーが無い${relevant.length ? `: ${relevant.join(' / ')}` : ''}`)
}

/**
 * 設定 →「スマホで追加」: PC（ログイン済み）の画面に QR を出し、その URL を別のブラウザ（スマホ役、別の認証器）で
 * 外から開く → enroll → パスキーを登録 → PC の一覧が 2 つになる。QR のダイアログは 375px と 1280px で撮る。
 */
async function phoneHandoffScenario(browser, page, pub) {
  step('スマホで追加: 設定の「スマホで追加」で QR コードを出す')
  await page.setViewportSize({ width: 375, height: 812 })
  await page.getByRole('button', { name: 'スマホで追加' }).click()
  const dialog = page.getByRole('dialog', { name: 'スマホでパスキーを追加' })
  await dialog.waitFor()
  const qr = dialog.locator('img[alt="ログイン URL の QR コード"]')
  await qr.waitFor()
  const src = await qr.getAttribute('src')
  assert(src?.startsWith('data:image/svg+xml'), 'QR コードはブラウザの中で組んだ SVG（data: URL）')
  const url = await dialog.getAttribute('data-login-url')
  assert(url?.startsWith(`${pub}/login?ticket=`), `ダイアログにログイン URL がある（${pub}）`)
  assert((await dialog.locator('#handoff-url').inputValue()) === url, 'URL の文字列も同じものを出す')
  await dialog.getByText(/残り \d+:\d{2}/).waitFor()
  assert(await dialog.getByText('画面を撮って残したり').isVisible(), '人に見せない・画面を撮らない、の注意がある')
  const fits = await page.evaluate(() => {
    const box = document.querySelector('[role="dialog"]').getBoundingClientRect()
    return box.left >= 0 && box.right <= window.innerWidth && document.documentElement.scrollWidth <= window.innerWidth
  })
  assert(fits, '375px でもダイアログが横にはみ出さない')
  await shot(page, 'qr-settings-375', { prefix: '' })
  await page.setViewportSize({ width: 1280, height: 800 })
  await dialog.locator('img').first().waitFor()
  await shot(page, 'qr-settings-1280', { prefix: '' })

  step('スマホで追加: 別のブラウザ（スマホ役）で URL を外から開き、スマホのパスキーを登録する')
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'ja-JP',
    extraHTTPHeaders: { 'x-forwarded-for': '198.51.100.7' },
  })
  cleanups.push(() => phone.close().catch(() => undefined))
  const phonePage = await phone.newPage()
  const phoneCdp = await phone.newCDPSession(phonePage)
  await phoneCdp.send('WebAuthn.enable')
  const { authenticatorId } = await phoneCdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  })
  await phonePage.goto(url)
  await phonePage.waitForURL(`${pub}/`)
  await phonePage.getByRole('heading', { name: 'パスキーを登録' }).waitFor()
  const enrollMe = await phonePage.evaluate(async () => (await fetch('/api/auth/me')).json())
  assert(enrollMe.scope === 'enroll', 'スマホで開くと enroll（パスキーの登録だけ）')
  assert(enrollMe.handoff_available === false, '復旧の enroll なので、スマホの画面からさらに URL は出せない')
  await shot(phonePage, 'qr-phone-enroll', { prefix: '' })
  await phonePage.getByLabel('このパスキーの名前（任意）').fill('e2e のスマホ')
  await phonePage.getByRole('button', { name: 'パスキーを登録' }).click()
  await phonePage.getByRole('heading', { name: 'パスキーを登録' }).waitFor({ state: 'detached' })
  const fullMe = await phonePage.evaluate(async () => (await fetch('/api/auth/me')).json())
  assert(fullMe.scope === 'full', 'スマホで登録するとふつうのセッションに上がる')
  const { credentials } = await phoneCdp.send('WebAuthn.getCredentials', { authenticatorId })
  assert(credentials.length === 1, 'スマホ役の認証器にパスキーができた')
  const reused = await phone.request.get(url, { maxRedirects: 0 })
  assert(reused.status() === 401, '同じ URL は 2 回使えない')

  step('スマホで追加: PC でダイアログを閉じると、パスキーの一覧が 2 つになる')
  await dialog.getByRole('button', { name: '閉じる' }).click()
  await dialog.waitFor({ state: 'detached' })
  await page.getByText('e2e のスマホ').first().waitFor()
  const list = await page.evaluate(async () => (await fetch('/api/auth/passkeys')).json())
  assert(list.items.length === 2, 'パスキーの一覧（/api）が 2 つ')
  const rows = await page.locator('section[aria-labelledby="h-passkeys"] li.grant').count()
  assert(rows === 2, '画面の一覧も 2 行')
  await shot(page, 'qr-settings-after', { prefix: '' })
  await page.setViewportSize({ width: 390, height: 844 })
}

/** SDK の OAuthClientProvider をメモリだけで満たす（Claude の代わり）。 */
class MemoryOAuthProvider {
  constructor(redirectUrl) {
    this._redirectUrl = redirectUrl
    this.client = undefined
    this.savedTokens = undefined
    this.authorizationUrl = undefined
    this._verifier = undefined
  }
  get redirectUrl() {
    return this._redirectUrl
  }
  get clientMetadata() {
    return {
      client_name: 'Claude',
      redirect_uris: [this._redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }
  }
  state() {
    return 'e2e-state'
  }
  clientInformation() {
    return this.client
  }
  saveClientInformation(info) {
    this.client = info
  }
  tokens() {
    return this.savedTokens
  }
  saveTokens(tokens) {
    this.savedTokens = tokens
  }
  redirectToAuthorization(url) {
    this.authorizationUrl = url
  }
  saveCodeVerifier(verifier) {
    this._verifier = verifier
  }
  codeVerifier() {
    return this._verifier
  }
}

try {
  await main()
  console.log('\ne2e: すべて通りました')
} catch (error) {
  failed = true
  console.error(`\ne2e: 失敗しました\n${error?.stack ?? error}`)
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup()
  rmSync(work, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
