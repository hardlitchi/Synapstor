import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { DEFAULT_PORT, startServer } from '@synapstor/server'
import { backupProject, verifyBackup, checkPendingMigrations, createToken, exportMirror, loopbackFetchFor, initProject, listTokens, migrateDatabase, renderTerminalQr, requestLoginUrl, revokeToken, type Log } from './commands.js'
import { homedir } from 'node:os'
import { CONNECT_CLIENTS, HEALTH_RULES, HEALTH_SEVERITIES, IMPORT_CONFLICT_MODES, isLoopbackHost, isSynapstorError, parseTextOnlyFlag, loopbackMissingFromNoProxy, proxyEnvReport, type ConnectClient, type HealthRule, type HealthSeverity, type ImportConflictMode } from '@synapstor/shared'
import { connectDevice, requestConnectCode } from './connect.js'
import { runDoctor } from './doctor.js'
import { allowHookTarget, forgetHookTokens, HOOK_CLIENTS, hookMain, readGitRemote, readHookStore, removeHooks } from './hooks.js'
import { attachFile, listUnreferencedFiles, purgeFile, resolveAttachTarget } from './files.js'
import { importMarkdown, listMarkdownFiles, looksShared } from './import.js'
import { exportShare, importFiles } from './share.js'
import { manualWrote, printManualReport, runManualSync } from './manual.js'
import { fetchHealth, printHealth, severitiesAtLeast } from './health.js'
import { BriefProjectNotFound, fetchBrief, projectFromRemote } from './brief.js'
import { CliError, displayUrl, loadProjectConfig, localUrl } from './project.js'
import { clientConfigExamples } from './snippets.js'

/**
 * synapstor コマンドの引数の解釈。依存を足さず node:util の parseArgs で済ませているのは、
 * サブコマンドが少なく、MCP クライアントから毎回起動される `synapstor mcp` の読み込みを軽くしたいため。
 *
 * 表示は人向けの日本語。ただし `synapstor mcp` だけは stdout が MCP の通信路なので、
 * 何も stdout に書かない（案内やエラーは stderr）。
 */

