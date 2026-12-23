import { parseActor } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * 人での絞り込み（decisions §61）の契約。
 * 最近の更新は操作した人、つながりは作った人で絞り、エージェントは持ち主（sponsor）に含める。
 * 持ち主の記録が無い古い行だけ、今の接続の持ち主で補う。
 */

const alice = parseActor('human:alice')
const bob = parseActor('human:bob')
const aliceAgent = parseActor('agent:alice-code', { sponsor: 'human:alice' })
const bobAgent = parseActor('agent:bob-code', { sponsor: 'human:bob' })
/** 0017 より前の書き込みと同じく、版にもノードにも持ち主が残らない。 */
const oldAgent = parseActor('agent:old')

function setup() {
  const clock = new ManualClock()
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: false })
  const make = (who: typeof alice, path: string, body = 'x') => {
    clock.advance(1000)
    return core.createNode(who, { path, kind: 'memory', tldr: path, body }).node
  }
  /** token の actor と持ち主だけを登録する（中身の照合はここでは見ない）。 */
  const issue = (actor: string, owner: string) =>
    repos.tokens.insert({
      id: '01JBQ7Z8Y6X5W4V3T2S1R0QPK1',
      label: 'old',
      host: null,
      actor: actor as 'agent:old',
      role: 'agent',
      token_sha256: 'a'.repeat(64),
      created_at: clock.now().toISOString(),
      last_used_at: null,
      revoked_at: null,
      issued_by: owner as 'human:alice',
    })
  return { core, clock, make, issue }
}

describe('人での絞り込み', () => {
  it('最近の更新は、その人とその人のエージェントの操作だけにする', () => {
    const { core, make } = setup()
    make(alice, '/notes/a')
    make(aliceAgent, '/notes/aa')
    make(bob, '/notes/b')
    make(bobAgent, '/notes/bb')
    const paths = (member?: string) => core.listActivity(alice, { view: 'all', ...(member ? { member } : {}) }).items.map((item) => item.path)
    expect(paths()).toHaveLength(4)
    expect(paths('human:alice')).toEqual(['/notes/aa', '/notes/a'])
    expect(paths('human:bob')).toEqual(['/notes/bb', '/notes/b'])
    expect(paths('human:nobody')).toEqual([])
    expect(() => core.listActivity(alice, { member: 'agent:alice-code' })).toThrow()
  })

  it('ナレッジごとでは、あとで別の人が直していても、その人の最新の 1 件が出る', () => {
    const { core, clock, make } = setup()
    const node = make(aliceAgent, '/notes/a')
    clock.advance(1000)
    core.proposeMutation(bob, { ref: node.id, base_rev: 1, reason: '追記', ops: [{ op: 'append', text: 'y' }], tldr_unchanged_ack: true })
    expect(core.listActivity(alice).items.map((item) => item.action)).toEqual(['updated'])
    expect(core.listActivity(alice, { member: 'human:alice' }).items.map((item) => item.action)).toEqual(['created'])
  })

  it('承認は判断した人の操作で、提案者の持ち主の操作には数えない', () => {
    const { core } = setup()
    const spec = core.createNode(bob, { path: '/spec/a', kind: 'spec', tldr: 'A', body: '# A\n', status: 'active' })
    const proposal = core.proposeMutation(aliceAgent, { ref: spec.node.id, base_rev: 1, reason: 'タグ', tags: ['domain:a'] })
    core.reviewProposal(bob, proposal.revision.id, 'approve')
    const actions = (member: string) => core.listActivity(bob, { view: 'all', groups: 'review', member }).items.map((item) => item.action)
    expect(actions('human:alice')).toEqual(['proposed'])
    expect(actions('human:bob')).toEqual(['approved'])
  })

  it('続きは絞り込んだまま読め、別の人のカーソルは断る', () => {
    const { core, make } = setup()
    for (let i = 0; i < 3; i += 1) {
      make(aliceAgent, `/notes/a${i}`)
      make(bobAgent, `/notes/b${i}`)
    }
    const first = core.listActivity(alice, { view: 'all', member: 'human:alice', limit: 2 })
    expect(first.items.map((item) => item.path)).toEqual(['/notes/a2', '/notes/a1'])
    const second = core.listActivity(alice, { view: 'all', member: 'human:alice', limit: 2, cursor: first.next_cursor! })
    expect(second.items.map((item) => item.path)).toEqual(['/notes/a0'])
    expect(second.next_cursor).toBeNull()
    expect(() => core.listActivity(alice, { view: 'all', member: 'human:bob', cursor: first.next_cursor! })).toThrow()
  })

  it('つながりと内容の近さは、作った人で絞る。起点は残し、直しただけの人には出さない', () => {
    const { core, make } = setup()
    const root = make(bob, '/notes/root')
    make(aliceAgent, '/notes/a', '[r](/notes/root)')
    make(bobAgent, '/notes/b', '[r](/notes/root)')
    core.proposeMutation(alice, { ref: root.id, base_rev: 1, reason: '追記', ops: [{ op: 'append', text: 'y' }], tldr_unchanged_ack: true })

    const graph = (query: Parameters<typeof core.graphForWeb>[1]) => core.graphForWeb(alice, query).nodes.map((node) => node.path).sort()
    expect(graph({})).toEqual(['/notes/a', '/notes/b', '/notes/root'])
    expect(graph({ member: 'human:alice' })).toEqual(['/notes/a'])
    expect(graph({ member: 'human:bob' })).toEqual(['/notes/b', '/notes/root'])
    expect(graph({ ref: root.id, member: 'human:alice' })).toEqual(['/notes/a', '/notes/root'])

    const map = core.similarMap(alice, { member: 'human:bob' })
    expect(map.points.map((point) => point.node.path).sort()).toEqual(['/notes/b', '/notes/root'])
    for (const group of map.clusters) expect(group.size).toBe(map.points.filter((point) => point.cluster === group.id).length)
  })

  it('持ち主の記録が無い古い書き込みは、今の接続の持ち主で補う。記録のあるものは変えない', () => {
    const { core, make, issue } = setup()
    make(oldAgent, '/notes/old')
    const seen = (member: string) => [
      core.listActivity(alice, { member }).items.map((item) => item.path),
      core.graphForWeb(alice, { member }).nodes.map((node) => node.path),
    ]
    expect(seen('human:alice')).toEqual([[], []])
    issue('agent:old', 'human:alice')
    expect(seen('human:alice')).toEqual([['/notes/old'], ['/notes/old']])
    make(parseActor('agent:old', { sponsor: 'human:bob' }), '/notes/recorded')
    expect(seen('human:alice')).toEqual([['/notes/old'], ['/notes/old']])
    expect(seen('human:bob')).toEqual([['/notes/recorded'], ['/notes/recorded']])
  })
})
