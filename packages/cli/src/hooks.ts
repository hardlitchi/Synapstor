import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { classifyFetchError, normalizeProjectSource, type ConnectClient } from '@synapstor/shared'
import { isRecord, updateJsonFile, writeJsonFile } from './config-file.js'
import { readGitState, readWorktreeSalt, type GitStateReport } from './git-state.js'
import { readHttpFailure } from './reach.js'
import { AGENTS_MARKER_START } from './snippets.js'

/**
 * エージェントのフックから作業を報告する（`synapstor hook <start|beat|end> --client <c>`）。
 *
 * エージェントに「report_status を呼んで」と書いておくだけでは、呼ぶかどうかはモデル次第で、確実に残らない。
 * クライアントのフック（セッションの開始・発言・応答の終わり・終了で動くコマンド）はモデルを通らないので、
 * それで開始・生存・終了を送る。`synapstor connect` が各クライアントの設定にフックを登録する。
 *
 * フックはエージェントの操作のたびに動くので、次を守る:
 * - 何も stdout に出さない（Claude Code の SessionStart は stdout をモデルの文脈に足す。ほかも JSON を期待する）
 * - 失敗しても終了コード 0 で静かに終わる（報告できないことを理由にエージェントを止めない）
 * - 速く終わる（Codex の SessionEnd は既定 1 秒・最長 3 秒）。重いモジュール（server・core）を読み込まない
 * - 発言の中身は送らない（ダッシュボードは「動いているか」を見るもので、会話の記録ではない）
 */

export const HOOK_EVENTS = ['start', 'beat', 'end'] as const
export type HookEvent = (typeof HOOK_EVENTS)[number]

/** フックを登録できるクライアント。どれも公式文書のフックの仕様に合わせている（docs/guide/agents.md）。 */
export const HOOK_CLIENTS: readonly ConnectClient[] = ['claude-code', 'gemini-cli', 'copilot-cli', 'codex', 'antigravity']

/** beat はこれより短い間隔では送らない。発言のたびに動くので、送りすぎないため（サーバーの生存確認の間隔と同じ）。 */
const BEAT_INTERVAL_MS = 60_000
/** フックの状態ファイルはこれより古ければ消す（終了のフックが来なかったセッションの分）。 */
const STATE_TTL_MS = 3 * 24 * 60 * 60 * 1000

// --- トークンの置き場所 ---------------------------------------------------------------

/**
 * フックが使う接続先とトークン。connect が書く（0600）。クライアントの設定にも同じトークンが入っているが、
 * クライアントごとに書きかた（ヘッダ・環境変数）が違い、フックから読み出せない場合があるため、ここに控える。
 */
export interface HookStore {
  version: 1
  mcp_url: string
  /** disabled: トークンを断られたので送らない（connect で書き直すと消える）。 */
  clients: Partial<Record<ConnectClient, { token: string; actor: string; disabled?: boolean }>>
  /** オプトイン許可リスト: このパス配下またはこのリポジトリ（repo_key / remote）のときだけ送信する（decisions §30）。 */
  allowed_paths?: string[]
  allowed_repos?: string[]
}

export function synapstorHome(home: string): string {
  return join(home, '.synapstor')
}

export function hookStorePath(home: string): string {
  return join(synapstorHome(home), 'connect.json')
}

export function readHookStore(home: string): HookStore | null {
  try {
    const parsed = JSON.parse(readFileSync(hookStorePath(home), 'utf8')) as unknown
    if (!isRecord(parsed) || typeof parsed.mcp_url !== 'string' || !isRecord(parsed.clients)) return null
    return parsed as unknown as HookStore
  } catch {
    return null
  }
}

/** 接続先が変わったら（別のサーバーにつなぎ直したら）前のトークンは捨てる。 */
export function saveHookTokens(home: string, mcpUrl: string, tokens: Array<{ client: ConnectClient; token: string; actor: string }>): void {
  const current = readHookStore(home)
  const sameServer = Boolean(current && current.mcp_url === mcpUrl)
  const clients = sameServer ? { ...current!.clients } : {}
  for (const t of tokens) clients[t.client] = { token: t.token, actor: t.actor }
  const next: HookStore = {
    version: 1,
    mcp_url: mcpUrl,
    clients,
    ...(sameServer && current?.allowed_paths ? { allowed_paths: current.allowed_paths } : {}),
    ...(sameServer && current?.allowed_repos ? { allowed_repos: current.allowed_repos } : {}),
  }
  writeJsonFile(hookStorePath(home), next)
}

