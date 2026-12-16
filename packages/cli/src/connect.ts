import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { delimiter, join } from 'node:path'
import { ACTOR_PATTERN, CONNECT_CLIENTS, normalizeHostName, type ConnectClient, type ExchangeConnectCodeResponse } from '@synapstor/shared'
import { installAgentsGuide, type Log } from './commands.js'
import { isRecord, updateJsonFile } from './config-file.js'
import { forgetHookTokens, hookStorePath, installHooks, saveHookTokens } from './hooks.js'
import { CliError } from './project.js'
import { reachError, readHttpFailure, explainReachFailure } from './reach.js'

/**
 * `synapstor connect`: この端末のエージェントを、別の場所で動いている 1 つの Synapstor につなぐ。
 *
 * 端末ごとに Synapstor を入れる（init する）と DB が分かれて一元管理にならないので、端末側では
 * 「サーバーの /mcp への接続設定」と「AGENTS.md の節」だけを書く。トークンは画面で出した 1 回限りのコードと
 * 引き換えにサーバーから受け取り、クライアントの設定ファイルにだけ書く（画面にもシェルの履歴にも残さない）。
 * トークンはクライアントごとに分かれ、どれもこの端末の名前（host）に結び付く。ダッシュボードの端末別の表示と、
 * report_status で host を省いたときの既定値になる。
 */

export const SERVER_NAME = 'synapstor'

export interface ConnectEnv {
  home: string
  /** コマンドが PATH にあるか。 */
  which: (command: string) => boolean
  /** 外部コマンドを動かす（claude mcp add）。失敗は reject。 */
  run: (command: string, args: string[]) => Promise<void>
  fetch: typeof fetch
  hostname: () => string
  /** フックから起動するコマンド（node と synapstor の bin.js）。決められなければ null で、フックは登録しない。 */
  launcher: string[] | null
  /** Copilot CLI の設定の置き場所（COPILOT_HOME）。 */
  copilotHome?: string
}

export function defaultConnectEnv(): ConnectEnv {
  return {
    home: homedir(),
    which: onPath,
    run: runCommand,
    fetch,
    hostname,
    launcher: defaultLauncher(),
    copilotHome: process.env.COPILOT_HOME || undefined,
  }
}

/**
 * フックに書くコマンド。PATH の synapstor ではなく実体の絶対パスにする。フックは PATH を絞った環境で動くことがあり
 * （Gemini CLI は環境を消毒する）、Antigravity はコマンドを絶対パスで書くよう求めているため。
 */
function defaultLauncher(): string[] | null {
  const script = process.argv[1]
  if (!script) return null
  try {
    const real = realpathSync(script)
    return real.endsWith('.js') ? [process.execPath, real] : null
  } catch {
    return null
  }
}

export interface ConnectOptions {
  url: string
  code: string
  host?: string
  clients?: ConnectClient[]
  /** AGENTS.md を置くディレクトリ。null なら置かない。 */
  agentsDir: string | null
  insecureHttp?: boolean
  /** 各クライアントのフックを登録するか（既定 true）。 */
  hooks?: boolean
  log: Log
  env?: ConnectEnv
}

export interface ConnectResult {
  host: string
  mcpUrl: string
  configured: Array<{ client: ConnectClient; actor: string; where: string }>
  manual: Array<{ client: ConnectClient; actor: string }>
  hooks: Array<{ client: ConnectClient; where: string }>
}

