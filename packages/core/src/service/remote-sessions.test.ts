import { isSynapstorError, parseActor, remoteSessionUrl, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'
import { serverWorktreeId } from './worktrees.js'

/**
 * クラウドのセッション（Claude Code on the web、0016_remote_sessions.sql、decisions §29）:
 *   claude.ai のコネクタは OAuth の 1 主体なので、並行するクラウドのセッションは同じ actor・同じ端末名で届く。
 *   remote_session_id で行を見分け、別の作業の行に混ぜないこと。終わったら、きれいな作業コピーだけ片付けること。
 */

const human = parseActor('human:synaps')
const cloud = parseActor('agent:claude-web')
const S1 = 'session_01AAAAAAAAAAAAAAAAAAAAAAAA'
const S2 = 'session_01BBBBBBBBBBBBBBBBBBBBBBBB'
const WT1 = '1'.repeat(32)
const WT2 = '2'.repeat(32)
const MINUTE = 60_000

function setup() {
  const clock = new ManualClock()
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: false })
  core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', repos: ['github.com/example/widget'], body: '# x\n' })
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

const start = (remote: string, worktreeId: string, extra: Record<string, unknown> = {}) => ({
  target: 'session' as const,
  action: 'start' as const,
  title: `work ${remote.slice(-4)}`,
  host: 'claude-cloud',
  project: 'https://github.com/example/widget',
  remote_session_id: remote,
  worktree_id: worktreeId,
  worktree_label: 'widget',
  git_branch: `claude/${remote.slice(-6).toLowerCase()}`,
  git_head: 'abcdef1',
  git_dirty: 0,
  ...extra,
})