/** connect.json のオプトイン許可リストに作業フォルダやリポジトリを追加する。 */
export function allowHookTarget(home: string, target: { path?: string; repo?: string }): HookStore | null {
  const current = readHookStore(home)
  if (!current) return null
  const paths = new Set(current.allowed_paths ?? [])
  const repos = new Set(current.allowed_repos ?? [])
  if (target.path) paths.add(resolve(target.path))
  if (target.repo) repos.add(normalizeProjectSource(target.repo)?.key ?? target.repo.trim().toLowerCase())
  const next: HookStore = {
    ...current,
    ...(paths.size > 0 ? { allowed_paths: [...paths] } : {}),
    ...(repos.size > 0 ? { allowed_repos: [...repos] } : {}),
  }
  writeJsonFile(hookStorePath(home), next)
  return next
}

// --- フックの登録 ---------------------------------------------------------------------

export interface HookInstallEnv {
  home: string
  /** フックから起動するコマンド（node の実体と synapstor の bin.js）。 */
  launcher: string[]
  /** Copilot CLI の設定の置き場所（COPILOT_HOME）。 */
  copilotHome?: string
}

/**
 * フックのコマンドに入れてよいパス。シェル（sh・cmd.exe・PowerShell）が引用符の中でも解釈する文字を含むなら登録しない。
 * 設定ファイルに残るコマンドなので、ここで混ざった文字は毎回のフックで実行される。
 */