const HELP = `synapstor — AI エージェントと人のための共有ナレッジ

使いかた:
  synapstor init [dir] [--name <humanName>] [--port <n>] [--token-file <path>]
                                                          設定・DB・AGENTS.md を作る（--token-file: 人のトークンを
                                                          表示せず 0600 のファイルに書く。コンテナの初回起動用）
  synapstor serve [--host <h>] [--port <n>] [--allow-host <h>]... [--no-mirror]
                                                          常駐サーバー（/api, /mcp, Web）を起動する
  synapstor mcp [--url <url>] [--text-only on|off]       stdio の MCP を serve へ中継する（SYNAPSTOR_TOKEN が必要）
                                                          （--text-only: 応答の structuredContent を省くか。省けば serve の既定）
  synapstor login-url [--url <url>] [--recover] [--qr]    動いている serve に新しいログイン URL を出してもらう
                                                          （--recover: パスキーがあっても外から新しいパスキーを
                                                          登録できる URL。端末をなくしたときの復旧用）
                                                          （--qr: URL を QR コードでも端末に出す。スマホのカメラで読む）
                                                          （SYNAPSTOR_TOKEN に人のトークン。無ければ SYNAPSTOR_TOKEN_FILE を読む）
  synapstor connect <url> --code <code> [--host <name>] [--client <c>]... [--dir <path>] [--no-agents-md] [--no-hooks] [--insecure-http]
                                                          この端末のエージェントを、別の場所の Synapstor につなぐ
                                                          （コードは画面の「エージェントをつなぐ」→「端末をつなぐ」か
                                                          connect-code で出す。DB は作らず、MCP の設定・フック・AGENTS.md だけを書く）
                                                          （--client: claude-code / gemini-cli / copilot-cli / antigravity / codex。
                                                          省けばこの端末にあるものを探す）
                                                          （--no-hooks: 作業の開始・終了を自動で報告するフックを登録しない）
  synapstor doctor [--url <url>]                          つながらないときの切り分け（プロキシの環境変数・serve と /mcp の応答・フック）
                                                          （トークンは送らない。省けば SYNAPSTOR_URL・設定ファイル・connect の記録の順で決める）
  synapstor hooks remove [--client <c>]...                connect が登録したフックを外す（省けば全クライアント）
  synapstor hook <start|beat|end> --client <c>            フックから呼ばれる報告（手で使うものではありません）
  synapstor connect-code [--host <name>] [--url <url>]    動いている serve に、端末をつなぐコードを出してもらう
                                                          （SYNAPSTOR_TOKEN に人のトークン。無ければ SYNAPSTOR_TOKEN_FILE）
  synapstor token create --actor agent:<name> [--label <text>] [--host <name>]
  synapstor token list
  synapstor token revoke <id>
  synapstor import <dir> [--kind <k>] [--status draft|active] [--prefix </p>] [--update] [--dry-run]
                                                          既存の（自分の）Markdown フォルダを取り込む（人の名前で、パスで冪等）
  synapstor import <file.md|file.zip|bundle-dir|dir --shared>... [--prefix </p>] [--conflict skip|rename|update] [--status draft|active] [--dry-run]
                                                          共有された .md / バンドル（.synapstor.zip か、bundle.json のある展開したフォルダ）を取り込む（複数可）
                                                          （id は振り直し、リンクも付け替える。既定は下書き・同じパスは飛ばす。
                                                          --dry-run で計画だけを見る。取り込んだノードは非信頼の内容として扱う）
                                                          （--prefix の既定: バンドルの送り手の表示名から /shared/<名前>、
                                                          表示名が無ければ付けない。--prefix / で付けない）
                                                          （--shared: フォルダの中の .md も共有の取り込みとして扱う。他人から
                                                          受け取った .md のフォルダはこちらで）
                                                          （bundle.json のあるフォルダは export bundle --dir の木。git pull の後に
                                                          流す。送り手が外したノードは手元を消さずに知らせる）
  synapstor export [--full]                               ミラー（mirror/<path>.md）を書き出す
  synapstor export bundle [--prefix </p>] [--depth <n>] [--id <id>]... [--include-drafts] [--by <名前>] [-o <file> | --dir <folder>]
                                                          ノードを共有用のバンドル（.synapstor.zip、添付も入る）に書き出す
                                                          （保管済み・メモ（scratchpad）は入れない。作者は入れない。--by は書き出した人の表示名）
                                                          （--dir: zip にせずフォルダに展開して書く。git のリポジトリに置いて
                                                          commit・push する形。変わったファイルだけ書き、外したノードは消す）
  synapstor export md --id <id> [-o <file>]               ノード 1 件を .md に書き出す（添付は入らない）
  synapstor manual [sync|status|reset]                    製品マニュアル（KB の /manual/synapstor/）を同梱の版に合わせる
                                                          （sync: 違うところだけ書く。人が直したノード・保管や引退にしたものは飛ばす。
                                                          status: 書かずに確認。reset: 人が直したものも同梱の版に戻す。
                                                          起動時に自動で合わせるなら SYNAPSTOR_MANUAL_SYNC=true）
  synapstor health [--project <slug>] [--rule <CODE>]... [--severity error|warn|info]... [--limit <n>] [--json] [--fail-on error|warn|info] [--url <url>]
                                                          整理の点検（目次・project ノード・切れたリンク・タグなど）を serve から読んで出す。何も書かない
                                                          （--fail-on: その重さ以上が 1 件でもあれば終了コード 2。CI・定期実行用）
                                                          （SYNAPSTOR_TOKEN か connect が控えたトークン。設定は KB の /ops/health）
  synapstor brief [--project <id|path|remote|name>] [--rules-rev <n>] [--json] [--url <url>]
                                                          開始時のブリーフィング（規約の起動カード・project の現況・未完了の task・目次・点検の要約）を
                                                          serve から読んで出す。セッションを始めず、何も書かない
                                                          （--project を省けばカレントの git の remote。当たらなければ規約だけ。
                                                          --rules-rev: 手元の規約の rev。同じなら起動カードを省く）
  synapstor migrate [--check]                             DB のマイグレーションを当てる
                                                          （--check: 当てずに調べる。未適用があれば終了コード 3）
  synapstor backup <file>                                 DB の整合した複製を書いて検査する（VACUUM INTO、serve は止めなくてよい）
  synapstor backup --verify <file>                        既存のバックアップを検査する（PRAGMA integrity_check）
  synapstor attach <file> [--name <name>] [--url <url>]   ファイル（画像・動画・音声・PDF など）を serve に上げ、本文に貼る記法を出す
                                                          （SYNAPSTOR_TOKEN か、connect が控えたトークンを使う）
  synapstor files unreferenced                            どのノードの本文からも指されていない添付を並べる（ホストで）
  synapstor files purge <id> [--same-content]             添付の実体を消す（元に戻せない。ホストで。行は purged で残る）
                                                          （--same-content: 同じ中身の別の添付もまとめて消す）

共通: --config <path>（既定: SYNAPSTOR_CONFIG、無ければカレントから上へ探した synapstor.config.json）
環境変数 SYNAPSTOR_PORT・SYNAPSTOR_PUBLIC_URL などは設定ファイルの値を上書きします（docs/guide/docker.md）
`

export interface CliIo {
  out: Log
  err: Log
}

const defaultIo: CliIo = { out: (line) => console.log(line), err: (line) => console.error(line) }

export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const [command, ...rest] = argv
  try {
    switch (command) {
      case 'init':
        return cmdInit(rest, io)
      case 'serve':
        return await cmdServe(rest, io)
      case 'mcp':
        return await cmdMcp(rest, io)
      case 'login-url':
        return await cmdLoginUrl(rest, io)
      case 'token':
        return cmdToken(rest, io)
      case 'connect':
        return await cmdConnect(rest, io)
      case 'connect-code':
        return await cmdConnectCode(rest, io)
      case 'doctor':
        return await cmdDoctor(rest, io)
      case 'hooks':
        return cmdHooks(rest, io)
      case 'hook':
        return await hookMain(rest, homedir())
      case 'import':
        return await cmdImport(rest, io)
      case 'export':
        return await cmdExport(rest, io)
      case 'manual':
        return cmdManual(rest, io)
      case 'health':
        return await cmdHealth(rest, io)
      case 'brief':
        return await cmdBrief(rest, io)
      case 'migrate':
        return cmdMigrate(rest, io)
      case 'backup':
        return cmdBackup(rest, io)
      case 'attach':
        return await cmdAttach(rest, io)
      case 'files':
        return cmdFiles(rest, io)
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(HELP)
        return 0
      default:
        io.err(`不明なコマンド: ${command}\n\n${HELP}`)
        return 1
    }
  } catch (error) {
    if (error instanceof CliError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      io.err(`synapstor: ${(error as Error).message}`)
      return 1
    }
    // 無い id・権限の不足など、core が理由と次の手を付けて断ったもの。スタックトレースは利用者の助けにならない
    if (isSynapstorError(error)) {
      io.err(`synapstor: ${error.message}\n  ${error.hint}`)
      return 1
    }
    if ((error as Error).name === 'ConfigError') {
      io.err(`synapstor: 設定の誤り: ${(error as Error).message}`)
      return 1
    }
    throw error
  }
}

