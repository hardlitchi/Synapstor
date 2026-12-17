import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/**
 * 作業コピーの git の状態を読む（decisions §29）。synapstor hook が report_status に添えて送る。
 *
 * 作業フォルダは信頼できないリポジトリのこともある（受け取ったフォルダをそのまま開くなど）。そこで:
 * - リポジトリの設定から外部コマンドを起動しうる読みかたをしない。rev-parse / rev-list は ref と
 *   オブジェクトを読むだけで、fsmonitor もフィルタも動かさない。
 * - 変更のファイル数（status）だけはファイルを読むので、`core.fsmonitor` を止め、さらにリポジトリ自身の設定
 *   （.git/config とその include）がフィルタや fsmonitor を定義していたら数えない（null）。利用者のグローバルな
 *   設定（git-lfs など）は利用者が入れたものなので信頼する。
 * - fetch しない（ネットワークも資格情報も使わない）。behind は最後に fetch した時点の遅れ。
 * - 送るのは数と名前だけ。絶対パス・ファイル名・差分・コミットメッセージは送らない。
 * - どれも 1 秒で切り、失敗は null（フックは速く静かに終わるのが役目）。
 */

export interface GitStateReport {
  worktree_id: string
  worktree_label: string
  git_branch?: string
  git_head?: string
  git_upstream?: string
  git_ahead?: number
  git_behind?: number
  git_dirty?: number
}

export type GitRunner = (cwd: string, args: string[]) => Promise<string | null>

/** git を 1 回動かす。cwd はホームにする（Windows は実行ファイルをカレントから先に探すので、作業フォルダの git.exe を起動しない）。 */
export const runGit: GitRunner = (cwd, args) =>
  new Promise((resolveGit) => {
    execFile(
      'git',
      ['-C', cwd, '-c', 'core.fsmonitor=false', '--no-optional-locks', ...args],
      { cwd: homedir(), timeout: 1000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolveGit(error ? null : String(stdout)),
    )
  })

/**
 * 作業コピーの id。端末ごとの乱数（salt）と最上位フォルダの実パスのハッシュ。
 * salt を混ぜるのは、`/home/<名前>/<リポジトリ>` のような推測しやすいパスを総当たりで割り出させないため。
 */
export function worktreeId(salt: string, toplevel: string): string {
  return createHash('sha256').update(`${salt}\0${toplevel}`).digest('hex').slice(0, 32)
}

/** salt を読む（無ければ作る。0600）。作れなければ null（作業コピーは送らない）。 */
export function readWorktreeSalt(synapstorDir: string): string | null {
  const path = join(synapstorDir, 'worktree-salt')
  try {
    const value = readFileSync(path, 'utf8').trim()
    if (/^[0-9a-f]{64}$/.test(value)) return value
  } catch {
    // 無い
  }
  try {
    mkdirSync(synapstorDir, { recursive: true, mode: 0o700 })
    const value = randomBytes(32).toString('hex')
    writeFileSync(path, `${value}\n`, { mode: 0o600 })
    chmodSync(path, 0o600)
    return value
  } catch {
    return null
  }
}

/** `git status --porcelain=v2 -z` の出力から、変更のある追跡中のファイルの数を数える。 */
export function countPorcelainV2(output: string): number {
  const records = output.split('\0')
  let count = 0
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (record.startsWith('1 ') || record.startsWith('u ')) count++
    else if (record.startsWith('2 ')) {
      count++
      // 改名・複製は元の名前が次の 1 件として続くので飛ばす（ファイル名が「1 」で始まっても数え違えない）
      i++
    }
  }
  return count
}

/** リポジトリ自身の設定が、status で外部コマンドを起動しうるものを定義しているか。 */
function repoConfigRunsCommands(output: string | null): boolean {
  return output !== null && output.trim() !== ''
}

/**
 * cwd の作業コピーの状態。git の外なら null。
 * salt は readWorktreeSalt で読んだもの（テストでは固定値を渡す）。
 */
export async function readGitState(cwd: string, salt: string, git: GitRunner = runGit): Promise<GitStateReport | null> {
  const toplevel = (await git(cwd, ['rev-parse', '--show-toplevel']))?.trim()
  if (!toplevel) return null
  const [head, branch, upstream, localConfig] = await Promise.all([
    git(toplevel, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    git(toplevel, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    git(toplevel, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
    // --includes: status は include 先の設定も読むので、ここでも同じ範囲を見る
    git(toplevel, ['config', '--local', '--includes', '--get-regexp', '^(core\\.fsmonitor|filter\\..*\\.(clean|smudge|process))$']),
  ])
  const report: GitStateReport = { worktree_id: worktreeId(salt, toplevel), worktree_label: basename(toplevel) || 'repo' }
  const sha = head?.trim()
  if (sha && /^[0-9a-f]{7,64}$/.test(sha)) report.git_head = sha
  const name = branch?.trim()
  if (name) report.git_branch = name.slice(0, 255)
  const up = upstream?.trim()
  if (up && up !== '@{upstream}') {
    report.git_upstream = up.slice(0, 255)
    const counts = (await git(toplevel, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']))?.trim().split(/\s+/)
    if (counts?.length === 2 && counts.every((n) => /^\d+$/.test(n))) {
      report.git_ahead = Math.min(Number(counts[0]), 1_000_000)
      report.git_behind = Math.min(Number(counts[1]), 1_000_000)
    }
  }
  if (!repoConfigRunsCommands(localConfig)) {
    const status = await git(toplevel, ['status', '--porcelain=v2', '-z', '--untracked-files=no', '--ignore-submodules=all'])
    if (status !== null) report.git_dirty = Math.min(countPorcelainV2(status), 1_000_000)
  }
  return report
}
