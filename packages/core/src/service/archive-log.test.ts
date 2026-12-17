import { isSynapstorError, parseActor, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * 保管（削除）の記録の契約。消したことが、後から来たエージェントにも人にも
 * 「誰が・いつ・なぜ」で分かること、人だけが戻せて、戻したことも記録に残ること。
 */

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')
const otherAgent = parseActor('agent:gemini-cli')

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

describe('保管（削除）の記録', () => {
  it('パスで引くと、消した人・日時・理由つきの NOT_FOUND になる（ほかのエージェントにも分かる）', () => {
    const { core } = setup()
    const created = core.createNode(agent, { path: '/notes/old', kind: 'memory', tldr: '古いメモ', body: 'x' })
    const archived = core.archiveNode(agent, { ref: '/notes/old', base_rev: 1, reason: '内容が古く誤解を招く' })
    expect(archived.outcome).toBe('applied')

    const error = catchError(() => core.fetchNode(otherAgent, { ref: '/notes/old' }))
    expect(error.code).toBe('NOT_FOUND')
    expect(error.message).toContain('agent:claude-code')
    expect(error.message).toContain('内容が古く誤解を招く')
    expect(error.hint).toContain(created.node.id)
    expect(error.extra.did_you_mean?.[0]).toBe(created.node.id)
    expect(error.extra.archived).toMatchObject({ node_id: created.node.id, path: '/notes/old', rev: 2, by: 'agent:claude-code', reason: '内容が古く誤解を招く' })
  })

  it('初めから無いパスはふつうの NOT_FOUND のまま', () => {
    const { core } = setup()
    const error = catchError(() => core.fetchNode(agent, { ref: '/notes/none' }))
    expect(error.code).toBe('NOT_FOUND')
    expect(error.extra.archived).toBeUndefined()
  })

  it('同じパスで作り直して消すと、最後に消したほうを返す', () => {
    const { core, clock } = setup()
    core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: '1 つ目', body: 'x' })
    core.archiveNode(agent, { ref: '/notes/a', base_rev: 1, reason: '1 回目' })
    clock.advance(1000)
    const second = core.createNode(otherAgent, { path: '/notes/a', kind: 'memory', tldr: '2 つ目', body: 'y' })
    clock.advance(1000)
    core.archiveNode(otherAgent, { ref: '/notes/a', base_rev: 1, reason: '2 回目' })
    const error = catchError(() => core.fetchNode(agent, { ref: '/notes/a' }))
    expect(error.extra.archived).toMatchObject({ node_id: second.node.id, by: 'agent:gemini-cli', reason: '2 回目' })
  })

  it('id で読むと archived（誰が・いつ・なぜ）が付く。Web の getNode も同じ', () => {
    const { core, clock } = setup()
    const created = core.createNode(agent, { path: '/notes/b', kind: 'memory', tldr: 'b', body: 'x' })
    clock.advance(5000)
    const archived = core.archiveNode(human, { ref: created.node.id, base_rev: 1, reason: '重複' })
    const fetched = core.fetchNode(agent, { ref: created.node.id })
    expect(fetched.archived).toEqual({ rev: 2, revision_id: archived.revision.id, at: archived.revision.created_at, by: 'human:synaps', reason: '重複' })
    expect(core.getNode(human, created.node.id).archived?.by).toBe('human:synaps')
    // 生きたノードには付かない
    const live = core.createNode(agent, { path: '/notes/c', kind: 'memory', tldr: 'c', body: 'x' })
    expect(core.fetchNode(agent, { ref: live.node.id }).archived).toBeUndefined()
    expect(core.getNode(human, live.node.id).archived).toBeUndefined()
  })

  it('記録の一覧は保管と復元を新しい順に並べる（提案のままの保管は入れない）', () => {
    const { core, clock } = setup()
    const a = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'x' })
    const spec = core.createNode(human, { path: '/spec/x', kind: 'spec', tldr: 'x', body: 'x' })
    clock.advance(1000)
    core.archiveNode(agent, { ref: a.node.id, base_rev: 1, reason: '不要' })
    clock.advance(1000)
    // 人の spec をエージェントが消そうとすると提案になる。消えていないので記録には出さない
    expect(core.archiveNode(agent, { ref: spec.node.id, base_rev: 1, reason: '古い' }).outcome).toBe('proposed')
    clock.advance(1000)
    core.restoreNode(human, a.node.id, { base_rev: 2, reason: 'まだ使う' })

    const log = core.listArchiveLog(human)
    expect(log.items.map((item) => [item.action, item.revision.author, item.revision.message])).toEqual([
      ['restored', 'human:synaps', 'まだ使う'],
      ['archived', 'agent:claude-code', '不要'],
    ])
    expect(log.items[0]!.node).toMatchObject({ id: a.node.id, status: 'draft', rev: 3 })
    expect(log.next_cursor).toBeNull()
  })

  it('記録の一覧はカーソルで続きを読める', () => {
    const { core, clock } = setup()
    for (const name of ['a', 'b', 'c']) {
      core.createNode(agent, { path: `/notes/${name}`, kind: 'memory', tldr: name, body: 'x' })
      clock.advance(1000)
      core.archiveNode(agent, { ref: `/notes/${name}`, base_rev: 1, reason: name })
    }
    const first = core.listArchiveLog(human, { limit: 2 })
    expect(first.items.map((item) => item.revision.message)).toEqual(['c', 'b'])
    const second = core.listArchiveLog(human, { limit: 2, cursor: first.next_cursor! })
    expect(second.items.map((item) => item.revision.message)).toEqual(['a'])
    expect(second.next_cursor).toBeNull()
  })
})