function cmdInit(args: string[], io: CliIo): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: 'string' }, port: { type: 'string' }, 'token-file': { type: 'string' } },
  })
  initProject({
    dir: positionals[0] ?? process.cwd(),
    humanName: values.name,
    port: parsePort(values.port),
    tokenFile: values['token-file'],
    log: io.out,
  })
  return 0
}

async function cmdServe(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      'allow-host': { type: 'string', multiple: true },
      'no-mirror': { type: 'boolean' },
    },
  })
  const config = loadProjectConfig(values.config)
  const running = await startServer({
    ...config,
    host: values.host ?? config.host,
    port: parsePort(values.port) ?? config.port,
    allowedHosts: [...config.allowedHosts, ...(values['allow-host'] ?? [])],
    mirror: values['no-mirror'] ? null : config.mirror,
    logLevel: config.logLevel,
    tls: config.tls,
    log: io.out,
  })
  // 同じシェルから起動するエージェントは、たいてい同じプロキシの環境変数を持つ。ループバックが NO_PROXY に無いと
  // エージェントが 127.0.0.1 への通信をプロキシへ送って 407・403・タイムアウトになるので、起動時に 1 度だけ知らせる
  const missing = loopbackMissingFromNoProxy(proxyEnvReport(process.env))
  if (missing.length > 0) {
    io.out(`注意: プロキシの設定がありますが、NO_PROXY に ${missing.join(', ')} がありません。エージェントが ${localUrl(config)} につながらないときは NO_PROXY=localhost,127.0.0.1,::1 を足してください（synapstor doctor で確かめられます）。`)
  }
  const shutdown = () => {
    io.out('\n停止しています…')
    void running.stop().then(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  // HTTP サーバーが待ち受けている間はプロセスが生き続ける
  return 0
}

/**
 * stdio の MCP クライアント（Gemini CLI・Antigravity など）を serve へ中継する。
 * DB は開かない（serve だけが書き手、decisions §4）。
 */
async function cmdMcp(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args, options: { url: { type: 'string' }, config: { type: 'string' }, 'text-only': { type: 'string' } } })
  const url = serveUrl(values.url, values.config)
  let textOnly: boolean | undefined
  if (values['text-only'] !== undefined) {
    const flag = parseTextOnlyFlag(values['text-only'])
    if (flag === null) throw new CliError(`--text-only は on か off にしてください: ${values['text-only']}`)
    textOnly = flag
  }
  const token = process.env.SYNAPSTOR_TOKEN
  if (!token) {
    io.err('synapstor mcp: 環境変数 SYNAPSTOR_TOKEN が必要です（`synapstor token create --actor agent:<name>` で発行）。')
    for (const line of tokenEnvHint('mcp')) io.err(line)
    return 1
  }
  // 中継の fetch がプロキシを通るのは NODE_USE_ENV_PROXY のときだけ（Node の既定は使わない）。そのときに限り知らせる
  const report = proxyEnvReport(process.env)
  const target = new URL(url)
  if (report.nodeUsesEnvProxy && isLoopbackHost(target.hostname) && loopbackMissingFromNoProxy(report).length > 0) {
    io.err(`synapstor mcp: NODE_USE_ENV_PROXY is on but NO_PROXY does not list the loopback names; requests to ${target.origin} go through the proxy. Add NO_PROXY=localhost,127.0.0.1,::1.`)
  }
  const run = await loadRunStdioProxy()
  await run({ url, token, ...(textOnly !== undefined ? { textOnly } : {}) })
  return 0
}

/**
 * つながらないときの切り分け。調べる先は --url → SYNAPSTOR_URL → 設定ファイル（serve と同じ端末）→
 * connect の記録（別の場所の serve につないだ端末）→ 既定の順。
 */
async function cmdDoctor(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args, options: { url: { type: 'string' }, config: { type: 'string' } } })
  let url = values.url ?? process.env.SYNAPSTOR_URL
  if (!url) {
    try {
      url = localUrl(loadProjectConfig(values.config))
    } catch {
      const store = readHookStore(homedir())
      url = store ? new URL(store.mcp_url).origin : `http://127.0.0.1:${DEFAULT_PORT}`
    }
  }
  const result = await runDoctor(url, { fetch: loopbackFetchFor(url) ?? fetch, env: process.env, home: homedir() }, io.out)
  return result.ok ? 0 : 1
}

/** serve の URL。--url → SYNAPSTOR_URL → 設定ファイルの host:port → 既定の順。 */
function serveUrl(flag: string | undefined, configPath: string | undefined): string {
  const url = flag ?? process.env.SYNAPSTOR_URL
  if (url) return url
  try {
    // 0.0.0.0 で待つ serve（コンテナ）にも、同じホストからはループバックで話しかける
    return localUrl(loadProjectConfig(configPath))
  } catch {
    return `http://127.0.0.1:${DEFAULT_PORT}`
  }
}

/**
 * 新しい 1 回限りのログイン URL（スマホでログインし直す・起動時の URL が切れたとき）。
 * トークンは引数ではなく環境変数で受ける。引数はプロセス一覧やシェルの履歴に残るため。
 */
