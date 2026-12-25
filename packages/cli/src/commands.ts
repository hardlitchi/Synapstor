import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, chmodSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { request as httpsRequest } from 'node:https'
import { dirname, join, resolve } from 'node:path'
import { backupDatabase, integrityCheck, MirrorExporter, migrate, openDatabase, pendingMigrations, type ApiTokenRecord, type MirrorReport } from '@synapstor/core'
import {
  CONFIG_FILE_NAME,
  DEFAULT_DB_PATH,
  DEFAULT_HOST,
  DEFAULT_MIRROR_DIR,
  DEFAULT_PORT,
  issueApiToken,
  loadConfigFile,
  type ResolvedConfig,
  type SynapstorConfigFile,
} from '@synapstor/server'
import { ACTOR_PATTERN, normalizeHostName, parseActor, type Actor } from '@synapstor/shared'
import { CliError, withCore } from './project.js'
import { explainReachFailure, reachError, readHttpFailure } from './reach.js'
import { AGENTS_REFERENCE_LINE, AGENTS_SNIPPET, clientConfigExamples, replaceAgentsSection } from './snippets.js'

/**
 * CLI の各コマンドの本体。引数の解釈（main.ts）と分けているのは、テストから
 * spawn せずに直接呼べるようにするため。表示は log に渡し、戻り値に結果を返す。
 */

export type Log = (line: string) => void

// --- init -----------------------------------------------------------------

export interface InitOptions {
  dir: string
  humanName?: string
  port?: number
  /**
   * 人のトークンを表示せず、このファイルに 0600 で書く。コンテナの初回起動ではログ
   * （docker logs）がトークンの置き場として弱いため、ボリュームの中に置いて login-url から読ませる。
   */
  tokenFile?: string
  log?: Log
}

export interface InitResult {
  configPath: string
  config: ResolvedConfig
  createdConfig: boolean
  /** 発行した人のトークン（平文）。既に有効なものがあれば発行しない。 */
  humanToken: string | null
  agentsMd: 'created' | 'updated' | 'unchanged'
  /** AGENTS.md への参照を足したファイル。 */
  linked: string[]
}

export function initProject(options: InitOptions): InitResult {
  const log = options.log ?? (() => undefined)
  const dir = resolve(options.dir)
  mkdirSync(dir, { recursive: true })

  const configPath = join(dir, CONFIG_FILE_NAME)
  let createdConfig = false
  if (!existsSync(configPath)) {
    const humanName = options.humanName ?? defaultHumanName()
    if (!ACTOR_PATTERN.test(`human:${humanName}`)) {
      throw new CliError(`名前「${humanName}」は使えません。小文字英数と . _ - で --name を指定してください。`)
    }
    const file: SynapstorConfigFile = {
      humanName,
      db: DEFAULT_DB_PATH,
      server: { host: DEFAULT_HOST, port: options.port ?? DEFAULT_PORT, allowedHosts: [] },
      mirror: { enabled: true, dir: DEFAULT_MIRROR_DIR, includeDrafts: true },
      plugins: [],
    }
    writeFileSync(configPath, `${JSON.stringify(file, null, 2)}\n`)
    createdConfig = true
    log(`作成: ${configPath}`)
  } else {
    log(`既存の設定を使います: ${configPath}`)
  }
  const config = loadConfigFile(configPath)

  // DB を作る（開くとマイグレーションが当たる）。人のトークンは、有効なものが無いときだけ発行する。
  // init をやり直すたびに鍵が増えると、どれが使われているか分からなくなるため
  const humanActor = `human:${config.humanName}` as Actor
  const humanToken = withCore(config, (core) => {
    core.ensureOwner(config.humanName)
    const active = core.repos.tokens.list().some((t) => t.actor === humanActor && t.revoked_at === null)
    return active ? null : issueApiToken(core, { actor: humanActor, label: 'init', issuedBy: humanActor }).token
  })
  log(`DB: ${config.dbPath}`)

  ensureGitignore(dir, log)
  const { agentsMd, linked } = installAgentsGuide(dir, log)

  const url = `http://${config.host}:${config.port}`
  log('')
  if (humanToken && options.tokenFile) {
    const tokenPath = resolve(options.tokenFile)
    // mode は新規作成時にしか効かないので、既存のファイルにも chmod をかけ直す
    writeFileSync(tokenPath, `${humanToken}\n`, { mode: 0o600 })
    chmodSync(tokenPath, 0o600)
    log(`人のトークンを ${tokenPath} に書きました（0600。\`synapstor login-url\` が読みます）`)
    log('')
  } else if (humanToken) {
    log('人のトークン（この 1 回だけ表示します。安全な場所に控えてください）:')
    log(`  ${humanToken}`)
    log('')
  }
  log('エージェントごとにトークンを発行してください（作者がトークンで決まるため、使い回さない）:')
  log('  synapstor token create --actor agent:claude-code')
  log('  synapstor token create --actor agent:gemini-cli')
  log('  synapstor token create --actor agent:antigravity')
  log('')
  log('MCP クライアントの設定例（<token> を発行したトークンに置き換える）:')
  log(clientConfigExamples({ url, token: '<token>' }))
  log('')
  log('起動: synapstor serve')

  return { configPath, config, createdConfig, humanToken, agentsMd, linked }
}

