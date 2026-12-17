// ピン（decisions §45、0023_node_pins）の契約: 人だけが置き外しでき、版を作らず、上限で止まり、完全に消すと一緒に消える。
import { isSynapstorError, parseActor, PIN_LIMIT, type Principal, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

const owner: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
const bob: Principal = parseActor('human:bob', { sponsor: 'human:bob', isOwner: false })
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

describe('ピン', () => {
  it('置いても版は増えず、人ごとに分かれ、状況画面に新しい順で出る', () => {
    const { core, clock } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'x', status: 'active' })
    core.createNode(agent, { path: '/tasks/t', kind: 'task', tldr: 't', body: 'x', status: 'active', tags: ['state:blocked'] })
    core.pinNode(owner, a.node.id)
    clock.advance(1000)
    const res = core.pinNode(owner, '/tasks/t')
    expect(res.items.map((p) => [p.path, p.state])).toEqual([
      ['/tasks/t', 'blocked'],
      ['/notes/a', null],
    ])
    expect(res.limit).toBe(PIN_LIMIT)
    // 二度押しは何もしない
    expect(core.pinNode(owner, a.node.id).items).toHaveLength(2)
    // 版も rev も動かない（作業中のエージェントの base_rev を古くしない）
    expect(core.fetchNode(agent, { ref: a.node.id }).node.rev).toBe(a.node.rev)
    expect(core.listRevisions(owner, { ref: a.node.id }).items).toHaveLength(1)

    expect(core.dashboardSummary(owner).pins?.map((p) => p.path)).toEqual(['/tasks/t', '/notes/a'])
    expect(core.dashboardSummary(bob).pins).toEqual([])
    expect(core.dashboardSummary(agent).pins).toEqual([])

    expect(core.unpinNode(owner, '/notes/a').items.map((p) => p.path)).toEqual(['/tasks/t'])
    // 置いていないものを外しても何もしない
    expect(core.unpinNode(owner, '/notes/a').items).toHaveLength(1)
  })

  it('エージェントは置けない', () => {
    const { core } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'x', status: 'active' })
    expect(catchError(() => core.pinNode(agent, a.node.id)).code).toBe('FORBIDDEN')
    expect(catchError(() => core.unpinNode(agent, a.node.id)).code).toBe('FORBIDDEN')
  })

  it(`上限 ${PIN_LIMIT} 件で止まる`, () => {
    const { core } = setup()
    for (let i = 0; i < PIN_LIMIT; i += 1) {
      const n = core.createNode(agent, { path: `/notes/n${i}`, kind: 'memory', tldr: `n${i}`, body: 'x', status: 'active' })
      core.pinNode(owner, n.node.id)
    }
    const extra = core.createNode(agent, { path: '/notes/extra', kind: 'memory', tldr: 'e', body: 'x', status: 'active' })
    expect(catchError(() => core.pinNode(owner, extra.node.id)).code).toBe('VALIDATION_FAILED')
    // 別の人の棚は別に数える
    expect(core.pinNode(bob, extra.node.id).items).toHaveLength(1)
  })

  it('引退したノードは理由付きで残り、保管したら棚から消え、完全に消すと行も消える', () => {
    const { core, repos } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'x', status: 'active' })
    core.pinNode(owner, a.node.id)
    const retired = core.proposeMutation(owner, { ref: a.node.id, base_rev: a.node.rev, reason: '廃止', status: 'deprecated', tags: ['lifecycle:obsolete'] })
    expect(core.listPins(owner).items[0]).toMatchObject({ status: 'deprecated', lifecycle: 'obsolete' })

    const archived = core.archiveNode(owner, { ref: a.node.id, base_rev: retired.node.rev, reason: '不要' })
    expect(core.listPins(owner).items).toEqual([])
    expect(catchError(() => core.pinNode(owner, a.node.id)).code).toBe('VALIDATION_FAILED')

    core.purgeNode(owner, a.node.id, { confirm_path: '/notes/a', reason: '残す理由が無い', base_rev: archived.node.rev })
    expect(repos.pins.count('human:alice')).toBe(0)
  })
})