describe('保管の取り消し（復元）', () => {
  it('人は保管の直前の status に戻せる。版と change_log に残る', () => {
    const { core, repos } = setup()
    const created = core.createNode(human, { path: '/notes/r', kind: 'memory', tldr: 'r', body: 'x', status: 'active' })
    core.archiveNode(human, { ref: created.node.id, base_rev: 1, reason: '誤って' })
    const restored = core.restoreNode(human, created.node.id, { base_rev: 2, reason: '誤操作の取り消し' })
    expect(restored.outcome).toBe('applied')
    expect(restored.node).toMatchObject({ status: 'active', rev: 3, path: '/notes/r' })
    expect(restored.revision).toMatchObject({ author: 'human:synaps', message: '誤操作の取り消し', state: 'applied' })
    // パスでまた引ける
    expect(core.fetchNode(human, { ref: '/notes/r' }).node.id).toBe(created.node.id)
    const last = repos.changeLog.listRecent(1)[0]!
    expect(last).toMatchObject({ kind: 'updated', node_id: created.node.id, actor: 'human:synaps' })
  })

  it('エージェントは戻せない', () => {
    const { core } = setup()
    const created = core.createNode(agent, { path: '/notes/r', kind: 'memory', tldr: 'r', body: 'x' })
    core.archiveNode(agent, { ref: created.node.id, base_rev: 1, reason: '不要' })
    expect(catchError(() => core.restoreNode(agent, created.node.id, { base_rev: 2, reason: '戻す' })).code).toBe('FORBIDDEN')
  })

  it('同じパスに別のノードがあれば戻せない。保管済みでないもの・古い base_rev も断る', () => {
    const { core } = setup()
    const created = core.createNode(human, { path: '/notes/r', kind: 'memory', tldr: 'r', body: 'x' })
    core.archiveNode(human, { ref: created.node.id, base_rev: 1, reason: '作り直す' })
    expect(catchError(() => core.restoreNode(human, created.node.id, { base_rev: 1, reason: '戻す' })).code).toBe('REVISION_CONFLICT')
    const replacement = core.createNode(human, { path: '/notes/r', kind: 'memory', tldr: 'r2', body: 'y' })
    expect(catchError(() => core.restoreNode(human, created.node.id, { base_rev: 2, reason: '戻す' })).code).toBe('VALIDATION_FAILED')
    expect(catchError(() => core.restoreNode(human, replacement.node.id, { base_rev: 1, reason: '戻す' })).code).toBe('VALIDATION_FAILED')
  })

  it('理由は必須', () => {
    const { core } = setup()
    const created = core.createNode(human, { path: '/notes/r', kind: 'memory', tldr: 'r', body: 'x' })
    core.archiveNode(human, { ref: created.node.id, base_rev: 1, reason: 'x' })
    expect(catchError(() => core.restoreNode(human, created.node.id, { base_rev: 2, reason: ' ' })).code).toBe('VALIDATION_FAILED')
  })
})
