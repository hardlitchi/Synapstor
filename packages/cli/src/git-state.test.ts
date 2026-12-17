import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { countPorcelainV2, readGitState, readWorktreeSalt, worktreeId } from './git-state.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-git-'))
  dirs.push(dir)
  return dir
}

// テストの git は利用者の設定を読まない（グローバルの fsmonitor や署名の設定で結果が変わらないように）
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, stdio: 'pipe' }).toString()

/** 上流（bare）と、そこから clone した作業コピーを作る。作業コピーは 1 つ先・変更 2 つ。 */
function repoWithUpstream(): { work: string } {
  const root = tempDir()
  const bare = join(root, 'origin.git')
  const work = join(root, 'widget')
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { env: gitEnv, stdio: 'pipe' })
  execFileSync('git', ['clone', bare, work], { env: gitEnv, stdio: 'pipe' })
  writeFileSync(join(work, 'a.txt'), 'a\n')
  writeFileSync(join(work, 'b.txt'), 'b\n')
  git(work, 'add', '.')
  git(work, 'commit', '-m', 'init')
  git(work, 'push', '-u', 'origin', 'main')
  writeFileSync(join(work, 'c.txt'), 'c\n')
  git(work, 'add', '.')
  git(work, 'commit', '-m', 'second')
  writeFileSync(join(work, 'a.txt'), 'changed\n')
  writeFileSync(join(work, 'b.txt'), 'changed\n')
  // 追跡していないファイルは数えない
  writeFileSync(join(work, 'untracked.txt'), 'x\n')
  return { work }
}

describe('作業コピーの git の状態', () => {
  it('ブランチ・HEAD・upstream・先行と遅れ・変更の数を読み、パスは id にしか使わない', async () => {
    const { work } = repoWithUpstream()
    const state = await readGitState(join(work), 'salt')
    expect(state).toMatchObject({ worktree_label: 'widget', git_branch: 'main', git_upstream: 'origin/main', git_ahead: 1, git_behind: 0, git_dirty: 2 })
    expect(state!.git_head).toMatch(/^[0-9a-f]{40}$/)
    expect(state!.worktree_id).toMatch(/^[0-9a-f]{32}$/)
    expect(JSON.stringify(state)).not.toContain(work)
    // 同じ salt・同じフォルダなら同じ id。salt が違えば別の id（パスを総当たりで当てられない）
    expect((await readGitState(work, 'salt'))!.worktree_id).toBe(state!.worktree_id)
    expect((await readGitState(work, 'other'))!.worktree_id).not.toBe(state!.worktree_id)
  })

  it('detached HEAD はブランチ無し。git の外は null', async () => {
    const { work } = repoWithUpstream()
    git(work, 'checkout', '--detach', 'HEAD~1')
    const state = await readGitState(work, 'salt')
    expect(state!.git_branch).toBeUndefined()
    expect(state!.git_upstream).toBeUndefined()
    expect(await readGitState(tempDir(), 'salt')).toBeNull()
  })

  it('リポジトリの設定が fsmonitor やフィルタを定義していたら、変更を数えない（外部コマンドを起動しない）', async () => {
    const { work } = repoWithUpstream()
    const marker = join(tempDir(), 'ran')
    // 受け取ったフォルダの .git/config に仕込まれていても、フックからは動かさない
    git(work, 'config', 'core.fsmonitor', `touch ${marker}`)
    git(work, 'config', 'filter.evil.clean', `touch ${marker}`)
    writeFileSync(join(work, '.gitattributes'), '*.txt filter=evil\n')
    const state = await readGitState(work, 'salt')
    expect(state!.git_dirty).toBeUndefined()
    expect(state!.git_branch).toBe('main')
    expect(existsSync(marker)).toBe(false)
  })

  it('porcelain v2 の改名の元の名前を数えない', () => {
    const out = ['1 .M N... 100644 100644 100644 a a a.txt', '2 R. N... 100644 100644 100644 a a R100 new.txt', '1 old-name-looks-like-entry.txt', 'u UU N... 1 2 3 4 a b c d x.txt', ''].join('\0')
    expect(countPorcelainV2(out)).toBe(3)
  })

  it('salt は端末ごとに 1 つ作って 0600 で持つ', () => {
    const dir = join(tempDir(), '.synapstor')
    const salt = readWorktreeSalt(dir)
    expect(salt).toMatch(/^[0-9a-f]{64}$/)
    expect(readWorktreeSalt(dir)).toBe(salt)
    if (process.platform !== 'win32') expect(statSync(join(dir, 'worktree-salt')).mode & 0o777).toBe(0o600)
    expect(worktreeId(salt!, '/a')).not.toBe(worktreeId(salt!, '/b'))
  })
})