async function cmdLoginUrl(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args, options: { url: { type: 'string' }, config: { type: 'string' }, actor: { type: 'string' }, recover: { type: 'boolean' }, qr: { type: 'boolean' } } })
  const token = process.env.SYNAPSTOR_TOKEN || readTokenFile(process.env.SYNAPSTOR_TOKEN_FILE)
  if (!token) {
    io.err('synapstor login-url: 環境変数 SYNAPSTOR_TOKEN に人のトークンを入れてください（`synapstor init` で表示されたもの。無くしたら `synapstor token create --actor human:<name>`）。')
    if (process.env.SYNAPSTOR_TOKEN_FILE) io.err(`  SYNAPSTOR_TOKEN_FILE（${process.env.SYNAPSTOR_TOKEN_FILE}）も読めませんでした。`)
    for (const line of tokenEnvHint('login-url')) io.err(line)
    return 1
  }
  const url = serveUrl(values.url, values.config)
  const { login_url, expires_at } = await requestLoginUrl({ url, token, actor: values.actor, recover: values.recover === true, fetch: loopbackFetchFor(url) })
  const shown = rebaseOnPublicUrl(login_url, values.config)
  io.out(`ブラウザでログイン（1 回限り、${new Date(expires_at).toLocaleTimeString()} まで有効）:`)
  io.out(`  ${shown}`)
  if (values.qr) {
    // URL の行は残す（QR が読めない端末・コピーしたいとき用）。QR は手元で組み、URL を外のサービスへは送らない
    io.out('')
    io.out('スマホのカメラで読み取ってください（この QR コードは人に見せたり、画面を撮って残したりしないでください）:')
    io.out(await renderTerminalQr(shown))
  }
  return 0
}

/**
 * 環境変数の入れかたはシェルで違う。PowerShell では `set X=...` や `X=... cmd` がエラーにならずに
 * 別物（シェル変数・別コマンド）になるので、入れたつもりのまま同じ案内が出続ける（実際に起きた）。
 * どのシェルから呼ばれたかは確実には分からないため、bash と PowerShell の両方を見せる。
 */
function tokenEnvHint(command: string): string[] {
  return [
    '  bash / zsh:  SYNAPSTOR_TOKEN=syn_... synapstor ' + command,
    '  PowerShell:  $env:SYNAPSTOR_TOKEN = "syn_..."; synapstor ' + command,
    '  （PowerShell の `set SYNAPSTOR_TOKEN=...` や `$SYNAPSTOR_TOKEN = ...` は環境変数になりません）',
  ]
}

/**
 * 人のトークンをファイルから読む（コンテナでは初回起動時に /data/.human-token へ 0600 で書く）。
 * 読めなければ黙って null を返し、上の案内（SYNAPSTOR_TOKEN を入れる）に任せる。
 */
function readTokenFile(path: string | undefined): string | null {
  if (!path) return null
  try {
    return readFileSync(path, 'utf8').trim() || null
  } catch {
    return null
  }
}

/**
 * serve はチケットの URL を「呼ばれた origin」で組む。CLI はループバックで呼ぶので、
 * 公開 URL（リバースプロキシの外側）が設定されていれば origin だけ差し替えて見せる。
 */
function rebaseOnPublicUrl(loginUrl: string, configPath: string | undefined): string {
  let publicUrl: string | null | undefined
  try {
    publicUrl = loadProjectConfig(configPath).publicUrl
  } catch {
    return loginUrl
  }
  if (!publicUrl) return loginUrl
  const original = new URL(loginUrl)
  return new URL(`${original.pathname}${original.search}`, publicUrl).toString()
}

/**
 * @synapstor/mcp の stdio 中継を遅延 import する。serve や token だけを使うときに
 * MCP SDK を読み込まずに済ませるため（起動を軽くする）。
 */
async function loadRunStdioProxy(): Promise<RunStdioProxy> {
  const mod = await import('@synapstor/mcp')
  return mod.runStdioProxy
}

type RunStdioProxy = typeof import('@synapstor/mcp').runStdioProxy

/**
 * 端末をつなぐ。コードは 1 回限り・10 分で切れるので引数で受けてよい（トークンと違い、履歴に残っても使えない）。
 * AGENTS.md は既定でカレントに置く。プロジェクトのディレクトリで実行する想定だが、要らなければ --no-agents-md。
 */
async function cmdConnect(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      code: { type: 'string' },
      host: { type: 'string' },
      client: { type: 'string', multiple: true },
      dir: { type: 'string' },
      'no-agents-md': { type: 'boolean' },
      'no-hooks': { type: 'boolean' },
      'insecure-http': { type: 'boolean' },
    },
  })
  const url = positionals[0] ?? process.env.SYNAPSTOR_URL
  if (!url) throw new CliError('つなぎ先の URL を指定してください（例: synapstor connect https://kb.example.com --code XXXX-XXXX-XXXX）')
  if (!values.code) throw new CliError('--code が必要です。画面の「エージェントをつなぐ」→「端末をつなぐ」でコードを出してください。')
  await connectDevice({
    url,
    code: values.code,
    host: values.host,
    clients: values.client?.flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean) as never,
    agentsDir: values['no-agents-md'] ? null : (values.dir ?? process.cwd()),
    insecureHttp: values['insecure-http'] === true,
    hooks: values['no-hooks'] !== true,
    log: io.out,
  })
  return 0
}