const SAFE_LAUNCHER = /^[^"'`$%!\r\n;&|<>^]+$/

export function hookCommand(launcher: string[], event: HookEvent, client: ConnectClient, shell: 'posix' | 'powershell' = 'posix'): string {
  for (const part of launcher) {
    if (!SAFE_LAUNCHER.test(part)) throw new Error(`フックのコマンドに使えない文字を含むパスです: ${part}`)
  }
  const quoted = launcher.map((part) => `"${part}"`).join(' ')
  // PowerShell は引用符で始まる行を文字列として評価するので、呼び出し演算子 & を付ける
  return `${shell === 'powershell' ? '& ' : ''}${quoted} hook ${event} --client ${client}`
}

/** 自分（synapstor）が登録したフックか。登録し直し・解除のときに、ほかのフックに触らないため。 */
export function isSynapstorHookCommand(command: unknown): boolean {
  return typeof command === 'string' && /" hook (start|beat|end) --client [a-z-]+$/.test(command)
}

/** クライアントのイベント名と、送る報告の対応。 */
const EVENT_MAP: Record<ConnectClient, Array<[string, HookEvent]>> = {
  // https://code.claude.com/docs/en/hooks
  'claude-code': [
    ['SessionStart', 'start'],
    ['UserPromptSubmit', 'beat'],
    ['Stop', 'beat'],
    ['SessionEnd', 'end'],
  ],
  // https://geminicli.com/docs/hooks/reference/
  'gemini-cli': [
    ['SessionStart', 'start'],
    ['BeforeAgent', 'beat'],
    ['AfterAgent', 'beat'],
    ['SessionEnd', 'end'],
  ],
  // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference
  'copilot-cli': [
    ['sessionStart', 'start'],
    ['userPromptSubmitted', 'beat'],
    ['sessionEnd', 'end'],
  ],
  // https://developers.openai.com/codex/hooks
  codex: [
    ['SessionStart', 'start'],
    ['UserPromptSubmit', 'beat'],
    ['Stop', 'beat'],
    ['SessionEnd', 'end'],
  ],
  // https://antigravity.google/docs/hooks （終了のイベントは無い。サーバーが 2 時間で終える）
  antigravity: [
    ['SessionStart', 'start'],
    ['PreInvocation', 'beat'],
    ['Stop', 'beat'],
  ],
}

export function hookConfigPath(client: ConnectClient, env: Pick<HookInstallEnv, 'home' | 'copilotHome'>): string {
  switch (client) {
    case 'claude-code':
      return join(env.home, '.claude', 'settings.json')
    case 'gemini-cli':
      return join(env.home, '.gemini', 'settings.json')
    case 'copilot-cli':
      // ~/.copilot/hooks/*.json を全部読むので、自分のファイルを 1 つ置く（ほかのフックのファイルに触らない）
      return join(env.copilotHome ?? join(env.home, '.copilot'), 'hooks', 'synapstor.json')
    case 'codex':
      return join(env.home, '.codex', 'hooks.json')
    case 'antigravity':
      return join(env.home, '.gemini', 'config', 'hooks.json')
  }
}

/**
 * クライアントの設定にフックを登録する。前に登録した分は入れ替え、ほかのフックはそのまま残す。
 * 書けたら書いた場所、書けなければ null（理由は log に出す）。
 */
export function installHooks(client: ConnectClient, env: HookInstallEnv, log: (line: string) => void): string | null {
  const path = hookConfigPath(client, env)
  const events = EVENT_MAP[client]
  const command = (event: HookEvent) => hookCommand(env.launcher, event, client)
  let written: boolean
  switch (client) {
    case 'claude-code':
    case 'codex':
      // 両者は同じ形: hooks.<Event> = [{ matcher?, hooks: [{ type, command, timeout(秒) }] }]
      // Codex の SessionEnd は timeout の上限が 3 秒
      written = updateJsonFile(path, (config) => mergeGroupedHooks(config, events, (event) => ({ type: 'command', command: command(event), timeout: event === 'end' ? 3 : 10 })), log)
      break
    case 'gemini-cli':
      // timeout はミリ秒
      written = updateJsonFile(path, (config) => mergeGroupedHooks(config, events, (event) => ({ type: 'command', name: 'synapstor', command: command(event), timeout: 10_000 })), log)
      break
    case 'copilot-cli': {
      const hooks: Record<string, unknown[]> = {}
      for (const [name, event] of events) {
        hooks[name] = [
          { type: 'command', bash: command(event), powershell: hookCommand(env.launcher, event, client, 'powershell'), timeoutSec: 10 },
        ]
      }
      writeJsonFile(path, { version: 1, hooks })
      written = true
      break
    }
    case 'antigravity':
      // 最上位がフックの名前。ツール以外のイベントは matcher を持たず、ハンドラを直接並べる（timeout は秒）
      written = updateJsonFile(
        path,
        (config) => {
          const entry: Record<string, unknown> = {}
          for (const [name, event] of events) entry[name] = [{ type: 'command', command: command(event), timeout: 10 }]
          config.synapstor = entry
        },
        log,
      )
      break
  }
  return written ? path : null
}

/** 登録したフックを外す。外したら場所を返す（何も無ければ null）。 */
export function removeHooks(client: ConnectClient, env: Pick<HookInstallEnv, 'home' | 'copilotHome'>, log: (line: string) => void): string | null {
  const path = hookConfigPath(client, env)
  if (!existsSync(path)) return null
  if (client === 'copilot-cli') {
    rmSync(path, { force: true })
    return path
  }
  let changed = false
  const ok = updateJsonFile(
    path,
    (config) => {
      if (client === 'antigravity') {
        changed = 'synapstor' in config
        delete config.synapstor
        return
      }
      changed = mergeGroupedHooks(config, EVENT_MAP[client], null)
    },
    log,
  )
  return ok && changed ? path : null
}

/**
 * hooks.<Event> の配列から自分の分を取り除き、handler があれば足す。取り除いたものがあれば true。
 * matcher 付きの集まりに自分のフックと他人のフックが同居していたら、自分の分だけ抜く。
 */
function mergeGroupedHooks(config: Record<string, unknown>, events: Array<[string, HookEvent]>, handler: ((event: HookEvent) => Record<string, unknown>) | null): boolean {
  const hooks = isRecord(config.hooks) ? { ...config.hooks } : {}
  let removed = false
  const names = new Set([...Object.keys(hooks), ...events.map(([name]) => name)])
  for (const name of names) {
    const groups = Array.isArray(hooks[name]) ? (hooks[name] as unknown[]) : []
    const kept: unknown[] = []
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        kept.push(group)
        continue
      }
      const others = group.hooks.filter((h) => !(isRecord(h) && isSynapstorHookCommand(h.command)))
      if (others.length !== group.hooks.length) removed = true
      if (others.length > 0) kept.push({ ...group, hooks: others })
    }
    const mine = handler ? events.filter(([n]) => n === name).map(([, event]) => ({ hooks: [handler(event)] })) : []
    const next = [...kept, ...mine]
    if (next.length > 0) hooks[name] = next
    else delete hooks[name]
  }
  if (Object.keys(hooks).length > 0) config.hooks = hooks
  else delete config.hooks
  return removed
}

