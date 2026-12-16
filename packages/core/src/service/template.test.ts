import { isSynapstorError, parseActor, templateValues, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * テンプレートからの作成（create_node の from_template、decisions §59）の契約。
 * - template タグのノードだけを写す。{{date}} などはサーバーの時計で埋め、渡した項目が勝つ
 * - パスは渡すか、雛形の template-path 印から作る。どちらも無ければ VALIDATION_FAILED
 * - 写した先はふつうの作成（ガバナンス・パスの検査をそのまま通る）
 */

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

function setup() {
  const clock = new ManualClock('2026-12-15T01:00:00.000Z')
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: false })
  return { core, clock }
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

const DAILY = '<!-- template-path: /daily/{{date}} -->\n# 日報 {{date}}（{{weekday}}）\n\n## やったこと\n\n## 次にやること\n'

describe('from_template', () => {
  it('雛形を写し、日付を埋め、template タグを外す。エージェントも使える', () => {
    const { core, clock } = setup()
    const tpl = core.createNode(human, { path: '/templates/daily', kind: 'memory', status: 'active', tldr: '{{date}} の日報', tags: ['template', 'type:daily'], body: DAILY }).node
    const v = templateValues(clock.now())

    const made = core.createNode(agent, { from_template: tpl.path })
    expect(made.outcome).toBe('applied')
    expect(made.node).toMatchObject({ path: `/daily/${v.date}`, kind: 'memory', tldr: `${v.date} の日報`, tags: ['type:daily'], status: 'draft' })
    const read = core.getNode(human, made.node.id)
    expect(read.body).toBe(`# 日報 ${v.date}（${v.weekday}）\n\n## やったこと\n\n## 次にやること\n`)

    // id でも引ける。渡した項目が勝つ
    const second = core.createNode(human, { from_template: tpl.id, path: '/daily/extra', tldr: '臨時', tags: ['x'], status: 'active' })
    expect(second.node).toMatchObject({ path: '/daily/extra', tldr: '臨時', tags: ['x'], status: 'active' })
  })

  it('同じ日にもう一度写すとパスがぶつかる', () => {
    const { core } = setup()
    core.createNode(human, { path: '/templates/daily', kind: 'memory', tldr: 't', tags: ['template'], body: DAILY })
    core.createNode(human, { from_template: '/templates/daily' })
    const taken = catchError(() => core.createNode(human, { from_template: '/templates/daily' }))
    expect(taken.code).toBe('VALIDATION_FAILED')
    expect(taken.message).toContain('/daily/')
  })

  it('template タグの無いノード・パスの決まらない雛形・必須の欠けた入力は断る', () => {
    const { core } = setup()
    core.createNode(human, { path: '/notes/plain', kind: 'memory', tldr: 't', body: 'x' })
    core.createNode(human, { path: '/templates/nopath', kind: 'memory', tldr: 't', tags: ['template'], body: 'x' })
    expect(catchError(() => core.createNode(human, { from_template: '/notes/plain', path: '/a/b' })).code).toBe('VALIDATION_FAILED')
    const noPath = catchError(() => core.createNode(human, { from_template: '/templates/nopath' }))
    expect(noPath.code).toBe('VALIDATION_FAILED')
    expect(noPath.hint).toContain('template-path')
    expect(catchError(() => core.createNode(human, { path: '/a/b', kind: 'memory', tldr: 't' })).code).toBe('VALIDATION_FAILED')
    expect(catchError(() => core.createNode(human, { from_template: '/templates/none', path: '/a/b' })).code).toBe('NOT_FOUND')
  })

  it('写した先もエージェントの置き場所の規則を通る', () => {
    const { core } = setup()
    core.createNode(human, { path: '/templates/rule', kind: 'memory', tldr: 't', tags: ['template'], body: '<!-- template-path: /manual/{{date}} -->\nx' })
    expect(catchError(() => core.createNode(agent, { from_template: '/templates/rule' })).code).toBe('FORBIDDEN')
  })
})