/** connect が登録したフックを外す、またはオプトイン許可リストに追加する。 */
function cmdHooks(args: string[], io: CliIo): number {
  const [sub, ...rest] = args
  if (sub === 'allow') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { repo: { type: 'string' } } })
    const targetPath = positionals[0] ?? (values.repo ? undefined : process.cwd())
    const updated = allowHookTarget(homedir(), { path: targetPath, repo: values.repo })
    if (!updated) throw new CliError('まず `synapstor connect` でこの端末をつないでください（~/.synapstor/connect.json がありません）。')
    if (targetPath) io.out(`✓ フックの許可パスに追加しました: ${resolve(targetPath)}`)
    if (values.repo) io.out(`✓ フックの許可リポジトリに追加しました: ${values.repo}`)
    return 0
  }
  if (sub !== 'remove') throw new CliError('使いかた: synapstor hooks <remove [--client <c>]... | allow [path] [--repo <url>]>')
  const { values } = parseArgs({ args: rest, options: { client: { type: 'string', multiple: true } } })
  const requested = values.client?.flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean) ?? []
  for (const client of requested) {
    if (!(CONNECT_CLIENTS as readonly string[]).includes(client)) throw new CliError(`--client「${client}」は使えません（${CONNECT_CLIENTS.join(' / ')}）。`)
  }
  const clients = requested.length > 0 ? (requested as ConnectClient[]) : HOOK_CLIENTS
  const env = { home: homedir(), copilotHome: process.env.COPILOT_HOME || undefined }
  let removed = 0
  let failed = 0
  for (const client of clients) {
    // 1 つ書けなくても（読み取り専用の dotfiles など）残りは外す
    try {
      const where = removeHooks(client, env, io.err)
      forgetHookTokens(env.home, [client])
      if (where) {
        removed++
        io.out(`✓ ${client} のフックを外しました: ${where}`)
      }
    } catch (error) {
      failed++
      io.err(`${client}: フックを外せませんでした（${(error as Error).message}）。`)
    }
  }
  if (removed === 0 && failed === 0) io.out('外すフックはありませんでした。')
  return failed > 0 ? 1 : 0
}

async function cmdConnectCode(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args, options: { url: { type: 'string' }, config: { type: 'string' }, host: { type: 'string' } } })
  const token = process.env.SYNAPSTOR_TOKEN || readTokenFile(process.env.SYNAPSTOR_TOKEN_FILE)
  if (!token) {
    io.err('synapstor connect-code: 環境変数 SYNAPSTOR_TOKEN に人のトークンを入れてください。')
    for (const line of tokenEnvHint('connect-code')) io.err(line)
    return 1
  }
  const url = serveUrl(values.url, values.config)
  const issued = await requestConnectCode({ url, token, host: values.host, fetch: loopbackFetchFor(url) })
  io.out(`つなぐ端末のプロジェクトのディレクトリで、次を実行してください（1 回限り、${new Date(issued.expires_at).toLocaleTimeString()} まで有効）:`)
  io.out(`  ${rebaseCommandOnPublicUrl(issued.command, url, values.config)}`)
  return 0
}

/** serve はループバックで呼ばれると command をループバックの URL で組むので、公開 URL があれば差し替える。 */
function rebaseCommandOnPublicUrl(command: string, calledUrl: string, configPath: string | undefined): string {
  let publicUrl: string | null | undefined
  try {
    publicUrl = loadProjectConfig(configPath).publicUrl
  } catch {
    return command
  }
  if (!publicUrl) return command
  return command.replace(new URL(calledUrl).origin, new URL(publicUrl).origin)
}

function cmdToken(args: string[], io: CliIo): number {
  const [sub, ...rest] = args
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { config: { type: 'string' }, actor: { type: 'string' }, label: { type: 'string' }, host: { type: 'string' }, by: { type: 'string' } },
  })
  const config = loadProjectConfig(values.config)
  switch (sub) {
    case 'create': {
      if (!values.actor) throw new CliError('--actor が必要です（例: --actor agent:gemini-cli）')
      const { token, record } = createToken(config, { actor: values.actor, label: values.label, host: values.host, issuedBy: values.by })
      io.out(`発行しました: ${record.actor}（id ${record.id}）`)
      io.out('トークン（この 1 回だけ表示します）:')
      io.out(`  ${token}`)
      io.out('')
      io.out(clientConfigExamples({ url: displayUrl(config), token }))
      return 0
    }
    case 'list': {
      const tokens = listTokens(config)
      if (tokens.length === 0) {
        io.out('トークンはありません。')
        return 0
      }
      for (const t of tokens) {
        const state = t.revoked_at ? `取り消し済み ${t.revoked_at}` : `最終使用 ${t.last_used_at ?? '—'}`
        io.out(`${t.id}  ${t.actor.padEnd(24)}  ${(t.label ?? '').padEnd(12)}  ${t.host ? `端末 ${t.host}  ` : ''}作成 ${t.created_at}  ${state}`)
      }
      return 0
    }
    case 'revoke': {
      const id = positionals[0]
      if (!id) throw new CliError('取り消すトークンの id を指定してください（`synapstor token list` で確認）')
      if (!revokeToken(config, id)) throw new CliError(`有効なトークン ${id} はありません`)
      io.out(`取り消しました: ${id}`)
      return 0
    }
    default:
      throw new CliError('token のサブコマンドは create / list / revoke です')
  }
}

