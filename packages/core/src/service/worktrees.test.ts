import { isSynapstorError, parseActor, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'
import { serverWorktreeId } from './worktrees.js'

/**
 * 作業コピー（decisions §29、0014_worktrees.sql）:
 *   端末が report_status に添えた git の状態を写し、リポジトリ → 作業コピー → セッション → タスクで引けること。
 *   repos の推測で project を決めないこと、物理削除しないこと、他の端末の行を上書きできないこと。
 */

const human = parseActor('human:synaps')
const agentA = parseActor('agent:claude-code.laptop')
const agentB = parseActor('agent:gemini-cli.server')
const WT = 'a'.repeat(32)
const MINUTE = 60_000

function setup() {
  const clock = new ManualClock()
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: false })
  return { core, repos, clock }
}

function catchError(fn: () => unknown): SynapstorError {
  try {
    fn()
  } catch (error) {
    if (isSynapstorError(error)) return error
    throw error
  }
  throw new Error('SynapstorError が投げられませんでした')
}

const git = { worktree_id: WT, worktree_label: 'widget', git_branch: 'feat/x', git_head: 'abcdef1', git_upstream: 'origin/feat/x', git_ahead: 2, git_behind: 0, git_dirty: 3 }

describe('作業コピー', () => {
  it('start で作り、セッションに結び付け、ダッシュボードとリポジトリの一覧に出す', () => {
    const { core } = setup()
    const project = core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', repos: ['github.com/example/widget'], body: '# x\n' })
    const started = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', host: 'laptop', project: 'git@github.com:example/widget.git', ...git })
    const id = serverWorktreeId('laptop', WT)

    const dashboard = core.dashboardSummary(human)
    const session = dashboard.sessions.find((s) => s.id === started.session.id)!
    expect(session.worktree).toMatchObject({ id, label: 'widget', repo_key: 'github.com/example/widget', branch: 'feat/x', ahead: 2, dirty: 3 })
    expect(dashboard.local_changes?.map((w) => w.id)).toEqual([id])

    const list = core.listWorktrees(human)
    expect(list.repos).toHaveLength(1)
    expect(list.repos[0]!.project?.id).toBe(project.node.id)
    expect(list.repos[0]!.worktrees[0]!.sessions.map((s) => s.id)).toEqual([started.session.id])
  })

  it('update で上書きし、update に remote が無くても repo_key を残す。変更が無くなれば要確認から外れる', () => {
    const { core, clock } = setup()
    const started = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', host: 'laptop', project: 'https://github.com/example/widget', ...git }, { source: 'hook' })
    clock.advance(5 * MINUTE)
    core.reportStatus(agentA, { target: 'session', action: 'update', session_id: started.session.id, ...git, git_ahead: 0, git_dirty: 0, git_head: '1234567' })
    const worktree = core.repos.worktrees.findById(serverWorktreeId('laptop', WT))!
    expect(worktree).toMatchObject({ repo_key: 'github.com/example/widget', head: '1234567', ahead: 0, dirty: 0 })
    expect(core.dashboardSummary(human).local_changes).toEqual([])
  })

  it('セッションが持っているタスクを作業コピーから引ける（リース経由）', () => {
    const { core } = setup()
    const started = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', host: 'laptop', ...git })
    const task = core.createNode(agentA, { path: '/projects/widget/tasks/fix', kind: 'task', tldr: 'fix it', status: 'active', body: '# fix\n', claim: true }, { host: 'laptop' })
    const list = core.listWorktrees(human)
    expect(list.repos[0]!.repo_key).toBeNull()
    expect(list.repos[0]!.project).toBeNull()
    expect(list.repos[0]!.worktrees[0]!.tasks.map((t) => t.id)).toEqual([task.node.id])
    expect(started.session.id).toBeTruthy()
  })

  it('repos に無いリポジトリは project に結び付けない（推測しない）', () => {
    const { core } = setup()
    core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', body: '# x\n' })
    // フックからの start は、当たらない project= でも紐付けずに始める
    core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', host: 'laptop', project: 'https://github.com/example/widget', ...git }, { source: 'hook' })
    const list = core.listWorktrees(human)
    expect(list.repos[0]!.repo_key).toBe('github.com/example/widget')
    expect(list.repos[0]!.project).toBeNull()
  })

  it('同じ id を別の端末から送っても、別の作業コピーになる', () => {
    const { core } = setup()
    core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', host: 'laptop', ...git })
    core.reportStatus(agentB, { target: 'session', action: 'start', title: 'y', host: 'server', ...git, git_branch: 'main' })
    expect(core.repos.worktrees.findById(serverWorktreeId('laptop', WT))!.branch).toBe('feat/x')
    expect(core.repos.worktrees.findById(serverWorktreeId('server', WT))!.branch).toBe('main')
  })

  it('表示を壊すブランチ名は入れない（報告は受ける）。ラベルからパスの区切りを落とす', () => {
    const { core } = setup()
    core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', host: 'laptop', ...git, git_branch: 'evil‮name', worktree_label: '../etc' })
    const worktree = core.repos.worktrees.findById(serverWorktreeId('laptop', WT))!
    expect(worktree.branch).toBeNull()
    expect(worktree.label).toBe('..etc')
  })

  it('片付け済みは人だけ。一覧から外れ、また報告が来たら戻る。行は消せない', () => {
    const { core, repos } = setup()
    const started = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', host: 'laptop', ...git })
    const id = serverWorktreeId('laptop', WT)
    expect(catchError(() => core.markWorktreeGone(agentA, id)).code).toBe('FORBIDDEN')
    expect(core.markWorktreeGone(human, id).worktree.gone_at).not.toBeNull()
    expect(core.listWorktrees(human).repos).toEqual([])
    expect(core.listWorktrees(human, { include_gone: 'true' }).repos).toHaveLength(1)
    core.reportStatus(agentA, { target: 'session', action: 'update', session_id: started.session.id, ...git })
    expect(core.listWorktrees(human).repos).toHaveLength(1)
    expect(() => repos.db.prepare('DELETE FROM worktrees').run()).toThrow(/削除できません/)
  })

  it('git の項目の無い報告は作業コピーに触れない', () => {
    const { core } = setup()
    const started = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x' })
    expect(core.dashboardSummary(human).sessions.find((s) => s.id === started.session.id)!.worktree).toBeNull()
    expect(core.listWorktrees(human).repos).toEqual([])
  })
})
