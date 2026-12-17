import { isSynapstorError, parseActor, type Principal, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * 完全に消す（decisions §35、0020_purge.sql）の契約。
 * オーナーの人だけが、引退・保管済みのノードだけを、生きたノードから指されていないときだけ消せること。
 * 消したことは墓標に残り、そのパスを引くと誰が・いつ・なぜ消したかが分かること。
 * DB のトリガは、墓標と対の許可が無い DELETE を今までどおり止めること。
 */

const owner: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
const member: Principal = parseActor('human:bob', { sponsor: 'human:bob', isOwner: false })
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

function retired(core: SynapstorCore, path: string) {
  const created = core.createNode(agent, { path, kind: 'memory', status: 'active', tldr: '古い決まり', body: '# 古い\n\n本文\n' })
  return core.proposeMutation(owner, { ref: created.node.id, base_rev: created.node.rev, reason: '廃止', status: 'deprecated', tags: ['lifecycle:obsolete'] })
}

describe('完全に消す', () => {
  it('dry_run は影響を返すだけで消さず、本番は版・索引ごと消して墓標を残す', () => {
    const { core, repos } = setup()
    const node = retired(core, '/rules/old')
    const request = { confirm_path: '/rules/old', reason: '誤った内容で混乱を招く', base_rev: node.node.rev }

    const plan = core.purgeNode(owner, node.node.id, { ...request, dry_run: true })
    expect(plan.dry_run).toBe(true)
    expect(plan.plan).toMatchObject({ revisions: 2, proposals: 0, blockers: [] })
    expect(repos.nodes.findById(node.node.id)).not.toBeNull()

    const done = core.purgeNode(owner, node.node.id, request)
    expect(done.record).toMatchObject({ node_id: node.node.id, path: '/rules/old', status_before: 'deprecated', revisions: 2, purged_by: 'human:alice' })
    expect(repos.nodes.findById(node.node.id)).toBeNull()
    expect(repos.revisions.list(node.node.id, { limit: 10 }).items).toHaveLength(0)
    expect(core.searchIndex(agent, { query: '古い決まり', status: ['draft', 'active', 'deprecated', 'archived'] }).items).toHaveLength(0)

    const error = catchError(() => core.fetchNode(agent, { ref: '/rules/old' }))
    expect(error.code).toBe('NOT_FOUND')
    expect(error.message).toContain('完全に消しました')
    expect(error.extra.purged).toMatchObject({ by: 'human:alice', reason: '誤った内容で混乱を招く' })
    expect(core.listPurgeLog(owner).items[0]).toMatchObject({ path: '/rules/old' })
  })

  it('保管済み（削除）のノードも消せる。現役・下書きは断る', () => {
    const { core } = setup()
    const live = core.createNode(agent, { path: '/notes/live', kind: 'memory', status: 'active', tldr: 'x', body: 'x' })
    const error = catchError(() => core.purgeNode(owner, live.node.id, { confirm_path: '/notes/live', reason: 'r', base_rev: 1 }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(core.purgeNode(owner, live.node.id, { confirm_path: '/notes/live', reason: 'r', base_rev: 1, dry_run: true }).plan.blockers[0]?.kind).toBe('status')

    core.archiveNode(agent, { ref: live.node.id, base_rev: 1, reason: '不要' })
    const done = core.purgeNode(owner, live.node.id, { confirm_path: '/notes/live', reason: '残す理由が無い', base_rev: 2 })
    expect(done.record?.status_before).toBe('archived')
  })

  it('オーナーでない人・エージェントは消せない', () => {
    const { core } = setup()
    const node = retired(core, '/rules/x')
    const request = { confirm_path: '/rules/x', reason: 'r', base_rev: node.node.rev }
    expect(catchError(() => core.purgeNode(member, node.node.id, request)).code).toBe('FORBIDDEN')
    expect(catchError(() => core.purgeNode(agent, node.node.id, request)).code).toBe('FORBIDDEN')
  })

  it('確認のパスが違う・見た版が古いときは断る', () => {
    const { core } = setup()
    const node = retired(core, '/rules/y')
    expect(catchError(() => core.purgeNode(owner, node.node.id, { confirm_path: '/rules/z', reason: 'r', base_rev: node.node.rev })).code).toBe('VALIDATION_FAILED')
    expect(catchError(() => core.purgeNode(owner, node.node.id, { confirm_path: '/rules/y', reason: 'r', base_rev: 1 })).code).toBe('REVISION_CONFLICT')
  })

  it('生きたノードが本文のリンク・関係で指していれば断り、相手を挙げる', () => {
    const { core } = setup()
    const node = retired(core, '/rules/linked')
    core.createNode(agent, { path: '/notes/uses', kind: 'memory', status: 'active', tldr: 'x', body: '[古い](/rules/linked)' })
    core.createNode(agent, { path: '/notes/refs', kind: 'memory', status: 'active', tldr: 'y', body: 'y', refs: [node.node.id] })
    const plan = core.purgeNode(owner, node.node.id, { confirm_path: '/rules/linked', reason: 'r', base_rev: node.node.rev, dry_run: true }).plan
    expect(plan.blockers.map((b) => b.path).sort()).toEqual(['/notes/refs', '/notes/uses'])
    expect(catchError(() => core.purgeNode(owner, node.node.id, { confirm_path: '/rules/linked', reason: 'r', base_rev: node.node.rev })).code).toBe('VALIDATION_FAILED')
  })

  it('提案・承認の記録ごと消える（reviews を先に消す順番が FK に合っている）', () => {
    const { core, repos } = setup()
    const created = core.createNode(owner, { path: '/specs/a', kind: 'spec', status: 'active', tldr: '仕様', body: '# 仕様\n' })
    const proposal = core.proposeMutation(agent, { ref: created.node.id, base_rev: 1, reason: '直す', ops: [{ op: 'append', text: '追記\n' }], tldr_unchanged_ack: true })
    expect(proposal.outcome).toBe('proposed')
    core.reviewProposal(owner, proposal.revision.id, 'reject', { comment: '不要' })
    const head = repos.nodes.findById(created.node.id)!
    const retiredNode = core.proposeMutation(owner, { ref: created.node.id, base_rev: head.rev, reason: '廃止', status: 'deprecated', tags: ['lifecycle:obsolete'] })
    const done = core.purgeNode(owner, created.node.id, { confirm_path: '/specs/a', reason: '要らない', base_rev: retiredNode.node.rev })
    expect(done.record?.revisions).toBe(3)
    expect(repos.nodes.findById(created.node.id)).toBeNull()
  })

  it('DB は墓標と対の許可が無い DELETE を止める', () => {
    const { core, repos } = setup()
    const node = retired(core, '/rules/guard')
    const db = (repos as unknown as { db: { exec(sql: string): void } }).db
    expect(() => db.exec(`DELETE FROM nodes WHERE id = '${node.node.id}'`)).toThrow(/物理削除できません/)
    expect(() => db.exec(`DELETE FROM revisions WHERE node_id = '${node.node.id}'`)).toThrow(/削除できません/)
    expect(() => db.exec(`INSERT INTO purge_permits (node_id, log_seq) VALUES ('${node.node.id}', 999)`)).toThrow()
  })

  it('パスで開くリンクの解決: 生きたもの・保管済み・移動の行き先・完全に消したもの（decisions §35）', () => {
    const { core } = setup()
    const live = core.createNode(agent, { path: '/a/live', kind: 'memory', status: 'active', tldr: 'x', body: 'x' })
    expect(core.resolveNodePath(owner, { path: '/a/live' })).toEqual({ node: expect.objectContaining({ id: live.node.id }) })

    core.moveNode(owner, live.node.id, { base_rev: live.node.rev, new_path: '/b/live', confirm: true })
    const moved = core.resolveNodePath(owner, { path: '/a/live' })
    expect(moved.node.path).toBe('/b/live')
    expect(moved.moved).toMatchObject({ from: '/a/live', by: 'human:alice' })

    const gone = core.createNode(agent, { path: '/a/gone', kind: 'memory', status: 'active', tldr: 'y', body: 'y' })
    core.archiveNode(agent, { ref: gone.node.id, base_rev: 1, reason: '不要' })
    expect(core.resolveNodePath(owner, { path: '/a/gone' }).node).toMatchObject({ id: gone.node.id, status: 'archived' })

    core.purgeNode(owner, gone.node.id, { confirm_path: '/a/gone', reason: '完全に不要', base_rev: 2 })
    const error = catchError(() => core.resolveNodePath(owner, { path: '/a/gone' }))
    expect(error.code).toBe('NOT_FOUND')
    expect(error.message).toContain('完全に不要')
    expect(catchError(() => core.resolveNodePath(owner, { path: '/a/never' })).code).toBe('NOT_FOUND')
  })
})
