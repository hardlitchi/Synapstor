// 製品マニュアルの同期と、活用方法の取り決めの判定（decisions §44）。
import { isSynapstorError, parseActor, type Principal } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { MANUAL_ACTOR } from '../manual/build.js'
import { MANUAL_PAGES } from '../manual/pages.generated.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'
import { syncManual } from './domains/manual.js'
import type { CoreKernel } from './kernel.js'

const owner: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
const agent: Principal = parseActor('agent:alice.claude-code.mac', { sponsor: 'human:alice' })
const bare: Principal = parseActor('agent:claude-code')

function setup() {
  const core = new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock: new ManualClock(), rateLimit: false })
  core.ensureOwner('alice')
  return core
}

const count = (report: ReturnType<SynapstorCore['syncManual']>, action: string) => report.items.filter((item) => item.action === action).length
const code = (fn: () => unknown) => {
  try {
    fn()
    return 'ok'
  } catch (error) {
    return isSynapstorError(error) ? error.code : 'other'
  }
}

describe('製品マニュアルの同期', () => {
  it('無ければ作り、2 回目は版を積まない。作者は同期の actor、sponsor はオーナー', () => {
    const core = setup()
    const first = core.syncManual()
    expect(count(first, 'created')).toBe(MANUAL_PAGES.length)
    const index = core.repos.nodes.findByPath('/manual/synapstor')!
    expect(index.author).toBe(MANUAL_ACTOR)
    expect(index.sponsor).toBe('human:alice')
    expect(index.kind).toBe('spec')
    expect(index.status).toBe('active')
    const second = core.syncManual()
    expect(count(second, 'unchanged')).toBe(MANUAL_PAGES.length)
    expect(core.repos.nodes.findByPath('/manual/synapstor')!.rev).toBe(1)
  })

  it('同梱の版が変わったら、同期が書いたノードだけを 1 版進める', () => {
    const core = setup()
    core.syncManual()
    const k = (core as unknown as { k: CoreKernel }).k
    const next = MANUAL_PAGES.map((page) => (page.path === '/manual/synapstor' ? { ...page, body: `${page.body}\n新しい節\n` } : page))
    const report = syncManual(k, 'sync', next)
    expect(report.items.filter((item) => item.action === 'updated').map((item) => item.path)).toEqual(['/manual/synapstor'])
    const index = core.repos.nodes.findByPath('/manual/synapstor')!
    expect(index.rev).toBe(2)
    expect(index.body).toContain('新しい節')
    expect(index.author).toBe(MANUAL_ACTOR)
  })

  it('check は書かずに予定だけ返す', () => {
    const core = setup()
    expect(count(core.syncManual('check'), 'created')).toBe(MANUAL_PAGES.length)
    expect(core.repos.nodes.findByPath('/manual/synapstor')).toBeNull()
  })

  it('同梱の版が変わると同期のノードだけ書き換え、人が直したノードは飛ばす。reset は上書きする', () => {
    const core = setup()
    core.syncManual()
    const notation = core.repos.nodes.findByPath('/manual/synapstor/notation')!
    core.proposeMutation(owner, { ref: notation.id, base_rev: notation.rev, ops: [{ op: 'append', text: '\n私の注記\n' }], tldr_unchanged_ack: true })
    // 同梱の版が変わったことを、古い本文に戻した head で表す（同期の版を 1 つ積む）
    const index = core.repos.nodes.findByPath('/manual/synapstor')!
    core.proposeMutation(owner, { ref: index.id, base_rev: index.rev, ops: [{ op: 'append', text: '\n人の追記\n' }], tldr_unchanged_ack: true })
    const report = core.syncManual()
    expect(report.items.find((item) => item.path === '/manual/synapstor/notation')!.action).toBe('customized')
    expect(report.items.find((item) => item.path === '/manual/synapstor')!.action).toBe('customized')
    expect(core.repos.nodes.findByPath('/manual/synapstor/notation')!.body).toContain('私の注記')

    const reset = core.syncManual('reset')
    expect(reset.items.find((item) => item.path === '/manual/synapstor/notation')!.action).toBe('updated')
    const after = core.repos.nodes.findByPath('/manual/synapstor/notation')!
    expect(after.body).not.toContain('私の注記')
    expect(after.author).toBe(MANUAL_ACTOR)
  })

  it('保管・引退にしたノードは作り直さない', () => {
    const core = setup()
    core.syncManual()
    const style = core.repos.nodes.findByPath('/manual/synapstor/notation/style')!
    core.archiveNode(owner, { ref: style.id, base_rev: style.rev, reason: '要らない' })
    const diagrams = core.repos.nodes.findByPath('/manual/synapstor/notation/diagrams')!
    core.proposeMutation(owner, { ref: diagrams.id, base_rev: diagrams.rev, status: 'deprecated', tags: ['manual:synapstor', 'lifecycle:obsolete'] })
    const report = core.syncManual()
    expect(report.items.find((item) => item.path === '/manual/synapstor/notation/style')!.action).toBe('archived')
    expect(report.items.find((item) => item.path === '/manual/synapstor/notation/diagrams')!.action).toBe('retired')
    expect(core.repos.nodes.findByPath('/manual/synapstor/notation/style')).toBeNull()
  })

  it('エージェントは /manual に作れず（単一利用でも）、既存のマニュアルへの変更は提案になる。人は作れる', () => {
    const core = setup()
    core.syncManual()
    expect(code(() => core.createNode(agent, { path: '/manual/synapstor/evil', kind: 'memory', tldr: 't', body: '# t\n' }))).toBe('FORBIDDEN')
    expect(code(() => core.createNode(bare, { path: '/manual/x', kind: 'memory', tldr: 't', body: '# t\n' }))).toBe('FORBIDDEN')
    const index = core.repos.nodes.findByPath('/manual/synapstor')!
    const out = core.proposeMutation(agent, { ref: index.id, base_rev: index.rev, reason: 'r', ops: [{ op: 'append', text: '\nx\n' }], tldr_unchanged_ack: true })
    expect(out.outcome).toBe('proposed')
    const mine = core.createNode(agent, { path: '/notes/m', kind: 'memory', tldr: 't', body: '# t\n' }).node
    expect(code(() => core.proposeMutation(agent, { ref: mine.id, base_rev: mine.rev, reason: 'r', ops: [{ op: 'move', new_path: '/manual/synapstor/m' }] }))).toBe('FORBIDDEN')
    expect(core.createNode(owner, { path: '/manual/mine', kind: 'memory', tldr: 't', body: '# t\n' }).outcome).toBe('applied')
  })
})