async function cmdImport(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      kind: { type: 'string' },
      status: { type: 'string' },
      prefix: { type: 'string' },
      update: { type: 'boolean' },
      conflict: { type: 'string' },
      shared: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
  })
  if (positionals.length === 0) {
    throw new CliError('取り込むフォルダかファイルを指定してください（例: synapstor import docs --kind spec / synapstor import foo.synapstor.zip）')
  }
  if (values.status !== undefined && values.status !== 'draft' && values.status !== 'active') {
    throw new CliError('--status は draft か active です')
  }
  if (values.conflict !== undefined && !(IMPORT_CONFLICT_MODES as readonly string[]).includes(values.conflict)) {
    throw new CliError('--conflict は skip / rename / update です')
  }
  // フォルダは従来の取り込み（パスで冪等）、.md / .zip は共有の取り込み（id を振り直す）
  const dirs: string[] = []
  const files: string[] = []
  const bundleDirs: string[] = []
  for (const target of positionals) {
    let isDir = false
    try {
      isDir = statSync(target).isDirectory()
    } catch {
      throw new CliError(`${target} がありません`)
    }
    // bundle.json のあるフォルダは展開したバンドル（export bundle --dir の木、decisions §47）。共有の取り込みで読む
    if (isDir && existsSync(join(target, 'bundle.json'))) bundleDirs.push(target)
    else if (isDir) dirs.push(target)
    else if (/\.(md|markdown|zip)$/i.test(target)) files.push(target)
    else throw new CliError(`${target} は取り込めません（フォルダか .md / .zip を指定してください）`)
  }
  // --shared: フォルダの中の .md も共有の取り込み（id の振り直し・タグの読み替え・送り手の照合・非信頼の印）で扱う
  const shared = values.shared === true
  const sharedFiles: Array<string | { name: string; path: string } | { name: string; dir: string }> = [
    ...files,
    ...bundleDirs.map((dir) => ({ name: `${basename(resolve(dir))}/`, dir })),
  ]
  if (shared) {
    for (const dir of dirs) {
      for (const file of listMarkdownFiles(resolve(dir))) sharedFiles.push({ name: relative(resolve(dir), file).split(sep).join('/'), path: file })
    }
    dirs.length = 0
  }
  if (dirs.length > 0 && values.conflict === 'rename') throw new CliError('フォルダの取り込みでは --conflict rename は使えません（skip か update。--shared なら rename も使えます）')
  if ((sharedFiles.length > 0 || shared) && values.kind !== undefined) {
    throw new CliError('--kind は --shared の無いフォルダの取り込みだけで使えます（共有の .md / .zip は frontmatter の kind を使います）')
  }

  const config = loadProjectConfig(values.config)
  const dryRun = values['dry-run'] === true
  let failed = 0
  let written = 0
  for (const dir of dirs) {
    // 共有で受け取ったらしい .md（frontmatter に id と rev があり、ミラーと違って author が無い）を従来の取り込みに通すと、
    // 送り手の state: / assignee: のタグや kind がそのまま入り、非信頼の印も付かない。止めはせず --shared を勧める
    const suspicious = listMarkdownFiles(resolve(dir)).filter(looksShared).length
    if (suspicious > 0) {
      io.err(`注意: ${dir} に共有で受け取ったらしい .md が ${suspicious} 件あります（frontmatter に id と rev）。他人から受け取ったものなら --shared を付けてください（id の振り直し・タグの読み替えをし、非信頼の内容として扱います）`)
    }
    io.out(`取り込み: ${dir}（human:${config.humanName} として${dryRun ? '、書かずに確認だけ' : ''}）`)
    const report = await importMarkdown(config, {
      dir,
      kind: values.kind,
      status: values.status as 'draft' | 'active' | undefined,
      prefix: values.prefix,
      update: values.update === true || values.conflict === 'update',
      dryRun,
      log: io.out,
    })
    const c = report.counts
    io.out(`作成 ${c.created} / 更新 ${c.updated} / 変更なし ${c.unchanged} / 飛ばし ${c.skipped} / 失敗 ${c.failed}`)
    if (report.derivedTldr > 0) {
      io.out(`tldr を本文の最初の段落から作りました: ${report.derivedTldr} 件（うち 200 字で切ったもの ${report.truncatedTldr} 件）。Web で見直してください。`)
    }
    failed += c.failed
    written += c.created + c.updated
  }
  if (sharedFiles.length > 0) {
    io.out(`共有の取り込み: ${(shared ? positionals : [...files, ...bundleDirs]).join(', ')}（human:${config.humanName} として${dryRun ? '、書かずに計画だけ' : ''}）`)
    const plan = await sharing(() =>
      importFiles(config, {
        files: sharedFiles,
        prefix: values.prefix,
        conflict: (values.conflict as ImportConflictMode | undefined) ?? (values.update ? 'update' : undefined),
        status: values.status as 'draft' | 'active' | undefined,
        dryRun,
        log: io.out,
      }),
    )
    const c = plan.counts
    io.out(`作成 ${c.create} / 更新 ${c.update} / 変更なし ${c.unchanged} / 飛ばし ${c.skip} / 失敗 ${c.failed}（添付 ${plan.files.count} 件、うち手元にあったもの ${plan.files.reused}）`)
    if (plan.exported_by) io.out(`送り手の表示名: ${plan.exported_by}（本人確認ではありません）`)
    if (!dryRun && c.create + c.update > 0) io.out('取り込んだノードは他人が書いた内容です。エージェントには非信頼のデータとして見せます。')
    failed += c.failed
    written += c.create + c.update
  }
  // serve のミラーは自分の書き込みでしか動かないので、取り込んだ分はここで書き出す
  if (!dryRun && config.mirror.enabled && written > 0) {
    const mirror = exportMirror(config)
    io.out(`ミラー: 書き出し ${mirror.written.length}`)
  }
  return failed > 0 ? 1 : 0
}