export async function connectDevice(options: ConnectOptions): Promise<ConnectResult> {
  const env = options.env ?? defaultConnectEnv()
  const log = options.log
  const base = checkServerUrl(options.url, options.insecureHttp === true)
  const host = normalizeHostName(options.host ?? env.hostname())
  if (!host) throw new CliError('端末名を決められませんでした。--host <name>（小文字英数と - _）で指定してください。')
  const clients = options.clients && options.clients.length > 0 ? options.clients : detectClients(env)
  if (clients.length === 0) {
    // 交換の前に止めるので、コードは使われずに残る。同じコードのまま --client を足して打ち直せばよい
    throw new CliError(
      [
        'この端末にエージェントのクライアントが見つかりませんでした（PATH に無い、または設定のフォルダが無い）。',
        `--client で指定して、同じコマンドをもう一度実行してください（コードはまだ使われていません）。使えるもの: ${CONNECT_CLIENTS.join(' / ')}`,
        `  例: synapstor connect ${base} --code ${options.code} --client copilot-cli`,
        '一覧に無いクライアント（VS Code・Cursor など）は、画面の「エージェントをつなぐ」のクライアントごとの手順でつないでください。',
      ].join('\n'),
    )
  }
  for (const client of clients) {
    if (!(CONNECT_CLIENTS as readonly string[]).includes(client)) {
      throw new CliError(`--client「${client}」は使えません（${CONNECT_CLIENTS.join(' / ')}）。`)
    }
  }

  const exchanged = checkExchangeResponse(await exchangeCode(env.fetch, base, { code: options.code, host, clients }), base, clients)
  log(`${exchanged.mcp_url} につなぎます（端末名: ${exchanged.host}）`)
  if (exchanged.revoked > 0) log(`この端末の前のトークン ${exchanged.revoked} 本を取り消しました（つなぎ直しのため）。`)

  const result: ConnectResult = { host: exchanged.host, mcpUrl: exchanged.mcp_url, configured: [], manual: [], hooks: [] }
  for (const issued of exchanged.tokens) {
    let where: string | null
    try {
      where = await configureClient(issued.client, exchanged.mcp_url, issued.token, env, log)
    } catch (error) {
      // コードはもう使い終わっている。ここで止めると残りのトークンがどこにも出ないまま有効で残るので、手順に落として続ける
      log(`${issued.client}: 設定を書けませんでした（${(error as Error).message}）。`)
      manualSteps(log, issued.client, issued.token, [`MCP の URL: ${exchanged.mcp_url}`, `取り消すときは、サーバーで synapstor token revoke ${issued.id}`])
      where = null
    }
    if (where) {
      result.configured.push({ client: issued.client, actor: issued.actor, where })
      log(`✓ ${issued.client}（${issued.actor}）: ${where}`)
    } else {
      result.manual.push({ client: issued.client, actor: issued.actor })
    }
  }

  if (options.hooks !== false) installClientHooks(exchanged, env, log, result)
  // フックを付けずにつなぎ直したら、前の控え（取り消されたトークン）を残さない
  else forgetHookTokens(env.home, exchanged.tokens.map((t) => t.client))

  if (options.agentsDir) {
    log('')
    installAgentsGuide(options.agentsDir, log)
  }
  log('')
  log('エージェントに「Synapstor の describe_schema を呼んで」と頼み、kind の一覧が返ればつながっています。')
  log(`作業は状況の画面に「${exchanged.host}」として出ます。トークンを取り消すときは、サーバーで \`synapstor token list\` / \`synapstor token revoke <id>\`。`)
  return result
}

/**
 * 各クライアントのフックを登録する。フックはモデルを通らずに動くので、エージェントが report_status を呼び忘れても
 * セッションの開始・生存・終了が残り、作業フォルダの git の remote からプロジェクトにも結び付く。
 * フックが使うトークンは ~/.synapstor/connect.json（0600）に控える。登録に失敗しても接続そのものは済んでいるので止めない。
 */