describe('クラウドのセッション', () => {
  it('同じ主体・同じ端末名でも、remote_session_id ごとに別の行になり、update は自分の行にだけ付く', () => {
    const { core, clock } = setup()
    // 同じコネクタで先にツールを呼んだ（auto のセッションができる）別のチャットがあっても、それを引き継がない
    core.noteToolCall(cloud)
    const a = core.reportStatus(cloud, start(S1, WT1))
    const b = core.reportStatus(cloud, start(S2, WT2))
    expect(a.session.id).not.toBe(b.session.id)
    expect(a.session.remote_session_id).toBe(S1)
    expect(core.repos.sessions.findById(a.session.id)!.source).toBe('report')

    clock.advance(5 * MINUTE)
    core.reportStatus(cloud, { target: 'session', action: 'update', remote_session_id: S1, message: 'pushed', worktree_id: WT1, git_ahead: 0, git_dirty: 0 })
    expect(core.repos.sessions.findById(a.session.id)!.last_seen_at).toBe(clock.now().toISOString())
    expect(core.repos.sessions.findById(b.session.id)!.last_seen_at).not.toBe(clock.now().toISOString())

    const list = core.listWorktrees(human)
    const sessions = list.repos.flatMap((r) => r.worktrees).flatMap((w) => w.sessions)
    expect(sessions.map((s) => s.remote_session_id).sort()).toEqual([S1, S2])
  })

  it('同じ remote_session_id の start は作業中の行を引き継ぐ（二重に作らない）', () => {
    const { core } = setup()
    const first = core.reportStatus(cloud, start(S1, WT1))
    const again = core.reportStatus(cloud, start(S1, WT1, { title: 'renamed' }))
    expect(again.session.id).toBe(first.session.id)
    expect(again.session.title).toBe('renamed')
  })

  it('作業中の行が無い remote_session_id の update は、別の行に付けずに start を求める', () => {
    const { core } = setup()
    core.reportStatus(cloud, start(S1, WT1))
    const error = catchError(() => core.reportStatus(cloud, { target: 'session', action: 'update', remote_session_id: S2, message: 'x' }))
    expect(error.code).toBe('VALIDATION_FAILED')
  })

  it('session_id と remote_session_id が食い違えば断る', () => {
    const { core } = setup()
    const a = core.reportStatus(cloud, start(S1, WT1))
    const error = catchError(() => core.reportStatus(cloud, { target: 'session', action: 'update', session_id: a.session.id, remote_session_id: S2 }))
    expect(error.code).toBe('VALIDATION_FAILED')
  })

  it('end で、push 済みで変更の無い作業コピーは片付け済みに、未 push が残るものは残す', () => {
    const { core } = setup()
    core.reportStatus(cloud, start(S1, WT1))
    core.reportStatus(cloud, start(S2, WT2))
    core.reportStatus(cloud, { target: 'session', action: 'end', remote_session_id: S1, summary: 'done', worktree_id: WT1, git_ahead: 0, git_dirty: 0 })
    core.reportStatus(cloud, { target: 'session', action: 'end', remote_session_id: S2, summary: 'left', worktree_id: WT2, git_ahead: 2, git_dirty: 0 })
    expect(core.repos.worktrees.findById(serverWorktreeId('claude-cloud', WT1))!.gone_at).not.toBeNull()
    expect(core.repos.worktrees.findById(serverWorktreeId('claude-cloud', WT2))!.gone_at).toBeNull()
  })

  it('HEAD の無い（一部の項目だけの）報告は、送らなかった項目を消さない。HEAD を含む報告は全体を上書きする', () => {
    const { core } = setup()
    core.reportStatus(cloud, start(S1, WT1, { git_upstream: 'origin/x', git_ahead: 1, git_behind: 0 }))
    const id = serverWorktreeId('claude-cloud', WT1)
    core.reportStatus(cloud, { target: 'session', action: 'update', remote_session_id: S1, worktree_id: WT1, git_ahead: 0 })
    expect(core.repos.worktrees.findById(id)).toMatchObject({ label: 'widget', branch: 'claude/aaaaaa', head: 'abcdef1', upstream: 'origin/x', ahead: 0, dirty: 0 })
    // detached HEAD（ブランチを送らない、全体の写し）はブランチを消す
    core.reportStatus(cloud, { target: 'session', action: 'update', remote_session_id: S1, worktree_id: WT1, git_head: '1234567', git_dirty: 0 })
    expect(core.repos.worktrees.findById(id)).toMatchObject({ label: 'widget', branch: null, head: '1234567', upstream: null, ahead: null })
  })

  it('upstream の無い（一度も push していない）作業コピーは、end でも片付けない', () => {
    const { core } = setup()
    core.reportStatus(cloud, start(S1, WT1))
    core.reportStatus(cloud, { target: 'session', action: 'end', remote_session_id: S1, worktree_id: WT1, git_dirty: 0 })
    expect(core.repos.worktrees.findById(serverWorktreeId('claude-cloud', WT1))!.gone_at).toBeNull()
  })

  it('形の合わない id は入力で断り、リンクは固定の形からしか組まない', () => {
    const { core } = setup()
    for (const bad of ['https://evil.example/session_01AAAAAAAAAAAAAAAAAAAA', 'session_short', 'session_01AAAAAAAAAAAAAAAA/../x', 'cse_01AAAAAAAAAAAAAAAAAAAAAAAA']) {
      expect(catchError(() => core.reportStatus(cloud, start(bad, WT1))).code).toBe('VALIDATION_FAILED')
    }
    expect(remoteSessionUrl(S1)).toBe(`https://claude.ai/code/${S1}`)
    expect(remoteSessionUrl('javascript:alert(1)')).toBeNull()
    expect(remoteSessionUrl(null)).toBeNull()
  })

  it('remote_session_id の無い報告は今までどおり（端末で拾い、auto を引き継ぐ）', () => {
    const { core } = setup()
    const laptop = parseActor('agent:claude-code.laptop')
    core.noteToolCall(laptop, { host: 'laptop' })
    const started = core.reportStatus(laptop, { target: 'session', action: 'start', title: 'x', host: 'laptop' })
    expect(core.repos.sessions.findById(started.session.id)!.source).toBe('report')
    expect(started.session.remote_session_id ?? null).toBeNull()
  })
})