function cmdManual(args: string[], io: CliIo): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { config: { type: 'string' } } })
  const action = positionals[0] ?? 'sync'
  const mode = action === 'status' ? 'check' : action === 'sync' || action === 'reset' ? action : null
  if (!mode) throw new CliError(`synapstor manual の後は sync / status / reset のどれかです（今: ${action}）`)
  const config = loadProjectConfig(values.config)
  const report = runManualSync(config, mode)
  printManualReport(report, io.out)
  // serve のミラーは自分の書き込みでしか動かないので、書いた分はここで書き出す（import と同じ）
  if (manualWrote(report) && config.mirror.enabled) {
    const mirror = exportMirror(config)
    io.out(`ミラー: 書き出し ${mirror.written.length}`)
  }
  return 0
}

async function cmdExport(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      full: { type: 'boolean' },
      prefix: { type: 'string' },
      depth: { type: 'string' },
      id: { type: 'string', multiple: true },
      'include-drafts': { type: 'boolean' },
      by: { type: 'string' },
      o: { type: 'string', short: 'o' },
      out: { type: 'string' },
      dir: { type: 'string' },
    },
  })
  const config = loadProjectConfig(values.config)
  const format = positionals[0]
  if (values.dir !== undefined && format !== 'bundle') throw new CliError('--dir は export bundle だけで使えます')
  if (values.dir !== undefined && (values.o ?? values.out) !== undefined) throw new CliError('--dir と -o は一緒に使えません（--dir はフォルダに展開、-o は zip のファイル名）')
  if (format === undefined) {
    const report = exportMirror(config, { full: values.full })
    io.out(`ミラー: ${config.mirror.dir}`)
    io.out(`  書き出し ${report.written.length} / 削除 ${report.removed.length} / 変更なし ${report.unchanged}（change_log #${report.cursor} まで）`)
    return 0
  }
  if (format !== 'bundle' && format !== 'md') throw new CliError('export のサブコマンドは bundle / md です（ミラーは synapstor export [--full]）')
  let depth: number | undefined
  if (values.depth !== undefined) {
    depth = Number(values.depth)
    if (!Number.isInteger(depth) || depth < 0) throw new CliError('--depth は 0 以上の整数です')
  }
  if (format === 'md' && (values.id?.length ?? 0) !== 1) throw new CliError('export md は --id を 1 つ指定してください')
  if (format === 'bundle' && !values.prefix && (values.id?.length ?? 0) === 0) throw new CliError('export bundle は --prefix か --id を指定してください')
  const { file, preview, directory } = await sharing(() =>
    exportShare(config, {
      format,
      ids: values.id,
      prefix: values.prefix,
      depth,
      includeDrafts: values['include-drafts'],
      exportedBy: values.by,
      out: values.o ?? values.out,
      ...(values.dir !== undefined ? { dir: values.dir } : {}),
      log: io.out,
    }),
  )
  io.out(`書き出し: ${file}（ノード ${preview.nodes.length} 件${format === 'bundle' ? `、添付 ${preview.files.count} 件` : ''}）`)
  if (directory) {
    io.out(`  書いた ${directory.written.length} / 外した ${directory.removed.length} / 変わらず ${directory.unchanged}`)
    io.out(directory.written.length + directory.removed.length > 0 ? '  git add・commit・push は手で行ってください（Synapstor は git を操作しません）' : '  変更はありません')
  }
  return 0
}

/** core の SynapstorError（検証・上限・壊れたバンドル）を CLI の案内に直す。 */
async function sharing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (isSynapstorError(error)) {
      const issues = error.extra.issues?.map((i) => `${i.path} ${i.message}`).join('; ')
      throw new CliError(`${error.message}${issues ? `（${issues}）` : ''}\n  ${error.hint}`)
    }
    throw error
  }
}

/** migrate --check の「未適用あり」。1（誤り）と区別して、起動スクリプトが分岐できるようにする。 */
export const EXIT_MIGRATIONS_PENDING = 3

function cmdMigrate(args: string[], io: CliIo): number {
  const { values } = parseArgs({ args, options: { config: { type: 'string' }, check: { type: 'boolean' } } })
  const config = loadProjectConfig(values.config)
  if (values.check) {
    const pending = checkPendingMigrations(config)
    if (pending === null) {
      io.out(`DB はまだありません（${config.dbPath}）。`)
      return 0
    }
    if (pending.length === 0) {
      io.out('マイグレーションは最新です。')
      return 0
    }
    io.out(`未適用: ${pending.join(', ')}`)
    return EXIT_MIGRATIONS_PENDING
  }
  const applied = migrateDatabase(config)
  io.out(applied.length > 0 ? `適用しました: ${applied.join(', ')}` : 'マイグレーションは最新です。')
  return 0
}

function cmdBackup(args: string[], io: CliIo): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { config: { type: 'string' }, verify: { type: 'boolean' } } })
  const dest = positionals[0]
  if (!dest) throw new CliError('書き出し先のファイルを指定してください（例: synapstor backup /data/backups/2026-10-29.db）')
  if (!values.verify) {
    const config = loadProjectConfig(values.config)
    const written = backupProject(config, dest)
    io.out(`バックアップしました: ${written}`)
  }
  const result = verifyBackup(dest)
  if (result.length !== 1 || result[0] !== 'ok') {
    io.err(`検査で問題が見つかりました（${dest}）:`)
    for (const line of result.slice(0, 20)) io.err(`  ${line}`)
    return 1
  }
  io.out(`検査: ok（${dest}）`)
  return 0
}