function installClientHooks(exchanged: ExchangeConnectCodeResponse, env: ConnectEnv, log: Log, result: ConnectResult): void {
  log('')
  if (!env.launcher) {
    log('フックは登録しませんでした（synapstor の実体の場所が分からないため）。npm でインストールした synapstor から実行してください。')
    return
  }
  if (env.launcher.some((part) => /[\\/]_npx[\\/]/.test(part))) {
    log('注意: npx の一時フォルダの synapstor からフックを登録します。キャッシュが消えるとフックが黙って動かなくなるので、synapstor をインストールしてから connect し直してください。')
  }
  for (const issued of exchanged.tokens) {
    let where: string | null = null
    try {
      where = installHooks(issued.client, { home: env.home, launcher: env.launcher, copilotHome: env.copilotHome }, log)
    } catch (error) {
      log(`${issued.client}: フックを登録できませんでした（${(error as Error).message}）。`)
    }
    if (!where) continue
    result.hooks.push({ client: issued.client, where })
    log(`✓ ${issued.client} のフック: ${where}`)
    if (issued.client === 'codex') {
      log('  Codex は自分で書いたフックを確認してから動かします。codex を起動して /hooks で synapstor のフックを信頼してください。')
      const toml = join(env.home, '.codex', 'config.toml')
      if (existsSync(toml) && /^\s*\[\[?hooks[.\]]/m.test(readFileSync(toml, 'utf8'))) {
        log(`  ${toml} にも [hooks] があります。Codex は両方を読んで警告を出すので、どちらかにまとめてください。`)
      }
    }
  }
  // トークンの控えは、フックを登録できたクライアントの分だけ
  const hooked = new Set(result.hooks.map((h) => h.client))
  saveHookTokens(env.home, exchanged.mcp_url, exchanged.tokens.filter((t) => hooked.has(t.client)))
  forgetHookTokens(env.home, exchanged.tokens.filter((t) => !hooked.has(t.client)).map((t) => t.client))
  if (result.hooks.length > 0) {
    log(`フックのトークンは ${hookStorePath(env.home)} に控えました。外すときは \`synapstor hooks remove\`。`)
  }
}

/**
 * つなぎ先の URL。トークンが流れるので https が基本。ループバックの http は同じ端末なので許し、
 * LAN の http（閉じたネットワーク、decisions §14）は --insecure-http で明示したときだけ許す。
 */
export function checkServerUrl(value: string, insecureHttp: boolean): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new CliError(`URL「${value}」が読めません。例: synapstor connect https://kb.example.com --code XXXX-XXXX-XXXX`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new CliError('URL は https:// か http:// で始めてください。')
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (url.protocol === 'http:' && !loopback && !insecureHttp) {
    throw new CliError(
      'http の URL ではトークンが暗号化されずに流れます。信頼できる閉じたネットワークの中なら --insecure-http を付けてください（ふだんは https の公開 URL を使います）。',
    )
  }
  return url.origin
}

/** PATH と設定の置き場所から、この端末にあるクライアントを推す。 */
export function detectClients(env: ConnectEnv): ConnectClient[] {
  const found: ConnectClient[] = []
  if (env.which('claude')) found.push('claude-code')
  if (env.which('gemini')) found.push('gemini-cli')
  if (env.which('copilot') || existsSync(join(env.home, '.copilot'))) found.push('copilot-cli')
  if (existsSync(antigravityConfigPath(env.home))) found.push('antigravity')
  if (env.which('codex')) found.push('codex')
  return found
}

async function exchangeCode(
  doFetch: typeof fetch,
  base: string,
  body: { code: string; host: string; clients: ConnectClient[] },
): Promise<ExchangeConnectCodeResponse> {
  let response: Response
  try {
    response = await doFetch(new URL('/oauth/connect', base), {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw reachError(error, base, `${base} につながりません。`)
  }
  if (!response.ok) {
    const { failure } = await readHttpFailure(response)
    // 401 はコードの期限切れ。プロキシや別のサーバーが返した 401 と取り違えないよう、Synapstor の本文のときだけ
    if (failure.kind === 'unauthenticated') throw new CliError('コードが違うか、期限（10 分）が切れています。画面の「端末をつなぐ」でコードを出し直してください。')
    if (response.status === 404 && failure.code === 'NOT_FOUND') throw new CliError(`${base} はこの版の Synapstor ではないようです（/oauth/connect がありません）。サーバーを更新してください。`)
    throw new CliError(['トークンを受け取れませんでした。', ...explainReachFailure(failure, base)].join('\n'))
  }
  const data = (await response.json().catch(() => null)) as ExchangeConnectCodeResponse | null
  if (!data?.tokens || !data.mcp_url) throw new CliError(['トークンを受け取れませんでした（応答が Synapstor の形ではありません）。', ...explainReachFailure({ kind: 'not-synapstor', detail: `HTTP ${response.status}` }, base)].join('\n'))
  return data
}

const TOKEN_PATTERN = /^syn_[A-Za-z0-9_-]{16,200}$/

/**
 * サーバーの応答をそのまま設定ファイルや外部コマンドに渡さない。つなぎ先を名乗る別物（URL の打ち間違い・
 * 経路の途中）が、別の URL やシェルに解釈される文字を設定へ紛れ込ませられないよう、形を確かめる。
 * mcp_url はこちらが指定した origin の /mcp に限る（公開 URL を別のドメインにしている構成では、その URL で connect する）。
 */
export function checkExchangeResponse(data: ExchangeConnectCodeResponse, base: string, clients: ConnectClient[]): ExchangeConnectCodeResponse {
  let mcpUrl: URL
  try {
    mcpUrl = new URL(data.mcp_url)
  } catch {
    throw new CliError('サーバーの応答が不正です（mcp_url）。')
  }
  if (mcpUrl.origin !== base || mcpUrl.pathname !== '/mcp' || mcpUrl.search !== '' || mcpUrl.hash !== '') {
    throw new CliError(`サーバーが ${data.mcp_url} を返しました。つなぎ先（${base}）と違うため止めました。公開 URL でつないでください。`)
  }
  const host = normalizeHostName(data.host)
  if (!host || host !== data.host) throw new CliError('サーバーの応答が不正です（host）。')
  for (const issued of data.tokens) {
    if (!clients.includes(issued.client) || !TOKEN_PATTERN.test(issued.token) || !ACTOR_PATTERN.test(issued.actor) || !issued.actor.startsWith('agent:')) {
      throw new CliError('サーバーの応答が不正です（tokens）。')
    }
  }
  return { ...data, mcp_url: mcpUrl.toString(), host, revoked: typeof data.revoked === 'number' ? data.revoked : 0 }
}

/** 書けたら書いた場所を返す。書けなければ手順を表示して null。 */
async function configureClient(client: ConnectClient, mcpUrl: string, token: string, env: ConnectEnv, log: Log): Promise<string | null> {
  const authorization = `Bearer ${token}`
  switch (client) {
    case 'claude-code': {
      if (env.which('claude')) {
        // user スコープ（~/.claude.json）に書く。project スコープの .mcp.json はリポジトリに入りやすく、トークンを置く場所ではないため。
        // 同じ名前があると add が失敗するので、先に消す（無ければ失敗するが構わない）
        await env.run('claude', ['mcp', 'remove', '--scope', 'user', SERVER_NAME]).catch(() => undefined)
        try {
          await env.run('claude', ['mcp', 'add', '--transport', 'http', '--scope', 'user', SERVER_NAME, mcpUrl, '--header', `Authorization: ${authorization}`])
          return 'claude mcp add --scope user（~/.claude.json）'
        } catch {
          // 下の手順に落とす
        }
      }
      manualSteps(log, client, token, [`claude mcp add --transport http --scope user ${SERVER_NAME} ${mcpUrl} \\`, `  --header "Authorization: Bearer $SYNAPSTOR_TOKEN"`])
      return null
    }
    case 'gemini-cli': {
      const path = join(env.home, '.gemini', 'settings.json')
      // gemini mcp add --transport http が書くのと同じ形
      if (mergeMcpServer(path, { type: 'http', url: mcpUrl, headers: { Authorization: authorization } }, log)) return path
      manualSteps(log, client, token, [`gemini mcp add --scope user --transport http ${SERVER_NAME} ${mcpUrl} \\`, `  -H "Authorization: Bearer $SYNAPSTOR_TOKEN"`])
      return null
    }
    case 'copilot-cli': {
      // copilot mcp add --transport http が書くのと同じ形（~/.copilot/mcp-config.json）。tools は全部を許す既定に合わせる
      const path = join(env.home, '.copilot', 'mcp-config.json')
      if (mergeMcpServer(path, { type: 'http', url: mcpUrl, headers: { Authorization: authorization }, tools: ['*'] }, log)) return path
      manualSteps(log, client, token, [`copilot mcp add --transport http ${SERVER_NAME} ${mcpUrl} \\`, `  --header "Authorization: Bearer $SYNAPSTOR_TOKEN"`])
      return null
    }
    case 'antigravity': {
      const path = antigravityConfigPath(env.home)
      // Antigravity のリモートは serverUrl（httpUrl は使えない）。設定画面の View raw config で開くファイル
      if (existsSync(path) && mergeMcpServer(path, { serverUrl: mcpUrl, headers: { Authorization: authorization } }, log)) return path
      manualSteps(log, client, token, [
        `${path} の mcpServers に次を足す:`,
        JSON.stringify({ [SERVER_NAME]: { serverUrl: mcpUrl, headers: { Authorization: 'Bearer <上のトークン>' } } }),
      ])
      return null
    }
    case 'codex':
      // Codex は設定ファイルにトークンを書かず、環境変数から読ませる（~/.codex/config.toml の bearer_token_env_var）
      manualSteps(log, client, token, [
        `codex mcp add ${SERVER_NAME} --url ${mcpUrl} --bearer-token-env-var SYNAPSTOR_TOKEN`,
        '# シェルの起動ファイル（~/.bashrc など）か、パスワードマネージャーから SYNAPSTOR_TOKEN を入れて codex を起動する',
      ])
      return null
  }
}

function manualSteps(log: Log, client: ConnectClient, token: string, lines: string[]): void {
  log('')
  log(`${client}: 設定を自動では書けませんでした。次の手順で登録してください。`)
  log('  トークン（この 1 回だけ表示します。設定に入れたら控えは消してください）:')
  log(`    ${token}`)
  for (const line of lines) log(`  ${line}`)
}

export function antigravityConfigPath(home: string): string {
  return join(home, '.gemini', 'config', 'mcp_config.json')
}

/** JSON の設定ファイルの mcpServers.synapstor だけを書き換える。ほかの設定には触らない。 */
export function mergeMcpServer(path: string, server: Record<string, unknown>, log: Log): boolean {
  return updateJsonFile(
    path,
    (config) => {
      const servers = config.mcpServers
      config.mcpServers = { ...(isRecord(servers) ? servers : {}), [SERVER_NAME]: server }
    },
    log,
  )
}

function onPath(command: string): boolean {
  const names = process.platform === 'win32' ? [`${command}.cmd`, `${command}.exe`, command] : [command]
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    for (const name of names) if (existsSync(join(dir, name))) return true
  }
  return false
}

/** Windows でシェルを通すときに許す文字。URL（checkExchangeResponse で確かめた origin + /mcp）・固定の語・トークンだけを想定する。 */
const WINDOWS_SAFE_ARG = /^[A-Za-z0-9_:/.\-[\] ]+$/

function runCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolveRun, reject) => {
    // Windows の claude は .cmd で、Node は .cmd をシェル無しでは起動しない。そのときだけシェルを通すが、
    // cmd.exe が解釈する文字（" % ^ & | < > など）を含む引数は渡さずに断り、空白を含む引数（ヘッダ）は引用符で囲む
    const windows = process.platform === 'win32'
    if (windows) {
      const unsafe = args.find((arg) => !WINDOWS_SAFE_ARG.test(arg))
      if (unsafe !== undefined) {
        reject(new Error('refusing to pass an argument with shell metacharacters through cmd.exe'))
        return
      }
    }
    const finalArgs = windows ? args.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg)) : args
    execFile(windows ? `${command}.cmd` : command, finalArgs, { shell: windows, timeout: 60_000 }, (error) => (error ? reject(error) : resolveRun()))
  })
}

