import { execFile } from 'node:child_process'
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { promisify } from 'node:util'
import { SynapstorError } from '@synapstor/shared'
import type { Context, Hono } from 'hono'
import { errorBody, httpStatusOf, notFoundRoute } from './errors.js'
import { escapeHtml, layout } from './oauth/pages.js'
import type { AuditFn } from './oauth/service.js'
import { IpRateLimiter } from './rate-limit.js'

/**
 * =============================================================================
 * ソース一式のダウンロード（/download）
 * =============================================================================
 * vellum の /download と同じ使い勝手: 画面でパスワードを入れると、リポジトリの ZIP が落ちてくる。
 * ログインとは別の入口なので、パスキーを持たない人にもパスワードだけ渡せば配れる。
 *
 * vellum から変えたところと、その理由:
 *   - ZIP は作業ツリーではなく `git archive`（コミット済みのファイルだけ）で作る。作業ツリーには
 *     .env や TLS の鍵が置かれうるので、ディレクトリをそのまま固めると秘密が混ざるため。
 *   - 既定では main だけを配る（ローカルの main と origin/main のうち新しいほう。SYNAPSTOR_DOWNLOAD_REF でほかのブランチ・タグに変えられる）。
 *     以前は「いちばん新しくコミットされたブランチ」を配っていたが、それではレビュー前の作業ブランチが
 *     push しただけで配布物になる。配るものは、取り込みを経たものに限る。
 *   - パスワードはクエリ文字列で受けない。URL はプロキシのアクセスログや閲覧履歴に残るため、本文（POST）だけにする。
 *   - 比較は起動ごとの乱数ソルトで scrypt を取ってから timing-safe に行い、接続元 IP ごとに試行回数を絞る（総当たり対策）。
 *   - 外（リバースプロキシ越し）に見せるかどうかは他の画面と同じ関所（SYNAPSTOR_EXPOSE とパスキーの有無）に従う。
 *     この入口だけを特別に開けると、パスキー登録前の公開 URL から総当たりされる面が増えるため。
 */

export interface DownloadConfig {
  /** 画面で入れるパスワード。設定されているときだけ /download を開ける。 */
  password: string
  /** git のディレクトリ（`.git`）。コンテナでは compose がホストの .git を読み取り専用で /src.git に渡す。 */
  gitDir: string
  /** 配るブランチ・タグ。省略時は main（ローカルの main と origin/main のうち新しいほう）。 */
  ref?: string
}

export interface SourceRef {
  /** 画面とファイル名に出す名前（`main`、`claude/xxx` など）。 */
  name: string
  commit: string
  committedAt: string
}

/** ブランチやタグの名前として受け付ける形。先頭の - はオプションに化けるので弾く。 */
export const DOWNLOAD_REF_PATTERN = /^(?!-)[A-Za-z0-9._/-]{1,200}$/

/** パスワードの最短の長さ。ログインと違いパスキーで守られない入口なので、総当たりに耐える長さを求める。 */
export const DOWNLOAD_PASSWORD_MIN_LENGTH = 12

/** ZIP の上限。リポジトリが育っても、メモリを食い尽くすほどの大きさにはしない。 */
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024

const execFileAsync = promisify(execFile)