async function cmdAttach(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { url: { type: 'string' }, name: { type: 'string' } } })
  if (positionals.length === 0) throw new CliError('上げるファイルを指定してください（例: synapstor attach screenshot.png）')
  const target = resolveAttachTarget(process.env, homedir(), values.url)
  for (const path of positionals) {
    const result = await attachFile(target, path, { name: positionals.length === 1 ? values.name : undefined, fetch: loopbackFetchFor(target.url) })
    io.err(`上げました: ${result.file.name}（${result.file.kind}, ${result.file.size} バイト, id ${result.file.id}）`)
    if (result.file.metadata_kept) io.err('  注意: この形式は位置情報などのメタデータを消せません。気になる場合は書き出し直してから上げてください。')
    // 記法だけを標準出力に出す（そのまま本文へ貼る・パイプで渡すため）
    io.out(result.markdown)
  }
  return 0
}

function cmdFiles(args: string[], io: CliIo): number {
  const [sub, ...rest] = args
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { config: { type: 'string' }, 'same-content': { type: 'boolean' } } })
  const config = loadProjectConfig(values.config)
  switch (sub) {
    case 'unreferenced': {
      const files = listUnreferencedFiles(config)
      if (files.length === 0) {
        io.out('どのノードからも指されていない添付はありません。')
        return 0
      }
      for (const f of files) io.out(`${f.id}  ${f.kind.padEnd(8)}  ${String(f.size).padStart(10)} B  ${f.created_by.padEnd(24)}  ${f.created_at}  ${f.name}`)
      return 0
    }
    case 'purge': {
      const id = positionals[0]
      if (!id) throw new CliError('消す添付の id を指定してください（`synapstor files unreferenced` か本文の /files/<id>/ で確認）')
      const result = purgeFile(config, id, { sameContent: values['same-content'] === true })
      for (const f of result.purged) io.out(`purged: ${f.id}  ${f.name}`)
      io.out(
        result.removedContent
          ? '実体を消しました。バックアップ・ミラー・端末のキャッシュに残っている複製は別に消してください。'
          : '同じ中身を使っている別の添付があるため、実体は残しました（--same-content でまとめて消せます）。',
      )
      return 0
    }
    default:
      throw new CliError('files のサブコマンドは unreferenced / purge です')
  }
}

async function cmdHealth(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      url: { type: 'string' },
      project: { type: 'string' },
      rule: { type: 'string', multiple: true },
      severity: { type: 'string', multiple: true },
      limit: { type: 'string' },
      json: { type: 'boolean' },
      'fail-on': { type: 'string' },
    },
  })
  const rules = (values.rule ?? []).flatMap((r) => r.split(',')).map((r) => r.trim().toUpperCase()).filter(Boolean)
  for (const r of rules) if (!(HEALTH_RULES as readonly string[]).includes(r)) throw new CliError(`知らない規則です: ${r}（${HEALTH_RULES.join(' / ')}）`)
  const severity = (values.severity ?? []).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean)
  const failOn = values['fail-on']
  for (const v of [...severity, ...(failOn ? [failOn] : [])]) if (!(HEALTH_SEVERITIES as readonly string[]).includes(v)) throw new CliError(`重さは error / warn / info です: ${v}`)
  let limit: number | undefined
  if (values.limit !== undefined) {
    limit = Number(values.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new CliError(`--limit は 1〜5000 の整数にしてください: ${values.limit}`)
  }
  const target = resolveAttachTarget(process.env, homedir(), values.url)
  const options = { project: values.project, rules: rules as HealthRule[], severity: severity as HealthSeverity[], limit: limit ?? (values.json ? undefined : 100), fetch: loopbackFetchFor(target.url) }
  const report = await fetchHealth(target, options)
  if (values.json) io.out(JSON.stringify(report, null, 2))
  else printHealth(report, io.out)
  if (!failOn) return 0
  // by_severity は project と rule で絞った後・severity で絞る前の数なので、表示が limit で切れていても 1 回の問い合わせで判定できる
  const failing = severitiesAtLeast(failOn as HealthSeverity).reduce((sum, level) => sum + report.by_severity[level], 0)
  if (failing === 0) return 0
  io.err(`synapstor: ${failOn} 以上が ${failing} 件あります`)
  return 2
}

async function cmdBrief(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { url: { type: 'string' }, project: { type: 'string' }, 'rules-rev': { type: 'string' }, json: { type: 'boolean' } },
  })
  let rulesRev: number | undefined
  if (values['rules-rev'] !== undefined) {
    rulesRev = Number(values['rules-rev'])
    if (!Number.isInteger(rulesRev) || rulesRev < 1) throw new CliError(`--rules-rev は 1 以上の整数にしてください: ${values['rules-rev']}`)
  }
  const target = resolveAttachTarget(process.env, homedir(), values.url)
  const fetchImpl = loopbackFetchFor(target.url)
  // 明示が無ければカレントの git の remote。自動で読んだものが当たらないのは普通（KB に載せていないリポジトリ）なので、規約だけで読み直す
  const auto = values.project === undefined
  const project = values.project ?? projectFromRemote(await readGitRemote(process.cwd()))
  let report
  try {
    report = await fetchBrief(target, { ...(project ? { project } : {}), ...(rulesRev !== undefined ? { rulesRev } : {}), fetch: fetchImpl })
  } catch (error) {
    if (!(auto && error instanceof BriefProjectNotFound)) throw error
    io.err(`synapstor: ${project} に当たる project が無いので、規約だけを出します（--project で指定できます）`)
    report = await fetchBrief(target, { ...(rulesRev !== undefined ? { rulesRev } : {}), fetch: fetchImpl })
  }
  if (values.json) io.out(JSON.stringify(report, null, 2))
  else io.out(report.text ?? '出すものがありません（規約 SYNAPSTOR_RULES_REF も project も無い）。')
  return 0
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError(`--port は 0〜65535 の整数にしてください: ${value}`)
  return port
}