// --- connect-code（サーバー側） ------------------------------------------------------

/**
 * 動いている serve に、端末をつなぐコードを出してもらう（POST /api/connect-codes）。画面の「端末をつなぐ」と同じ。
 * 画面を開けないサーバー（ssh だけ）から、別の端末をつなぐときに使う。人のトークンで、ループバックからだけ通る。
 */
export async function requestConnectCode(input: {
  url: string
  token: string
  host?: string
  fetch?: typeof fetch
}): Promise<{ code: string; expires_at: string; command: string; host: string | null }> {
  const doFetch = input.fetch ?? fetch
  let response: Response
  try {
    response = await doFetch(new URL('/api/connect-codes', input.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${input.token}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(input.host ? { host: input.host } : {}),
    })
  } catch (error) {
    throw reachError(error, input.url, `${input.url} の serve につながりません。`)
  }
  if (!response.ok) {
    const { failure } = await readHttpFailure(response)
    if (failure.kind === 'unauthenticated') throw new CliError('トークンが無効です。人のトークンを SYNAPSTOR_TOKEN に入れてください。')
    throw new CliError(['コードを出せませんでした。', ...explainReachFailure(failure, input.url)].join('\n'))
  }
  const data = (await response.json().catch(() => null)) as { code?: string; expires_at?: string; command?: string; host?: string | null } | null
  if (!data?.code || !data.expires_at || !data.command) throw new CliError('コードを出せませんでした（応答が Synapstor の形ではありません）。')
  return { code: data.code, expires_at: data.expires_at, command: data.command, host: data.host ?? null }
}
