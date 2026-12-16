// 読まれ方（decisions §57、0027_node_reads）の契約: fetch_node と Web で開いたときだけ数え、30 分以内の読み直しは数えず、
// 人だけが見られ、ほかの人の読み方はまとめて返し、一覧（確認待ち・判断待ち・忘れられた・書かれるだけ・引退後）を正しく分ける。
import { isSynapstorError, parseActor, USAGE_READ_GAP_MINUTES, type Principal, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

const owner: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
const bob: Principal = parseActor('human:bob', { sponsor: 'human:bob', isOwner: false })
const agent = parseActor('agent:claude-code')
const agent2 = parseActor('agent:gemini')

const MIN = 60 * 1000
const DAY = 24 * 60 * MIN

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

const paths = (list: { items: Array<{ path: string }> }) => list.items.map((i) => i.path)

describe('読んだ回数の記録', () => {
  it('fetch_node と Web で開いたときを読み手ごとに数え、30 分以内の読み直しは数えない', () => {
    const { core, clock } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'x', status: 'active' })
    core.fetchNode(agent, { ref: a.node.id })
    core.fetchNode(agent, { ref: a.node.id, offset: 1 }) // 続きのページ
    clock.advance(USAGE_READ_GAP_MINUTES * MIN - 1)
    core.fetchNode(agent, { ref: '/notes/a' })
    clock.advance(1)
    core.fetchNode(agent, { ref: '/notes/a' })
    core.recordWebRead(owner, a.node.id)
    // 一覧や GET /api/nodes/:id は数えない
    core.getNode(owner, a.node.id)
    core.searchIndex(agent, { query: 'a' })

    const usage = core.nodeUsage(owner, a.node.id, {})
    expect(usage.actors.map((x) => [x.actor, x.reads, x.edits])).toEqual([
      ['human:alice', 1, 0],
      ['agent:claude-code', 2, 1],
    ])
    expect(usage.tracking_since).not.toBeNull()
    // 版も rev も動かない
    expect(core.fetchNode(agent, { ref: a.node.id }).node.rev).toBe(1)
  })

  it('ほかの人の読み方はまとめて返す', () => {
    const { core } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'x', status: 'active' })
    core.recordWebRead(bob, a.node.id)
    core.recordWebRead(owner, a.node.id)
    const usage = core.nodeUsage(owner, a.node.id, {})
    expect(usage.actors.map((x) => x.actor)).toEqual(['human:alice', 'agent:claude-code'])
    expect(usage.others).toMatchObject({ people: 1, reads: 1 })
  })

  it('エージェントは読まれ方を見られない', () => {
    const { core } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'x', status: 'active' })
    expect(catchError(() => core.usageReport(agent, {})).code).toBe('FORBIDDEN')
    expect(catchError(() => core.nodeUsage(agent, a.node.id, {})).code).toBe('FORBIDDEN')
  })

  it('完全に消すと読んだ記録も消える', () => {
    const { core, repos } = setup()
    const a = core.createNode(owner, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'x', status: 'active' })
    core.fetchNode(agent, { ref: a.node.id })
    const archived = core.archiveNode(owner, { ref: a.node.id, base_rev: a.node.rev, reason: '不要' })
    core.purgeNode(owner, a.node.id, { confirm_path: '/notes/a', reason: '残す理由が無い', base_rev: archived.node.rev })
    expect(repos.usage.readCounts('2000-01-01')).toEqual([])
  })
})

