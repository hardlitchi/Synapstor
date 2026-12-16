import { isSynapstorError, parseActor } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { SynapstorCore } from '../service/core.js'
import { ManualClock } from '../util/clock.js'
import type { SqliteDriverName } from './driver.js'
import { openSqliteRepositories } from './sqlite-repositories.js'

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

function nodeSqliteAvailable(): boolean {
  try {
    process.getBuiltinModule('node:sqlite')
    return true
  } catch {
    return false
  }
}

const drivers: SqliteDriverName[] = ['better-sqlite3', ...(nodeSqliteAvailable() ? (['node:sqlite'] as const) : [])]

// better-sqlite3 が入らない環境では node:sqlite に落ちる（decisions §5）。どちらでも同じ結果になることを、
// 書き込み・提案・承認・検索・保管・ロールバックの一巡で確かめる。
describe.each(drivers)('repository 一式（%s）', (driver) => {
  it('一巡の書き込みと読み取り', () => {
    const repos = openSqliteRepositories(':memory:', { driver })
    expect(repos.db.driverName).toBe(driver)
    const core = new SynapstorCore({ repos, clock: new ManualClock(), rateLimit: false })

    const spec = core.createNode(human, { path: '/spec/auth', kind: 'spec', tldr: '認証フローの仕様', body: '# 認証\n', tags: ['domain:auth'] })
    const proposal = core.proposeMutation(agent, { ref: '/spec/auth', base_rev: 1, reason: '追記', ops: [{ op: 'append', text: 'PKCE 必須' }], tldr: '認証フロー（PKCE）' })
    expect(proposal.outcome).toBe('proposed')
    expect(core.reviewProposal(human, proposal.revision.id, 'approve').node.rev).toBe(2)
    expect(core.searchIndex(agent, { query: 'PKCE' }).items.map((i) => i.id)).toEqual([spec.node.id])
    expect(core.searchIndex(agent, { tags: ['domain:auth'] }).items).toHaveLength(1)

    // 失敗した書き込みは change_log ごと戻る
    const before = repos.changeLog.latestSeq()
    try {
      core.proposeMutation(human, { ref: spec.node.id, base_rev: 1, reason: 'r', title: 'x' })
    } catch (error) {
      expect(isSynapstorError(error) && error.code).toBe('REVISION_CONFLICT')
    }
    expect(repos.changeLog.latestSeq()).toBe(before)

    core.archiveNode(human, { ref: spec.node.id, base_rev: 2, reason: 'r' })
    expect(core.searchIndex(agent, { query: 'PKCE' }).items).toEqual([])
    expect(repos.changeLog.listSince(0, 10).map((e) => e.kind)).toEqual(['created', 'proposed', 'approved', 'archived'])
    repos.db.close()
  })
})