function defaultHumanName(): string {
  let name = 'me'
  try {
    name = userInfo().username
  } catch {
    // コンテナなどでユーザー名が引けないことがある
  }
  const sanitized = name.toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64)
  return sanitized || 'me'
}

function writeAgentsMd(dir: string): InitResult['agentsMd'] {
  const path = join(dir, 'AGENTS.md')
  if (!existsSync(path)) {
    writeFileSync(path, `# AGENTS.md\n\n${AGENTS_SNIPPET}`)
    return 'created'
  }
  const text = readFileSync(path, 'utf8')
  // 既に節があれば、目印の内側だけを今の版の文面に入れ替える（init をやり直すと手引きが新しくなる）
  const replaced = replaceAgentsSection(text)
  if (replaced !== null) {
    if (replaced === text) return 'unchanged'
    writeFileSync(path, replaced)
    return 'updated'
  }
  appendFileSync(path, `${text.endsWith('\n') ? '' : '\n'}\n${AGENTS_SNIPPET}`)
  return 'updated'
}

/** DB（.synapstor/）を git に入れないようにする。トークンのハッシュや下書きが入っているため。 */
function ensureGitignore(dir: string, log: Log): void {
  const path = join(dir, '.gitignore')
  if (!existsSync(path)) {
    if (existsSync(join(dir, '.git'))) {
      writeFileSync(path, '.synapstor/\n')
      log('.gitignore: 作成して .synapstor/ を足しました')
    }
    return
  }
  const text = readFileSync(path, 'utf8')
  if (text.split(/\r?\n/).some((line) => line.trim() === '.synapstor/' || line.trim() === '.synapstor')) return
  appendFileSync(path, `${text.endsWith('\n') || text === '' ? '' : '\n'}.synapstor/\n`)
  log('.gitignore: .synapstor/ を足しました')
}

// --- token -----------------------------------------------------------------

export function createToken(config: ResolvedConfig, input: { actor: string; label?: string; host?: string; issuedBy?: string }): { token: string; record: ApiTokenRecord } {
  let principal
  try {
    principal = parseActor(input.actor)
  } catch {
    throw new CliError('--actor は agent:<name> か human:<name> にしてください（name は小文字英数と . _ -）。例: --actor agent:gemini-cli')
  }
  let issuedBy: Actor | null = null
  if (input.issuedBy !== undefined) {
    const raw = input.issuedBy.trim()
    const candidate = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
    if (!ACTOR_PATTERN.test(candidate) || !candidate.startsWith('human:')) {
      throw new CliError('--by は human:<name> または <name> にしてください。')
    }
    issuedBy = candidate
  } else if (principal.role === 'agent') {
    issuedBy = `human:${config.humanName}` as Actor
  } else {
    issuedBy = principal.actor
  }
  if (input.host !== undefined && normalizeHostName(input.host) !== input.host) {
    throw new CliError(`--host「${input.host}」は使えません。小文字英数と - _ の 40 文字までにしてください（例: --host ${normalizeHostName(input.host) ?? 'laptop'}）。`)
  }
  return withCore(config, (core) => issueApiToken(core, { actor: input.actor, label: input.label ?? null, host: input.host ?? null, issuedBy }))
}

export function listTokens(config: ResolvedConfig): ApiTokenRecord[] {
  return withCore(config, (core) => core.repos.tokens.list())
}

export function revokeToken(config: ResolvedConfig, id: string): boolean {
  return withCore(config, (core) => core.repos.tokens.revoke(id, core.clock.now().toISOString()))
}

// --- AGENTS.md -----------------------------------------------------------------

/**
 * プロジェクトのディレクトリに、エージェント向けの約束（AGENTS.md の Synapstor の節）を置き、
 * CLAUDE.md / GEMINI.md があればそこから読ませる。init（サーバー）と connect（各端末のプロジェクト）が共有する。
 * DB や設定は作らない。端末のプロジェクトで init を流すと、つなぎ先とは別の DB ができてしまうため。
 */