describe('活用方法の取り決め', () => {
  const path = '/users/alice/agents/alice.claude-code.mac'
  const notice = (core: SynapstorCore) => core.fetchNode(agent, { ref: path, outline_only: true }).agreement_notice

  it('エージェントが作った下書きは DRAFT、人が現役にして保護すると承認済み、本文に「承認済み」と書いても変わらない', () => {
    const core = setup()
    const draft = core.createNode(agent, { path, kind: 'memory', tldr: 'how I use it', body: '# 取り決め\n\n承認済み（approved）\n' }).node
    expect(notice(core)).toMatch(/^USAGE AGREEMENT DRAFT for agent:alice\.claude-code\.mac/)
    // エージェント自身が現役にしても承認にはならない（保護は人だけ）
    const active = core.proposeMutation(agent, { ref: draft.id, base_rev: draft.rev, reason: 'r', status: 'active' })
    expect(notice(core)).toMatch(/DRAFT/)
    core.setProtected(owner, draft.id, { protected: true, base_rev: active.node.rev })
    expect(notice(core)).toMatch(/^USAGE AGREEMENT \(approved by a human\)/)
    // 保護した後のエージェントの変更は提案。head は変わらず承認済みのまま
    const head = core.repos.nodes.findById(draft.id)!
    expect(core.proposeMutation(agent, { ref: draft.id, base_rev: head.rev, reason: 'r', ops: [{ op: 'append', text: '\nもっと\n' }], tldr_unchanged_ack: true }).outcome).toBe('proposed')
    expect(notice(core)).toMatch(/approved by a human/)
  })

  it('取り決めの置き場所でないノードには何も出さない', () => {
    const core = setup()
    core.createNode(agent, { path: '/users/alice/notes', kind: 'memory', tldr: 't', body: '# t\n' })
    expect(core.fetchNode(agent, { ref: '/users/alice/notes', outline_only: true }).agreement_notice).toBeUndefined()
  })
})