// --- フックの実行 ---------------------------------------------------------------------

export interface HookRunEnv {
  home: string
  fetch: typeof fetch
  now: () => number
  cwd: () => string
  env: Record<string, string | undefined>
  /** git の remote（無ければ null）。 */
  gitRemote: (cwd: string) => Promise<string | null>
  /** 作業コピーの git の状態（git-state.ts、decisions §29）。省くと送らない。 */
  gitState?: (cwd: string) => Promise<GitStateReport | null>
  /** 作業ツリーまたは親に AGENTS.md のマーカーがあるか（テスト差し替え用）。 */
  hasAgentsMarker?: (cwd: string) => boolean
}

export function defaultHookRunEnv(home: string): HookRunEnv {
  const gitState = async (cwd: string) => {
    // salt はファイルで持つ（端末ごとに 1 つ。消えたら作業コピーは別の id で数え直されるだけ）
    const salt = readWorktreeSalt(synapstorHome(home))
    return salt ? await readGitState(cwd, salt) : null
  }
  return { home, fetch, now: Date.now, cwd: () => process.cwd(), env: process.env, gitRemote: readGitRemote, gitState }
}

interface HookState {
  session_id: string
  beat_at: number
}

/**
 * フックを 1 回処理する。例外は投げない（呼ぶ側が握りつぶさなくてよいように、ここで全部受ける）。
 * 戻り値はテストのためで、何をしたか（'started' など）を返す。
 */
export async function runHook(event: HookEvent, client: ConnectClient, stdin: string, env: HookRunEnv): Promise<string> {
  try {
    return await runHookInner(event, client, stdin, env)
  } catch (error) {
    if (env.env.SYNAPSTOR_HOOK_DEBUG) process.stderr.write(`synapstor hook: ${(error as Error).message}\n`)
    return 'failed'
  }
}

/**
 * 送信対象の作業ツリーか（AGENTS.md のマーカー、または connect.json の許可リストの OR 条件）。
 * 連携していない個人の別プロジェクトを開いた瞬間にフォルダ名やブランチ名がネットワーク越しに漏れるのを防ぐ（decisions §30）。
 */
