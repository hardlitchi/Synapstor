import { isSynapstorError, parseActor, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * 「最近の更新」（GET /api/activity、decisions §34）の契約。
 * change_log の 8 種を、版の status の比較で引退・復元に分け、担当（claim / release）の版は既定で外すこと。
 * ノードごとの表示は最新の 1 件だけを今の名前で返し、リンク先（node.id）が移動の後でも変わらないこと。
 */

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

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

describe('最近の更新', () => {
  it('作成・更新・移動・引退・削除・復元を呼びわけ、新しい順に並べる', () => {
    const { core, clock } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'A', body: 'x' })
    clock.advance(1000)
    core.proposeMutation(agent, { ref: a.node.id, base_rev: 1, reason: '追記', ops: [{ op: 'append', text: 'y' }], tldr_unchanged_ack: true })
    clock.advance(1000)
    core.proposeMutation(agent, { ref: a.node.id, base_rev: 2, reason: '整理', ops: [{ op: 'move', new_path: '/notes/b' }] })
    clock.advance(1000)
    core.proposeMutation(agent, { ref: a.node.id, base_rev: 3, reason: '終わった', status: 'deprecated', tags: ['lifecycle:done'] })
    clock.advance(1000)
    core.archiveNode(agent, { ref: a.node.id, base_rev: 4, reason: '誤作成' })
    clock.advance(1000)
    core.restoreNode(human, a.node.id, { base_rev: 5, reason: 'まだ使う' })

    const all = core.listActivity(human, { view: 'all' })
    expect(all.items.map((item) => item.action)).toEqual(['restored', 'archived', 'retired', 'moved', 'updated', 'created'])
    const moved = all.items.find((item) => item.action === 'moved')!
    expect(moved).toMatchObject({ path: '/notes/b', from_path: '/notes/a', actor: 'agent:claude-code' })
    expect(all.items.find((item) => item.action === 'archived')?.revision?.message).toBe('誤作成')
    // どの行も今の head を指す（移動の前の行でも、飛び先と表題は今の名前）
    expect(new Set(all.items.map((item) => item.node.path))).toEqual(new Set(['/notes/b']))
    expect(all.next_cursor).toBeNull()
  })

  it('ノードごとは最新の 1 件だけ。更新の新しいノードが先に来る', () => {
    const { core, clock } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'A', body: 'x' })
    clock.advance(1000)
    core.createNode(agent, { path: '/notes/b', kind: 'memory', tldr: 'B', body: 'x' })
    clock.advance(1000)
    core.proposeMutation(agent, { ref: a.node.id, base_rev: 1, reason: '追記', ops: [{ op: 'append', text: 'y' }], tldr: 'A2' })

    const page = core.listActivity(human)
    expect(page.items.map((item) => [item.node.path, item.action])).toEqual([
      ['/notes/a', 'updated'],
      ['/notes/b', 'created'],
    ])
    expect(page.items[0]?.node.tldr).toBe('A2')
    expect(page.next_cursor).toBeNull()
  })

  it('担当（claim / release）の版は既定で外し、groups=lease で見える。claim つきの作成は作成のまま', () => {
    const { core } = setup()
    const session = core.reportStatus(agent, { target: 'session', action: 'start', title: 'work' }).session.id
    const task = core.createNode(agent, { path: '/projects/x/tasks/t', kind: 'task', tldr: 'T', status: 'active', body: '# t\n' })
    core.claimTask(agent, { ref: task.node.id, session_id: session })
    core.releaseTask(agent, { ref: task.node.id, session_id: session })
    core.createNode(agent, { path: '/projects/x/tasks/u', kind: 'task', tldr: 'U', status: 'active', body: '# u\n', claim: true }, { host: null })

    const defaults = core.listActivity(human, { view: 'all' })
    expect(defaults.items.map((item) => [item.node.path, item.action])).toEqual([
      ['/projects/x/tasks/u', 'created'],
      ['/projects/x/tasks/t', 'created'],
    ])
    // ノードごとでも、担当の操作が最新でも作成の行が残る（担当で押し流さない）
    expect(core.listActivity(human).items.map((item) => item.action)).toEqual(['created', 'created'])

    const lease = core.listActivity(human, { view: 'all', groups: 'lease' })
    expect(lease.items.map((item) => item.action)).toEqual(['lease', 'lease'])
  })

  it('提案と承認・却下。承認は判断した人と提案者を分けて返す', () => {
    const { core } = setup()
    const spec = core.createNode(human, { path: '/spec/auth', kind: 'spec', tldr: '認証', body: '# 認証\n', status: 'active' })
    const p1 = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: 'タグ', tags: ['domain:auth'] })
    core.reviewProposal(human, p1.revision.id, 'approve')
    const p2 = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 2, reason: '題', title: '認証方式' })
    core.reviewProposal(human, p2.revision.id, 'reject')

    const all = core.listActivity(human, { view: 'all', groups: 'review' })
    expect(all.items.map((item) => item.action)).toEqual(['rejected', 'proposed', 'approved', 'proposed'])
    expect(all.items[0]).toMatchObject({ actor: 'human:synaps', proposer: 'agent:claude-code', revision: { id: p2.revision.id, state: 'rejected' } })
    expect(all.items[1]).toMatchObject({ actor: 'agent:claude-code', revision: { id: p2.revision.id } })
    expect(all.items[1]?.proposer).toBeUndefined()
  })

  it('すべての操作は seq で続きから読める。ノードごとに cursor を渡すと断る', () => {
    const { core } = setup()
    for (let i = 0; i < 5; i += 1) core.createNode(agent, { path: `/notes/n${i}`, kind: 'memory', tldr: `N${i}`, body: 'x' })
    const first = core.listActivity(human, { view: 'all', limit: 2 })
    expect(first.items.map((item) => item.node.path)).toEqual(['/notes/n4', '/notes/n3'])
    const second = core.listActivity(human, { view: 'all', limit: 2, cursor: first.next_cursor! })
    expect(second.items.map((item) => item.node.path)).toEqual(['/notes/n2', '/notes/n1'])
    const third = core.listActivity(human, { view: 'all', limit: 2, cursor: second.next_cursor! })
    expect(third.items.map((item) => item.node.path)).toEqual(['/notes/n0'])
    expect(third.next_cursor).toBeNull()

    expect(catchError(() => core.listActivity(human, { view: 'node', cursor: first.next_cursor! })).code).toBe('VALIDATION_FAILED')
    // 別の絞り込みのカーソルの使い回しは気づかせる
    expect(catchError(() => core.listActivity(human, { view: 'all', groups: 'edit', cursor: first.next_cursor! })).code).toBe('VALIDATION_FAILED')
  })

  it('エージェントからも読める（Read ACL はない、§30）', () => {
    const { core } = setup()
    core.createNode(human, { path: '/notes/a', kind: 'memory', tldr: 'A', body: 'x' })
    expect(core.listActivity(agent).items).toHaveLength(1)
  })
})