async function git(gitDir: string, args: string[], maxBuffer = 1024 * 1024): Promise<Buffer> {
  // コンテナの UID（10001）とホストの .git の持ち主は違うので、safe.directory を外さないと git が読まない。
  // 読む先は自分で指定した gitDir だけなので、この 1 回の呼び出しに限って外す
  const { stdout } = await execFileAsync('git', ['-c', 'safe.directory=*', `--git-dir=${gitDir}`, ...args], {
    encoding: 'buffer',
    maxBuffer,
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return stdout
}

/**
 * ref を省いたときに配るブランチ。完全な名前で書くのは、`main` という名前のタグや
 * `refs/heads/origin/main` のような紛らわしい名前のブランチに先を越されないため
 * （git は短い名前を refs/tags → refs/heads → refs/remotes の順に探す）。
 * origin/main も見るのは、コンテナに渡した .git がリモート追跡しか持たない置きかた（bare の mirror や
 * 別ブランチで作業中のホスト）でも main を配れるようにするため。
 */
const LOCAL_MAIN = 'refs/heads/main'
const REMOTE_MAIN = 'refs/remotes/origin/main'

/** a が b の祖先（同じコミットを含む）か。判定できないときは false（＝新しいとは言えない）。 */
async function isAncestor(gitDir: string, a: string, b: string): Promise<boolean> {
  try {
    await git(gitDir, ['merge-base', '--is-ancestor', a, b])
    return true
  } catch {
    return false
  }
}

/**
 * ローカルの main と origin/main のどちらを配るか決める。
 * 以前はローカルの main を常に先にしていたが、ホストが `git fetch` だけで更新する置きかた
 * （アプリデプロイのように fetch してから特定のコミットを checkout し、HEAD が main から外れるもの）では
 * ローカルの main が古いまま止まり、それより後の版を誰も受け取れなくなった。
 * そこで、ローカルの main が origin/main の祖先（＝追いついていないだけ）なら origin/main を配る。
 * ローカルが先に進んでいる・分かれているときはローカルを配る。ホストの持ち主が手元で決めた main を、
 * 遠くの追跡ブランチで黙って上書きしないため（どちらも main で、作業ブランチは混ざらない）。
 */
async function resolveDefaultMain(gitDir: string): Promise<{ name: string; commit: string } | null> {
  const [local, remote] = await Promise.all([verifyCommit(gitDir, LOCAL_MAIN), verifyCommit(gitDir, REMOTE_MAIN)])
  if (local && remote && local !== remote && (await isAncestor(gitDir, local, remote))) return { name: 'main', commit: remote }
  const commit = local ?? remote
  return commit ? { name: 'main', commit } : null
}

/** 配る先が決まらないときのエラー。ログと起動時の警告に、直しかたまで出す。 */
export class SourceRefNotFoundError extends Error {
  constructor(detail: string) {
    super(`/download で配るコミットが決まりません（${detail}）。SYNAPSTOR_DOWNLOAD_REF に配るブランチかタグを書いてください（既定のブランチが master のリポジトリでは SYNAPSTOR_DOWNLOAD_REF=master）`)
    this.name = 'SourceRefNotFoundError'
  }
}

/**
 * 名前をコミット 1 つに解決する。無ければ null。
 * `git log <ref>` ではなく `rev-parse --verify` を使うのは、DOWNLOAD_REF_PATTERN が通す `a..b` を
 * 範囲として読ませないため（log は範囲も受け取り、名前と違うコミットを黙って返す）。
 * --end-of-options は、名前がオプションとして読まれる余地を git の側でも塞ぐ二重の守り。
 */
async function verifyCommit(gitDir: string, ref: string): Promise<string | null> {
  try {
    const out = (await git(gitDir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])).toString('utf8').trim()
    return /^[0-9a-f]{40,64}$/.test(out) ? out : null
  } catch {
    return null
  }
}

/** 配るコミットを決める。ref が無ければ main（ローカルと origin のうち新しいほう）。どちらも無ければ配らない。 */
export async function resolveSourceRef(config: Pick<DownloadConfig, 'gitDir' | 'ref'>): Promise<SourceRef> {
  let found: { name: string; commit: string } | null = null
  if (config.ref !== undefined) {
    // 設定を読む層でも確かめているが、この関数だけを呼ぶ経路でも git に渡す前に形を確かめる
    if (!DOWNLOAD_REF_PATTERN.test(config.ref)) throw new SourceRefNotFoundError('SYNAPSTOR_DOWNLOAD_REF の形が正しくありません')
    const commit = await verifyCommit(config.gitDir, config.ref)
    if (commit) found = { name: config.ref, commit }
    else throw new SourceRefNotFoundError(`SYNAPSTOR_DOWNLOAD_REF=${config.ref} が見つかりません`)
  } else {
    found = await resolveDefaultMain(config.gitDir)
    // ほかのブランチで代用しない。何が配られるか分からない状態より、配らないほうが安全
    if (!found) throw new SourceRefNotFoundError('refs/heads/main も refs/remotes/origin/main もありません')
  }
  // 時刻は、解決済みのハッシュで引く（名前をもう一度 git に解釈させない）
  const committedAt = (await git(config.gitDir, ['log', '-1', '--format=%cI', found.commit, '--'])).toString('utf8').trim()
  if (!committedAt) throw new SourceRefNotFoundError(`コミット ${found.commit} を読めません`)
  return { ...found, committedAt }
}

/** ZIP を作る。中身はコミット済みのファイルだけで、`synapstor-<ブランチ>/` の下にまとめる。 */
export async function archiveSource(gitDir: string, ref: SourceRef): Promise<{ filename: string; body: Buffer }> {
  const base = `synapstor-${ref.name.replace(/[^A-Za-z0-9._-]+/g, '-')}-${ref.commit.slice(0, 7)}`
  const body = await git(gitDir, ['archive', '--format=zip', `--prefix=${base}/`, ref.commit], MAX_ARCHIVE_BYTES)
  return { filename: `${base}.zip`, body }
}

const PAGE_STYLE = `<style>
input[type=password]{width:100%;font:16px/1.4 system-ui,sans-serif;padding:10px 12px;border:1px solid var(--muted);border-radius:4px;background:#fff;color:var(--ink)}
.actions button{width:100%}
</style>`

export function downloadPage(options: { ref: SourceRef | null; error?: string }): string {
  const { ref, error } = options
  // 配るブランチ・コミット・更新時刻はパスワードの前には出さない。ソースが公開されていると、
  // 動いている版が分かるだけで修正前の弱点を狙う材料になるため（ZIP の名前には入る）
  const source = ref
    ? ''
    : '<p class="warn">ソースの置き場を読めません。ホストの設定（SYNAPSTOR_DOWNLOAD_GIT_DIR と SYNAPSTOR_DOWNLOAD_REF）を確かめてください。</p>'
  return layout(
    'ソースコードのダウンロード',
    `<h1>ソースコードのダウンロード</h1>
<p>Synapstor のソースコード一式を ZIP 形式でダウンロードします。ダウンロード用のパスワードを入力してください。</p>
${source}
${error ? `<p class="warn" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/api/download-source">
<label for="password">パスワード</label>
<input type="password" id="password" name="password" required autofocus autocomplete="current-password">
<div class="actions"><button class="allow" type="submit">ダウンロード（ZIP）</button></div>
</form>
<p class="note">ZIP にはコミット済みのファイルだけが入ります（.env や鍵などの手元のファイルは入りません）。</p>`,
    PAGE_STYLE,
  )
}

export interface MountDownloadOptions {
  config: DownloadConfig | null
  clientIp: (c: Context) => string
  audit: (c: Context) => AuditFn
  now: () => number
}

/** git のディレクトリを読めないときの、利用者が直せる形の説明（読めるなら null）。 */
export function gitDirProblem(gitDir: string): string | null {
  try {
    accessSync(gitDir, constants.R_OK | constants.X_OK)
    return null
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
    // 権限なら持ち主とモードを見れば分かるので、コンテナの UID まで書いて調べる先を絞る
    const hint = code === 'ENOENT'
      ? 'ホストの .git の場所（compose では SYNAPSTOR_SOURCE_GIT_DIR）を確かめてください'
      : `コンテナ（UID ${process.getuid?.() ?? '?'}）から読めるよう、ホストの .git を 0755 などにしてください`
    return `SYNAPSTOR_DOWNLOAD_GIT_DIR（git のディレクトリ）を読めません: ${gitDir}（${code}）。${hint}。直るまで /download は ZIP を配りません`
  }
}

// ログインの文脈（Env の auth）は使わないので、mountOAuth と同じく app の型を問わない
export function mountDownload(app: Hono<any>, options: MountDownloadOptions): void {
  const { config } = options
  // 長さの違いからも推測されないよう、起動ごとの乱数ソルトで scrypt してから timing-safe に比べる
  const passwordSalt = config ? randomBytes(16) : null
  const expectedPasswordKey = config && passwordSalt ? scryptSync(config.password, passwordSalt, 32) : null
  /** パスワードの試行。IP あたり 10 分に 10 回（正しいものも数える。ZIP を作るのは重いので連打させない）。 */
  const limiter = new IpRateLimiter(10, 10 * 60 * 1000, options.now)
  // ZIP は 1 つずつ作る。並べて作らせるとメモリと CPU を同時に食うため
  let busy = false

  // 起動した時点で配る先を確かめておく。main が無いリポジトリ（既定が master など）では /download が
  // 閉じたままになるので、誰かが画面を開く前にログで気づけるようにする。待たずに投げるのは、
  // git の応答で起動を遅らせないため
  if (config) {
    const unreadable = gitDirProblem(config.gitDir)
    if (unreadable) console.warn(`[synapstor] 警告: ${unreadable}`)
    else void resolveSourceRef(config).catch((error: unknown) => {
      console.warn(`[synapstor] 警告: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  app.get('/download', async (c) => {
    if (!config) throw notFoundRoute('/download')
    const ref = await resolveSourceRef(config).catch((error: unknown) => {
      console.error('[synapstor] /download: ソースを読めません:', error)
      return null
    })
    c.header('cache-control', 'no-store')
    return c.html(downloadPage({ ref }))
  })

  app.post('/api/download-source', async (c) => {
    if (!config) throw notFoundRoute('/api/download-source')
    const isJson = (c.req.header('content-type') ?? '').includes('application/json')
    const fail = async (error: SynapstorError) => {
      if (error.code === 'RATE_LIMITED' && error.extra.retry_after_s !== undefined) c.header('retry-after', String(error.extra.retry_after_s))
      const status = httpStatusOf(error) as 403
      if (isJson) return c.json(errorBody(error), status)
      const ref = await resolveSourceRef(config).catch(() => null)
      return c.html(downloadPage({ ref, error: error.message }), status)
    }

    const attempt = limiter.take(options.clientIp(c))
    if (!attempt.ok) {
      options.audit(c)({ kind: 'download', outcome: 'warn', detail: 'rate limited' })
      return fail(new SynapstorError('RATE_LIMITED', '試行が多すぎます。しばらく待ってからやり直してください', 'Wait and retry.', { retry_after_s: attempt.retryAfterS }))
    }

    let password: unknown
    try {
      password = isJson ? ((await c.req.json()) as { password?: unknown }).password : (await c.req.parseBody()).password
    } catch {
      password = undefined
    }
    if (
      typeof password !== 'string' ||
      !passwordSalt ||
      !expectedPasswordKey ||
      !timingSafeEqual(scryptSync(password, passwordSalt, 32), expectedPasswordKey)
    ) {
      options.audit(c)({ kind: 'download', outcome: 'fail', detail: 'wrong password' })
      return fail(new SynapstorError('FORBIDDEN', 'パスワードが正しくありません', 'Check the download password and retry.'))
    }

    if (busy) return fail(new SynapstorError('RATE_LIMITED', 'ほかのダウンロードを準備しています。少し待ってからやり直してください', 'Retry in a few seconds.', { retry_after_s: 5 }))
    busy = true
    try {
      const ref = await resolveSourceRef(config)
      const { filename, body } = await archiveSource(config.gitDir, ref)
      options.audit(c)({ kind: 'download', outcome: 'ok', detail: `${ref.name}@${ref.commit.slice(0, 12)}` })
      return c.body(new Uint8Array(body), 200, {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${filename}"`,
        'content-length': String(body.length),
        'cache-control': 'no-store',
      })
    } catch (error) {
      console.error('[synapstor] /api/download-source: ZIP を作れませんでした:', error)
      return fail(new SynapstorError('INTERNAL', 'ZIP の作成に失敗しました', 'Check the `synapstor serve` logs, SYNAPSTOR_DOWNLOAD_GIT_DIR and SYNAPSTOR_DOWNLOAD_REF.'))
    } finally {
      busy = false
    }
  })
}