export function installAgentsGuide(dir: string, log: Log): { agentsMd: 'created' | 'updated' | 'unchanged'; linked: string[] } {
  const agentsMd = writeAgentsMd(dir)
  log(`AGENTS.md: ${{ created: '作成しました', updated: 'Synapstor の節を足しました（または最新の文面に更新）', unchanged: '変更なし' }[agentsMd]}`)

  const linked: string[] = []
  const missing: string[] = []
  for (const name of ['CLAUDE.md', 'GEMINI.md']) {
    const path = join(dir, name)
    if (!existsSync(path)) {
      missing.push(name)
      continue
    }
    const text = readFileSync(path, 'utf8')
    if (text.includes('@AGENTS.md')) continue
    appendFileSync(path, `${text.endsWith('\n') ? '' : '\n'}\n${AGENTS_REFERENCE_LINE}\n`)
    linked.push(name)
    log(`${name}: AGENTS.md への参照を足しました`)
  }
  if (missing.length === 2) {
    log(`CLAUDE.md / GEMINI.md がありません。Claude Code・Gemini CLI を使うなら、その手引きに次の 2 行を足してください\n（Antigravity と Codex は AGENTS.md をそのまま読みます）:\n${AGENTS_REFERENCE_LINE.replace(/^/gm, '  ')}`)
  }
  return { agentsMd, linked }
}

// --- login-url -----------------------------------------------------------------

/**
 * 動いている serve に、新しい 1 回限りのログイン URL を出してもらう（POST /api/auth/tickets）。
 *
 * CLI が DB を開いて自分でチケットを作らないのは、チケットが serve のメモリにしか無いため
 * （再起動で古い URL を確実に無効にする、auth.ts の LoginTicketStore）。そこで serve に頼むが、
 * 頼む側の身元は人のトークン（Bearer）で示す。エージェントのトークンでは serve が 403 で断るので、
 * エージェントが自分で Web にログインして提案を承認する道は開かない（承認は Cookie からだけ、decisions §14）。
 */
