import { isSynapstorError, parseActor, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * 引退（status deprecated + lifecycle:* タグ、decisions §28）の契約。
 * - 引退の記録（誰が・いつ・なぜ・後継）は引退した版から読み、あとの編集でぶれない
 * - 既定の検索から外し、外した件数を返す。含めたときは現役 → 完了した task → 引退の順
 * - 理由タグの誤りは拒否せず warning
 * - 人が引退にしたものをエージェントが戻すのは提案。引退した task は claim できない
 * - 状況画面の一覧から外し、retired に分ける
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

describe('引退の記録', () => {
  it('引退した版の作者・日時・理由と後継を返し、そのあと本文を直しても変わらない', () => {
    const { core, clock } = setup()
    const old = core.createNode(agent, { path: '/rules/old-limit', kind: 'memory', status: 'active', tldr: '上限は 100 件', body: '# 上限\n\n100 件まで。\n' })
    clock.advance(60_000)
    const retired = core.proposeMutation(human, {
      ref: old.node.id,
      base_rev: old.node.rev,
      reason: '集計で数えるように直した',
      status: 'deprecated',
      tags: ['lifecycle:superseded'],
    })
    expect(retired.outcome).toBe('applied')
    const successor = core.createNode(agent, {
      path: '/rules/new-limit',
      kind: 'memory',
      status: 'active',
      tldr: '上限は集計で数える',
      body: '# 上限\n\n集計で数える。\n',
      supersedes: [old.node.id],
    })
    clock.advance(60_000)
    core.proposeMutation(human, {
      ref: old.node.id,
      base_rev: retired.node.rev,
      reason: '注記',
      ops: [{ op: 'append', text: '\n（旧）\n' }],
      tldr_unchanged_ack: true,
    })

    const fetched = core.fetchNode(agent, { ref: '/rules/old-limit' })
    expect(fetched.deprecated).toMatchObject({
      rev: retired.node.rev,
      by: 'human:synaps',
      reason: '集計で数えるように直した',
      lifecycle: 'superseded',
      successors: [{ node_id: successor.node.id, path: '/rules/new-limit' }],
    })
    expect(core.getNode(human, old.node.id).deprecated?.rev).toBe(retired.node.rev)
    // 現役のノードには付かない
    expect(core.fetchNode(agent, { ref: '/rules/new-limit' }).deprecated).toBeUndefined()
  })

  it('理由タグの誤りは warning で知らせ、書き込みは通す', () => {
    const { core } = setup()
    const node = core.createNode(agent, { path: '/m/a', kind: 'memory', tldr: 'a', body: 'a\n', tags: ['lifecycle:done'] })
    expect(node.warnings.some((w) => w.message.includes('lifecycle tag on a draft node'))).toBe(true)
    const noReason = core.proposeMutation(agent, { ref: node.node.id, base_rev: node.node.rev, reason: 'x', status: 'deprecated', tags: [] })
    expect(noReason.outcome).toBe('applied')
    expect(noReason.warnings.some((w) => w.message.includes('without a reason tag'))).toBe(true)
    const unknown = core.proposeMutation(agent, { ref: node.node.id, base_rev: noReason.node.rev, reason: 'x', tags: ['lifecycle:finished'] })
    expect(unknown.warnings.some((w) => w.message.includes('unknown lifecycle tag'))).toBe(true)
    const superseded = core.proposeMutation(agent, { ref: node.node.id, base_rev: unknown.node.rev, reason: 'x', tags: ['lifecycle:superseded'] })
    expect(superseded.warnings.some((w) => w.message.includes('no node supersedes this one'))).toBe(true)
  })
})

describe('検索での扱い', () => {
  function seed() {
    const ctx = setup()
    const { core } = ctx
    const active = core.createNode(agent, { path: '/w/active', kind: 'memory', status: 'active', tldr: 'ワイヤーフレームの書き方', body: 'x\n' })
    const done = core.createNode(agent, { path: '/w/done', kind: 'task', status: 'active', tldr: 'ワイヤーフレームを作る', body: 'x\n', tags: ['state:done'] })
    const retired = core.createNode(agent, { path: '/w/retired', kind: 'memory', status: 'active', tldr: 'ワイヤーフレームの古い書き方', body: 'x\n' })
    core.proposeMutation(agent, { ref: retired.node.id, base_rev: retired.node.rev, reason: '廃止', status: 'deprecated', tags: ['lifecycle:obsolete'] })
    return { ...ctx, ids: { active: active.node.id, done: done.node.id, retired: retired.node.id } }
  }

  it('既定では引退を外し、外した件数を返す', () => {
    const { core, ids } = seed()
    const result = core.searchIndex(agent, { query: 'ワイヤーフレーム' })
    expect(result.items.map((item) => item.id)).not.toContain(ids.retired)
    expect(result.retired_hidden).toBe(1)
    expect(core.searchIndex(agent, { query: '関係のない語句' }).retired_hidden).toBeUndefined()
  })

  it('含めたときは現役 → 完了した task → 引退の順に並ぶ（語の一致の強さより段が先）', () => {
    const { core, ids } = seed()
    const result = core.searchIndex(agent, { query: 'ワイヤーフレーム', status: ['draft', 'active', 'deprecated'] })
    expect(result.items.map((item) => item.id)).toEqual([ids.active, ids.done, ids.retired])
    expect(result.retired_hidden).toBeUndefined()
    // 語の無い一覧でも同じ
    const listed = core.searchIndex(agent, { path_prefix: '/w', status: ['active', 'deprecated'] })
    expect(listed.items.map((item) => item.id)).toEqual([ids.active, ids.done, ids.retired])
  })

  it('vector でも段で分け、外した引退を数える', async () => {
    const { core, ids } = seed()
    const result = await core.searchByContent(agent, { mode: 'vector', query: 'ワイヤーフレームの書き方', status: ['active', 'deprecated'] })
    const order = result.items.map((item) => item.id)
    expect(order.indexOf(ids.done)).toBeGreaterThan(order.indexOf(ids.active))
    expect(order.indexOf(ids.retired)).toBeGreaterThan(order.indexOf(ids.done))
    const hidden = await core.searchByContent(agent, { mode: 'vector', query: 'ワイヤーフレームの書き方' })
    expect(hidden.items.map((item) => item.id)).not.toContain(ids.retired)
    expect(hidden.retired_hidden).toBe(1)
  })
})

describe('戻す・取る・状況画面', () => {
  it('人が引退にした task をエージェントが戻すのは提案になる', () => {
    const { core } = setup()
    const task = core.createNode(agent, { path: '/projects/x/tasks/t', kind: 'task', status: 'active', tldr: 't', body: 't\n' })
    const retired = core.proposeMutation(human, { ref: task.node.id, base_rev: task.node.rev, reason: '取り下げ', status: 'deprecated', tags: ['lifecycle:withdrawn'] })
    const revive = core.proposeMutation(agent, { ref: task.node.id, base_rev: retired.node.rev, reason: 'まだ要る', status: 'active', tags: [] })
    expect(revive.outcome).toBe('proposed')
    expect(revive.governance.reason).toContain('a human retired')
    // 引退したままの本文の直しは、今まで通り直接
    const edit = core.proposeMutation(agent, { ref: task.node.id, base_rev: retired.node.rev, reason: 'メモ', ops: [{ op: 'append', text: 'メモ\n' }], tldr_unchanged_ack: true })
    expect(edit.outcome).toBe('applied')
    // 直して head の作者が自分になっても、戻すのは提案のまま（引退にしたのは人）
    const after = core.proposeMutation(agent, { ref: task.node.id, base_rev: edit.node.rev, reason: 'まだ要る', status: 'active', tags: [] })
    expect(after.outcome).toBe('proposed')
  })

  it('エージェントの引退の提案を人が承認したものも、戻すのは提案になる', () => {
    const { core } = setup()
    const other = parseActor('agent:gemini-cli')
    const task = core.createNode(agent, { path: '/projects/x/tasks/v', kind: 'task', status: 'active', tldr: 'v', body: 'v\n' })
    // 別のエージェントの task への変更は提案になる
    const proposal = core.proposeMutation(other, { ref: task.node.id, base_rev: task.node.rev, reason: '取り下げ', status: 'deprecated', tags: ['lifecycle:withdrawn'] })
    expect(proposal.outcome).toBe('proposed')
    core.reviewProposal(human, proposal.revision.id, 'approve')
    const head = core.fetchNode(agent, { ref: task.node.id, outline_only: true }).node
    expect(head.status).toBe('deprecated')
    expect(core.proposeMutation(agent, { ref: task.node.id, base_rev: head.rev, reason: '再開', status: 'active', tags: [] }).outcome).toBe('proposed')
  })

  it('エージェント自身が引退にしたものは、自分で直接戻せる', () => {
    const { core } = setup()
    const task = core.createNode(agent, { path: '/projects/x/tasks/u', kind: 'task', status: 'active', tldr: 'u', body: 'u\n' })
    const retired = core.proposeMutation(agent, { ref: task.node.id, base_rev: task.node.rev, reason: '取り下げ', status: 'deprecated', tags: ['lifecycle:withdrawn'] })
    expect(core.proposeMutation(agent, { ref: task.node.id, base_rev: retired.node.rev, reason: '再開', status: 'active', tags: [] }).outcome).toBe('applied')
  })

  it('引退した task は claim_task できない', () => {
    const { core } = setup()
    const session = core.reportStatus(agent, { target: 'session', action: 'start', title: 'w' }).session.id
    const task = core.createNode(agent, { path: '/projects/x/tasks/t', kind: 'task', status: 'active', tldr: 't', body: 't\n' })
    core.proposeMutation(agent, { ref: task.node.id, base_rev: task.node.rev, reason: '廃止', status: 'deprecated', tags: ['lifecycle:obsolete'] })
    const error = catchError(() => core.claimTask(agent, { ref: task.node.id, session_id: session }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.hint).toContain('retired')
  })

  it('状況画面は引退した project を一覧から外し、retired に理由つきで分ける', () => {
    const { core } = setup()
    core.createNode(human, { path: '/projects/live', kind: 'project', status: 'active', tldr: 'live', body: 'x\n' })
    const old = core.createNode(human, { path: '/projects/old', kind: 'project', status: 'active', tldr: 'old', body: 'x\n' })
    core.proposeMutation(human, { ref: old.node.id, base_rev: old.node.rev, reason: '統合', status: 'deprecated', tags: ['lifecycle:superseded'] })
    const summary = core.dashboardSummary(human)
    expect(summary.projects.map((p) => p.path)).toEqual(['/projects/live'])
    expect(summary.retired).toEqual([expect.objectContaining({ path: '/projects/old', lifecycle: 'superseded' })])
  })
})