describe('読まれ方の一覧', () => {
  it('確認待ち: エージェントが最後に変え、あなたがその後に読んでいないもの。エージェントがよく読む順', () => {
    const { core, clock } = setup()
    const seen = core.createNode(agent, { path: '/notes/seen', kind: 'memory', tldr: 's', body: 'x', status: 'active' })
    const busy = core.createNode(agent, { path: '/notes/busy', kind: 'memory', tldr: 'b', body: 'x', status: 'active' })
    core.createNode(agent, { path: '/notes/quiet', kind: 'memory', tldr: 'q', body: 'x', status: 'active' })
    core.createNode(owner, { path: '/notes/mine', kind: 'memory', tldr: 'm', body: 'x', status: 'active' })
    clock.advance(MIN)
    core.recordWebRead(owner, seen.node.id)
    core.fetchNode(agent, { ref: busy.node.id })
    core.fetchNode(agent2, { ref: busy.node.id })
    const report = core.usageReport(owner, {})
    expect(paths(report.lists.unconfirmed)).toEqual(['/notes/busy', '/notes/quiet'])
    expect(report.lists.unconfirmed.items[0]?.agent_reads_recent).toBe(2)

    // 読んだ後にエージェントが変えたら、また確認待ちになる
    clock.advance(MIN)
    core.proposeMutation(agent, { ref: seen.node.id, base_rev: 1, reason: '更新', ops: [{ op: 'replace_body', text: 'y' }], tldr_unchanged_ack: true })
    expect(paths(core.usageReport(owner, {}).lists.unconfirmed)).toContain('/notes/seen')
  })

  it('判断待ち: assignee:human の未完了 task が 7 日以上動いていない', () => {
    const { core, clock } = setup()
    core.createNode(agent, { path: '/tasks/old', kind: 'task', tldr: 'o', body: 'x', status: 'active', tags: ['assignee:human', 'state:blocked'] })
    core.createNode(agent, { path: '/tasks/mine', kind: 'task', tldr: 'm', body: 'x', status: 'active', tags: ['assignee:human:alice'] })
    core.createNode(agent, { path: '/tasks/done', kind: 'task', tldr: 'd', body: 'x', status: 'active', tags: ['assignee:human', 'state:done'] })
    core.createNode(agent, { path: '/tasks/agent', kind: 'task', tldr: 'a', body: 'x', status: 'active', tags: ['state:todo'] })
    clock.advance(8 * DAY)
    core.createNode(agent, { path: '/tasks/new', kind: 'task', tldr: 'n', body: 'x', status: 'active', tags: ['assignee:human'] })
    expect(paths(core.usageReport(owner, {}).lists.waiting).sort()).toEqual(['/tasks/mine', '/tasks/old'])
  })

  it('忘れられた: stale_days のあいだ誰も読まず誰も変えていない', () => {
    const { core, clock } = setup()
    core.createNode(owner, { path: '/notes/never', kind: 'memory', tldr: 'n', body: 'x', status: 'active' })
    const read = core.createNode(owner, { path: '/notes/read', kind: 'memory', tldr: 'r', body: 'x', status: 'active' })
    const old = core.createNode(owner, { path: '/notes/old-read', kind: 'memory', tldr: 'o', body: 'x', status: 'active' })
    core.fetchNode(agent, { ref: old.node.id })
    clock.advance(40 * DAY)
    core.fetchNode(agent, { ref: read.node.id })
    core.createNode(owner, { path: '/notes/young', kind: 'memory', tldr: 'y', body: 'x', status: 'active' })
    const report = core.usageReport(owner, { stale_days: 30 })
    // 読まれた記録の無いもの → 古く読まれたものの順
    expect(paths(report.lists.forgotten)).toEqual(['/notes/never', '/notes/old-read'])
  })

  it('書かれるだけ: 最近 2 回以上変えられたのに、書いた人以外が読んでいない', () => {
    const { core } = setup()
    const a = core.createNode(agent, { path: '/notes/log', kind: 'memory', tldr: 'l', body: 'x', status: 'active' })
    core.fetchNode(agent, { ref: a.node.id })
    core.proposeMutation(agent, { ref: a.node.id, base_rev: 1, reason: '追記', ops: [{ op: 'append', text: 'y' }], tldr_unchanged_ack: true })
    const b = core.createNode(agent, { path: '/notes/used', kind: 'memory', tldr: 'u', body: 'x', status: 'active' })
    core.proposeMutation(agent, { ref: b.node.id, base_rev: 1, reason: '追記', ops: [{ op: 'append', text: 'y' }], tldr_unchanged_ack: true })
    core.fetchNode(agent2, { ref: b.node.id })
    expect(paths(core.usageReport(owner, {}).lists.write_only)).toEqual(['/notes/log'])
  })

  it('引退後も読まれる: 引退・保管のあとに読まれたもの', () => {
    const { core, clock } = setup()
    const a = core.createNode(owner, { path: '/notes/retired', kind: 'memory', tldr: 'r', body: 'x', status: 'active' })
    core.fetchNode(agent, { ref: a.node.id })
    clock.advance(MIN)
    core.proposeMutation(owner, { ref: a.node.id, base_rev: 1, reason: '廃止', status: 'deprecated', tags: ['lifecycle:obsolete'] })
    expect(paths(core.usageReport(owner, {}).lists.retired_read)).toEqual([])
    clock.advance(USAGE_READ_GAP_MINUTES * MIN)
    core.fetchNode(agent, { ref: a.node.id })
    const report = core.usageReport(owner, {})
    expect(paths(report.lists.retired_read)).toEqual(['/notes/retired'])
    expect(report.lists.retired_read.items[0]?.lifecycle).toBe('obsolete')
    expect(paths(report.lists.top)).toEqual([])
    expect(report.actors.find((x) => x.actor === 'agent:claude-code')?.reads_recent).toBe(2)
  })
})