export async function requestLoginUrl(input: {
  url: string
  token: string
  actor?: string
  recover?: boolean
  fetch?: typeof fetch
}): Promise<{ login_url: string; expires_at: string }> {
  const doFetch = input.fetch ?? fetch
  const body: Record<string, unknown> = {}
  if (input.recover) body.recover = true
  if (input.actor) body.actor = input.actor
  let response: Response
  try {
    response = await doFetch(new URL('/api/auth/tickets', input.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${input.token}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw reachError(error, input.url, `${input.url} の serve につながりません。`)
  }
  if (!response.ok) {
    const { failure } = await readHttpFailure(response)
    if (failure.kind === 'unauthenticated') throw new CliError('トークンが無効です。人のトークン（`synapstor token create --actor human:<name>`）を SYNAPSTOR_TOKEN に入れてください。')
    // 403 は「エージェントのトークン」とは限らない（人のトークンを外から使った・Host の許可リスト・プロキシ）。serve の言い分をそのまま見せる
    throw new CliError(['ログイン URL を出せませんでした。', ...explainReachFailure(failure, input.url)].join('\n'))
  }
  const data = (await response.json().catch(() => null)) as { login_url?: string; expires_at?: string } | null
  if (!data?.login_url || !data.expires_at) throw new CliError('ログイン URL を出せませんでした（応答が Synapstor の形ではありません）。')
  return { login_url: data.login_url, expires_at: data.expires_at }
}

/**
 * ログイン URL を端末に出す QR コード（`login-url --qr`）。サーバーで `docker compose exec` から実行し、
 * スマホのカメラで読む使いかたを想定する。
 *
 * 'terminal' の small は上下 2 マスを 1 文字（▀ ▄ █）に詰め、ANSI で白地に黒を強制する。utf8 だと
 * 端末の配色（黒地に白）で白黒が反転し、読めないカメラがあるため。誤り訂正は M（既定）のまま: URL が
 * 長くても 1 画面に収まる大きさに抑える。
 */
export async function renderTerminalQr(text: string): Promise<string> {
  const { default: QRCode } = await import('qrcode')
  return (await QRCode.toString(text, { type: 'terminal', small: true })).replace(/\n+$/, '')
}

/**
 * 同じホストの serve が TLS（自前の CA の証明書）で待つとき、ループバックへ話しかける fetch。
 * 証明書の名前はプロキシ向け（例: synapstor.internal）で 127.0.0.1 と合わず、CA も CLI は
 * 知らないため検証を外す。相手がループバックに限られるので、経路上の盗み見は起きない。
 * ループバック以外の https には使わない（呼び手の loopbackFetchFor が判定する）。
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost'])

export function loopbackFetchFor(url: string): typeof fetch | undefined {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || !LOOPBACK_HOSTS.has(parsed.hostname)) return undefined
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : input)
    // 渡された先の URL がループバックから外れた場合は検証を緩めない
    if (target.protocol !== 'https:' || !LOOPBACK_HOSTS.has(target.hostname)) return await fetch(input, init)
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    // 本文は文字列だけを扱う（login-url --recover・connect-code --host の JSON）。以前は本文を書かずに送っていたため、
    // TLS のループバックでは --recover や --host が黙って無視されていた
    const body = typeof init?.body === 'string' ? init.body : undefined
    return await new Promise<Response>((resolveResponse, reject) => {
      const req = httpsRequest(target, { method: init?.method ?? 'GET', headers, rejectUnauthorized: false }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const responseHeaders = new Headers()
          for (const [name, value] of Object.entries(res.headers)) {
            if (typeof value === 'string') responseHeaders.set(name, value)
          }
          resolveResponse(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers: responseHeaders }))
        })
        res.on('error', reject)
      })
      req.on('error', reject)
      req.end(body)
    })
  }) as typeof fetch
}

// --- export / migrate -----------------------------------------------------------------

export function exportMirror(config: ResolvedConfig, options: { full?: boolean } = {}): MirrorReport {
  return withCore(config, (core) => {
    const exporter = new MirrorExporter({ repos: core.repos, mirrorDir: config.mirror.dir, includeDrafts: config.mirror.includeDrafts })
    return options.full ? exporter.exportFull() : exporter.sync()
  })
}

/** 未適用のマイグレーションを当て、当てた番号を返す。 */
export function migrateDatabase(config: Pick<ResolvedConfig, 'dbPath'>): number[] {
  mkdirSync(resolve(config.dbPath, '..'), { recursive: true })
  const db = openDatabase(config.dbPath)
  try {
    // openSynapstorDatabase と同じ PRAGMA。外部キーを有効にしてから流さないと、検査なしで通ってしまう
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    return migrate(db)
  } finally {
    db.close()
  }
}

// --- backup / migrate --check -----------------------------------------------------------------

/**
 * マイグレーションを当てずに DB を開く。backup と migrate --check は「当てる前の姿」を
 * 見たい（取りたい）ので、openSynapstorCore（開くと当たる）は使えない。
 */
function withRawDatabase<T>(dbPath: string, work: (db: ReturnType<typeof openDatabase>) => T): T {
  if (!existsSync(dbPath)) throw new CliError(`DB がありません: ${dbPath}`)
  const db = openDatabase(dbPath)
  try {
    // serve が書いている最中でも、すぐ失敗せず待つ
    db.exec('PRAGMA busy_timeout = 5000')
    return work(db)
  } finally {
    db.close()
  }
}

/** DB の整合した複製を destPath に書く（VACUUM INTO。serve が動いたままでよい）。 */
export function backupProject(config: Pick<ResolvedConfig, 'dbPath'>, destPath: string): string {
  const dest = resolve(destPath)
  // docker exec の umask は 000 のことがあるので、置き場は明示して持ち主だけにする
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
  try {
    withRawDatabase(config.dbPath, (db) => backupDatabase(db, dest))
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError(`バックアップに失敗しました: ${(error as Error).message}`)
  }
  return dest
}

/**
 * バックアップのファイルを検査する（PRAGMA integrity_check）。復元の練習で、複製が
 * 読めるだけでなく壊れていないことを確かめるため。問題が無ければ ['ok']。
 *
 * 壊れかたがひどいと integrity_check は結果を返さず例外を投げる。壊れたファイルを見つけるための
 * コマンドなので、それも「検査で分かったこと」として案内の文にする（スタックトレースで終わらせない）。
 */
export function verifyBackup(path: string): string[] {
  const file = resolve(path)
  // フォルダを開くと「SQLite のドライバを読み込めない」という別の原因の案内になってしまう
  if (existsSync(file) && !statSync(file).isFile()) throw new CliError(`ファイルではありません: ${file}（バックアップのファイルを指定してください）`)
  try {
    return withRawDatabase(file, (db) => integrityCheck(db))
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError(
      `検査できませんでした。壊れているか、SQLite の DB ではありません（${file}）: ${(error as Error).message}\n  このファイルは復元に使わず、別のバックアップを検査してください。`,
    )
  }
}

/** 未適用のマイグレーション番号。DB がまだ無ければ null（取るべきバックアップも無い）。 */
export function checkPendingMigrations(config: Pick<ResolvedConfig, 'dbPath'>): number[] | null {
  if (!existsSync(config.dbPath)) return null
  return withRawDatabase(config.dbPath, (db) => pendingMigrations(db))
}