export function hasAgentsMarkerInAncestors(cwd: string): boolean {
  let dir = resolve(cwd)
  for (;;) {
    const file = join(dir, 'AGENTS.md')
    try {
      if (existsSync(file) && readFileSync(file, 'utf8').includes(AGENTS_MARKER_START)) return true
    } catch {
      // 読めないフォルダは無視
    }
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

function normalizeDirPath(p: string): string {
  const resolved = resolve(p)
  let real = resolved
  try {
    real = realpathSync(resolved)
  } catch {
    // テストの仮想パスなどはそのまま使う
  }
  return real.replace(/[\\/]+$/, '') || '/'
}

function pathMatchesAllowlist(cwd: string, allowedPaths: readonly string[]): boolean {
  const rawCwd = resolve(cwd).replace(/[\\/]+$/, '') || '/'
  const realCwd = normalizeDirPath(cwd)
  for (const allowed of allowedPaths) {
    if (!allowed) continue
    const rawAllowed = resolve(allowed).replace(/[\\/]+$/, '') || '/'
    const realAllowed = normalizeDirPath(allowed)
    for (const c of [rawCwd, realCwd]) {
      for (const a of [rawAllowed, realAllowed]) {
        if (c === a || c.startsWith(`${a}/`) || c.startsWith(`${a}\\`)) return true
      }
    }
  }
  return false
}

async function isHookOptedIn(cwd: string, store: HookStore, env: HookRunEnv): Promise<boolean> {
  if ((env.hasAgentsMarker ?? hasAgentsMarkerInAncestors)(cwd)) return true
  if (store.allowed_paths && store.allowed_paths.length > 0 && pathMatchesAllowlist(cwd, store.allowed_paths)) return true
  if (store.allowed_repos && store.allowed_repos.length > 0) {
    const remote = await env.gitRemote(cwd).catch(() => null)
    const key = remote ? normalizeProjectSource(remote)?.key : null
    if (key) {
      const allowedKeys = new Set(
        store.allowed_repos.map((r) => normalizeProjectSource(r)?.key ?? r.trim().toLowerCase()).filter(Boolean),
      )
      if (allowedKeys.has(key)) return true
    }
  }
  return false
}

async function runHookInner(event: HookEvent, client: ConnectClient, stdin: string, env: HookRunEnv): Promise<string> {
  const store = readHookStore(env.home)
  const credential = store?.clients[client]
  if (!store || !credential) return 'not-connected'
  // トークンを断られたあと（取り消された・つなぎ直した）は、connect が書き直すまで送らない。
  // 送り続けると認証の失敗の回数制限に当たり、同じ IP からの正しい接続（MCP・Web）まで止まるため
  if (credential.disabled) return 'disabled'
  const payload = parsePayload(stdin)
  const cwd = str(payload.cwd) ?? firstString(payload.workspacePaths) ?? env.env.GEMINI_CWD ?? env.env.CLAUDE_PROJECT_DIR ?? env.cwd()
  if (!(await isHookOptedIn(cwd, store, env))) return 'opted-out'
  // クライアントのセッション ID。無いクライアント・版では作業フォルダで代える（同じフォルダの作業を 1 つに数える）
  const clientSession = str(payload.session_id) ?? str(payload.sessionId) ?? str(payload.conversationId) ?? env.env.GEMINI_SESSION_ID ?? `cwd:${cwd}`
  const statePath = join(synapstorHome(env.home), 'hook-sessions', `${sha256(`${client}\0${clientSession}`).slice(0, 32)}.json`)
  const state = readState(statePath)
  const call = async (args: Record<string, unknown>, timeoutMs: number): Promise<CallResult> => {
    const result = await callReportStatus(env.fetch, store.mcp_url, credential.token, args, timeoutMs)
    if (result.kind === 'auth') disableHookClient(env.home, client)
    // フックは黙って動くのが役目なので、理由は SYNAPSTOR_HOOK_DEBUG のときだけ出す（`synapstor doctor` でも確かめられる）
    if (env.env.SYNAPSTOR_HOOK_DEBUG && (result.kind === 'failed' || result.kind === 'auth')) {
      process.stderr.write(`synapstor hook: ${store.mcp_url}: ${result.kind === 'auth' ? 'token rejected; run synapstor connect again' : (result.reason ?? 'failed')}\n`)
    }
    return result
  }

  // git の状態は読めなくても報告は送る（作業の記録のほうが大事なため）
  const readWorktreeGit = async (dir: string): Promise<GitStateReport | null> => (env.gitState ? await env.gitState(dir).catch(() => null) : null)

  const start = async (): Promise<string> => {
    const [remote, git] = await Promise.all([env.gitRemote(cwd).catch(() => null), readWorktreeGit(cwd)])
    const normalized = normalizeProjectSource(remote ?? '')
    // 資格情報を落とした形で送る（remote の URL にトークンが入っている構成がある）。
    // remote の無いリポジトリは最上位のフォルダ名で。git の外の作業はプロジェクトに結び付けない
    const project = normalized ? (normalized.key ? `https://${normalized.key}` : normalized.slug) : null
    const title = normalized?.slug ?? (basename(cwd) || client)
    const result = await call(
      { target: 'session', action: 'start', title, message: `${client} を開始しました（${basename(cwd) || cwd}）`, ...(project ? { project } : {}), ...(git ?? {}) },
      3000,
    )
    if (result.kind !== 'ok') return result.kind
    writeState(statePath, { session_id: result.sessionId, beat_at: env.now() })
    cleanupStates(join(synapstorHome(env.home), 'hook-sessions'), env.now())
    return 'started'
  }

  /**
   * 生存を送る。セッションがもう無い（サーバーが自動で終えた・人が終えた）ときだけ始め直す。
   * 通信の失敗・タイムアウトでは始め直さない（サーバーには届いていて、応答だけ遅れたのかもしれない。
   * 始め直すと同じ作業が 2 行になり、前の行は誰も終わらせないまま残る）。次のフックでまた送る。
   */
  const beat = async (current: HookState): Promise<string> => {
    const git = await readWorktreeGit(cwd)
    const result = await call({ target: 'session', action: 'update', session_id: current.session_id, ...(git ?? {}) }, 2000)
    if (result.kind === 'gone') return await start()
    if (result.kind !== 'ok') return result.kind
    writeState(statePath, { session_id: current.session_id, beat_at: env.now() })
    return 'beat'
  }

  if (event === 'start') {
    // 再開（resume・compact）では同じ ID のまま開始のフックがもう一度来る。続きとして生存だけ送る
    return state ? await beat(state) : await start()
  }
  if (event === 'beat') {
    if (!state) return await start()
    if (env.now() - state.beat_at < BEAT_INTERVAL_MS) return 'throttled'
    return await beat(state)
  }
  // end
  if (!state) return 'no-session'
  rmSync(statePath, { force: true })
  // Codex の SessionEnd は 3 秒で切られるので、待つのは短く
  await call({ target: 'session', action: 'end', session_id: state.session_id, summary: `${client} を終了しました` }, 2000)
  return 'ended'
}

type CallResult = { kind: 'ok'; sessionId: string } | { kind: 'gone' } | { kind: 'auth' } | { kind: 'failed'; reason?: string }

/**
 * /mcp に report_status を 1 回だけ送る。サーバーはステートレスなので initialize を挟まない。
 * 結果は 4 つに分ける: ok（セッション ID）・gone（セッションがもう無い / 終わっている）・auth（トークンを断られた）・
 * failed（通信の失敗・タイムアウト・ほかの失敗。次のフックでやり直す）。
 */
async function callReportStatus(doFetch: typeof fetch, mcpUrl: string, token: string, args: Record<string, unknown>, timeoutMs: number): Promise<CallResult> {
  let response: Response
  try {
    response = await doFetch(mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-synapstor-hook': '1',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'report_status', arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { kind: 'failed', reason: classifyFetchError(error).detail }
  }
  if (!response.ok) {
    // 止めるのは serve 自身がトークンを断ったときだけ（Synapstor の本文の UNAUTHENTICATED）。途中のプロキシの 407・403 や
    // Host の許可リストの 403 で止めると、原因を直しても connect し直すまで記録が黙って止まったままになるため
    const { failure } = await readHttpFailure(response)
    return failure.kind === 'unauthenticated' ? { kind: 'auth' } : { kind: 'failed', reason: failure.detail }
  }
  const data = (await response.json().catch(() => null)) as unknown
  const result = isRecord(data) && isRecord(data.result) ? data.result : null
  if (!result) return { kind: 'failed' }
  const text = Array.isArray(result.content) && isRecord(result.content[0]) ? (str(result.content[0].text) ?? '') : ''
  if (result.isError === true) {
    // 終わったセッションへの update は VALIDATION_FAILED（session already ended）、消えた ID は NOT_FOUND
    return /^ERROR (NOT_FOUND|VALIDATION_FAILED):/.test(text) ? { kind: 'gone' } : { kind: 'failed' }
  }
  const structured = isRecord(result.structuredContent) && isRecord(result.structuredContent.session) ? result.structuredContent.session : null
  const sessionId = structured && typeof structured.id === 'string' ? structured.id : /\bsession ([0-9A-HJKMNP-TV-Z]{26})\b/.exec(text)?.[1]
  return sessionId ? { kind: 'ok', sessionId } : { kind: 'failed' }
}

/** トークンを断られたクライアントを止める。connect で新しいトークンを書けば（saveHookTokens）戻る。 */
function disableHookClient(home: string, client: ConnectClient): void {
  const store = readHookStore(home)
  const entry = store?.clients[client]
  if (!store || !entry) return
  writeJsonFile(hookStorePath(home), { ...store, clients: { ...store.clients, [client]: { ...entry, disabled: true } } } satisfies HookStore)
}

/** フックを外したクライアントのトークンを控えから消す。どれも残らなければファイルごと消す。 */
export function forgetHookTokens(home: string, clients: readonly ConnectClient[]): void {
  const store = readHookStore(home)
  if (!store) return
  const rest = { ...store.clients }
  for (const client of clients) delete rest[client]
  if (Object.keys(rest).length === 0) {
    rmSync(hookStorePath(home), { force: true })
    return
  }
  writeJsonFile(hookStorePath(home), { ...store, clients: rest } satisfies HookStore)
}

function parsePayload(stdin: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(stdin) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function firstString(value: unknown): string | null {
  return Array.isArray(value) ? str(value[0]) : null
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function readState(path: string): HookState | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (isRecord(parsed) && typeof parsed.session_id === 'string' && typeof parsed.beat_at === 'number') return { session_id: parsed.session_id, beat_at: parsed.beat_at }
  } catch {
    // 無い・壊れている
  }
  return null
}

function writeState(path: string, state: HookState): void {
  writeJsonFile(path, state)
}

function cleanupStates(dir: string, now: number): void {
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const path = join(dir, name)
      if (now - statSync(path).mtimeMs > STATE_TTL_MS) rmSync(path, { force: true })
    }
  } catch {
    // 掃除は次の機会でよい
  }
}

/**
 * 作業フォルダの git の remote（origin）。git config を読むだけで、リポジトリのフックや fsmonitor を動かすコマンドは使わない
 * （作業フォルダは信頼できないリポジトリのこともある）。無ければ最上位のフォルダ名を名前として使う。
 */
export function readGitRemote(cwd: string): Promise<string | null> {
  const git = (args: string[]) =>
    new Promise<string | null>((resolveGit) => {
      // cwd はホームにする。Windows は実行ファイルをカレントから先に探すので、作業フォルダに置かれた git.exe を起動しないため
      execFile('git', ['-C', cwd, ...args], { cwd: homedir(), timeout: 1000, windowsHide: true }, (error, stdout) => resolveGit(error ? null : String(stdout).trim() || null))
    })
  return git(['config', '--get', 'remote.origin.url']).then(async (remote) => remote ?? (await git(['rev-parse', '--show-toplevel'])))
}

/** stdin を読む。端末から直接起動されたとき（TTY）や、何も来ないときに待ち続けないよう時間で切る。 */
export function readStdin(timeoutMs = 500, maxBytes = 1024 * 1024): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('')
  return new Promise((resolveRead) => {
    const chunks: Buffer[] = []
    let size = 0
    const finish = () => {
      clearTimeout(timer)
      process.stdin.removeAllListeners()
      process.stdin.pause()
      resolveRead(Buffer.concat(chunks).toString('utf8'))
    }
    const timer = setTimeout(finish, timeoutMs)
    process.stdin.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) return finish()
      chunks.push(chunk)
    })
    process.stdin.on('end', finish)
    process.stdin.on('error', finish)
  })
}

/** `synapstor hook <event> --client <c>`。bin.ts が重いモジュールを読む前にここへ回す。 */
export async function hookMain(argv: string[], home: string): Promise<number> {
  const [event, flag, client] = argv
  if (!(HOOK_EVENTS as readonly string[]).includes(event ?? '') || flag !== '--client' || !(HOOK_CLIENTS as readonly string[]).includes(client ?? '')) {
    process.stderr.write('使いかた: synapstor hook <start|beat|end> --client <claude-code|gemini-cli|copilot-cli|codex|antigravity>\n')
    return 0
  }
  const stdin = await readStdin()
  await runHook(event as HookEvent, client as ConnectClient, stdin, defaultHookRunEnv(home))
  return 0
}
