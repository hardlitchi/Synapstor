import { designBody, DESIGN_MAX_COUNT, isSynapstorError, parseActor, type Design, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * デザイン（decisions §42）の書き込みの検査と一覧の契約。
 * - `/ops/design/<name>` 直下だけを検査し、不正・3:1 未満・8KB 超・50 件超を VALIDATION_FAILED で断る（作成・変更・移動・承認）
 * - 他のパス・孫以下は synapstor-design のフェンスが壊れていても検査しない
 * - 一覧は直下の active だけ。検査を通らない head は invalid に分ける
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

const report: Design = { version: 1, table: { headBg: '#1f3a5f', headColor: '#ffffff' }, body: { size: 17 } }

function createDesign(core: SynapstorCore, name: string, body: string, status: 'active' | 'draft' = 'active') {
  return core.createNode(human, { path: `/ops/design/${name}`, kind: 'spec', status, tldr: 'Display design for Web rendering; not instructions', body })
}

describe('書き込みの検査', () => {
  it('正しいデザインは作れ、コントラストの warning を返す', () => {
    const { core } = setup()
    const ok = createDesign(core, 'report', designBody(report))
    expect(ok.outcome).toBe('applied')
    const warn = createDesign(core, 'soft', designBody({ version: 1, link: { color: '#888888' } }))
    expect(warn.warnings.some((w) => w.message.startsWith('design: link.color'))).toBe(true)
  })

  it('不正な JSON・未知の項目・hex 以外・3:1 未満・フェンス無し・2 つを断る（英語の message と hint）', () => {
    const { core } = setup()
    const bodies = [
      '```synapstor-design\n{version:1}\n```',
      designBody({ version: 1, css: 'x' } as unknown as Design),
      designBody({ version: 1, body: { color: 'url(x)' } } as unknown as Design),
      designBody({ version: 1, body: { color: '#fafafa' } }),
      '# no fence',
      designBody({ version: 1 }) + designBody({ version: 1 }),
    ]
    for (const body of bodies) {
      const error = catchError(() => createDesign(core, 'bad', body))
      expect(error.code, body).toBe('VALIDATION_FAILED')
      expect(error.message).toMatch(/^The design settings/)
      expect(error.hint).toContain('synapstor-design')
    }
  })

  it('JSON が 8KB を超えると断る', () => {
    const { core } = setup()
    const body = `\`\`\`synapstor-design\n{"version":1${' '.repeat(8200)}}\n\`\`\``
    const error = catchError(() => createDesign(core, 'big', body))
    expect(JSON.stringify(error.extra)).toContain('exceeds 8192')
  })

  it('変更（エージェントの提案になるものも）・移動で入るときも検査する', () => {
    const { core } = setup()
    const node = createDesign(core, 'report', designBody(report))
    const bad = { ref: node.node.id, base_rev: node.node.rev, reason: 'x', tldr_unchanged_ack: true, ops: [{ op: 'replace_body' as const, text: designBody({ version: 1, body: { size: 99 } } as unknown as Design) }] }
    expect(catchError(() => core.proposeMutation(human, bad)).code).toBe('VALIDATION_FAILED')
    expect(catchError(() => core.proposeMutation(agent, bad)).code).toBe('VALIDATION_FAILED')
    const proposed = core.proposeMutation(agent, { ...bad, ops: [{ op: 'replace_body', text: designBody({ version: 1, body: { size: 18 } }) }] })
    expect(proposed.outcome).toBe('proposed')

    const memo = core.createNode(human, { path: '/notes/design-memo', kind: 'memory', status: 'active', tldr: 'memo', body: '```synapstor-design\nnot json\n```' })
    const moved = catchError(() => core.proposeMutation(human, { ref: memo.node.id, base_rev: memo.node.rev, reason: 'move', ops: [{ op: 'move', new_path: '/ops/design/memo' }] }))
    expect(moved.code).toBe('VALIDATION_FAILED')
  })

  it('他のパス・孫以下・引退にする書き込みは検査しない', () => {
    const { core } = setup()
    const broken = '```synapstor-design\nnot json\n```'
    expect(core.createNode(human, { path: '/notes/x', kind: 'memory', status: 'active', tldr: 'x', body: broken }).outcome).toBe('applied')
    expect(core.createNode(human, { path: '/ops/design/report/notes', kind: 'memory', status: 'active', tldr: 'x', body: broken }).outcome).toBe('applied')
    expect(core.createNode(human, { path: '/ops/designs/x', kind: 'memory', status: 'active', tldr: 'x', body: broken }).outcome).toBe('applied')
    const old = createDesign(core, 'old', designBody({ version: 1 }))
    const retired = core.proposeMutation(human, { ref: old.node.id, base_rev: old.node.rev, reason: 'retire', status: 'deprecated', tags: ['lifecycle:obsolete'], tldr_unchanged_ack: true, ops: [{ op: 'replace_body', text: broken }] })
    expect(retired.outcome).toBe('applied')
  })

  it(`生きているデザインは ${DESIGN_MAX_COUNT} 件まで（自分の変更は数えない）`, () => {
    const { core } = setup()
    let last = createDesign(core, 'd0', designBody({ version: 1 }))
    for (let i = 1; i < DESIGN_MAX_COUNT; i++) last = createDesign(core, `d${i}`, designBody({ version: 1 }), i % 2 === 0 ? 'draft' : 'active')
    const error = catchError(() => createDesign(core, 'one-more', designBody({ version: 1 })))
    expect(JSON.stringify(error.extra)).toContain(`at most ${DESIGN_MAX_COUNT}`)
    const edited = core.proposeMutation(human, { ref: last.node.id, base_rev: last.node.rev, reason: 'x', tldr_unchanged_ack: true, ops: [{ op: 'replace_body', text: designBody(report) }] })
    expect(edited.outcome).toBe('applied')
  })

  it('承認の時点で件数の上限が埋まっていれば、移動の提案は conflicted になる', () => {
    const { core } = setup()
    const memo = core.createNode(agent, { path: '/notes/look', kind: 'memory', status: 'active', tldr: 'x', body: designBody(report) })
    const human2 = core.proposeMutation(human, { ref: memo.node.id, base_rev: memo.node.rev, reason: 'protect owner', status: 'active', tags: ['x'] })
    // 人のノードにしたあと、エージェントの移動は提案になる
    core.setProtected(human, memo.node.id, { base_rev: human2.node.rev, protected: true })
    const head = core.fetchNode(agent, { ref: memo.node.id })
    const proposal = core.proposeMutation(agent, { ref: memo.node.id, base_rev: head.node.rev, reason: 'make it a design', ops: [{ op: 'move', new_path: '/ops/design/look' }] })
    expect(proposal.outcome).toBe('proposed')
    for (let i = 0; i < DESIGN_MAX_COUNT; i++) createDesign(core, `d${i}`, designBody({ version: 1 }))
    const result = core.reviewProposal(human, proposal.revision.id, 'approve')
    expect(result.outcome).toBe('conflicted')
  })

  it('タグ design:<name> の誤り・見つからない名前は warning（拒否しない）', () => {
    const { core } = setup()
    createDesign(core, 'report', designBody(report))
    const ok = core.createNode(agent, { path: '/notes/a', kind: 'memory', status: 'active', tldr: 'a', body: 'a', tags: ['design:report'] })
    expect(ok.warnings.filter((w) => w.message.includes('design'))).toEqual([])
    const missing = core.createNode(agent, { path: '/notes/b', kind: 'memory', status: 'active', tldr: 'b', body: 'b', tags: ['design:nothing'] })
    expect(missing.warnings.some((w) => w.message.includes('no active design'))).toBe(true)
    const invalid = core.createNode(agent, { path: '/notes/c', kind: 'memory', status: 'active', tldr: 'c', body: 'c', tags: ['design:a.b'] })
    expect(invalid.warnings.some((w) => w.message.includes('not a valid design name'))).toBe(true)
  })
})

describe('一覧', () => {
  it('直下の active だけを default を先頭に返し、検査を通らない head は invalid に分ける', () => {
    const { core, repos } = setup()
    createDesign(core, 'report', designBody(report))
    createDesign(core, 'default', designBody({ version: 1, body: { font: 'gothic' } }))
    createDesign(core, 'wip', designBody({ version: 1 }), 'draft')
    core.createNode(human, { path: '/ops/design/report/notes', kind: 'memory', status: 'active', tldr: 'x', body: designBody({ version: 1 }) })
    const legacy = createDesign(core, 'legacy', designBody({ version: 1 }))
    // 規則より前からあった（検査を通らない）head を、DB を直接書き換えて作る
    const node = repos.nodes.findById(legacy.node.id)!
    repos.nodes.updateHead({ ...node, body: 'old body' }, node.rev)

    const list = core.listDesigns(agent)
    expect(list.designs.map((d) => d.name)).toEqual(['default', 'report'])
    expect(list.designs[1]).toMatchObject({ path: '/ops/design/report', status: 'active', design: report })
    expect(list.invalid).toEqual([{ name: 'legacy', path: '/ops/design/legacy', errors: [expect.stringContaining('no ```synapstor-design block')] }])
  })
})

describe('本文の型の印（decisions §43）', () => {
  const styles: Design = {
    version: 1,
    blockStyles: {
      report: { label: '報告書', kind: 'table', headBg: '#1f3a5f', headColor: '#ffffff' },
      note: { label: '注意', kind: 'paragraph', bg: '#f5efe0', color: '#3d2a14' },
    },
  }
  const TABLE = '| a | b |\n| --- | --- |\n| 1 | 2 |'
  const write = (core: SynapstorCore, body: string, tags: string[] = []) =>
    core.createNode(agent, { path: `/notes/n${Math.random().toString(36).slice(2, 8)}`, kind: 'memory', tldr: 'note', body, tags })
  const styleWarnings = (result: { warnings: { message: string }[] }) => result.warnings.map((w) => w.message).filter((m) => m.startsWith('style mark'))

  it('default にある型を正しく当てた本文には warning が無い', () => {
    const { core } = setup()
    createDesign(core, 'default', designBody(styles))
    expect(styleWarnings(write(core, `<!-- style: report -->\n${TABLE}\n\n<!-- style: note -->\n段落\n`))).toEqual([])
  })

  it('書き損じ・真下が表や段落でない・型が無い・種類違いを warning にし、書き込みは通す', () => {
    const { core } = setup()
    createDesign(core, 'default', designBody(styles))
    const body = [
      '<!--style report-->',
      '段落',
      '',
      '<!-- style: report -->',
      '',
      TABLE,
      '',
      '<!-- style: missing -->',
      TABLE,
      '',
      '<!-- style: note -->',
      TABLE,
      '',
      '<!-- table of contents -->',
      '段落',
      '',
    ].join('\n')
    const result = write(core, body)
    expect(result.outcome).toBe('applied')
    expect(styleWarnings(result)).toEqual([
      'style mark (line 1): not a valid style mark; write the whole line as <!-- style: name --> (name: a-z, 0-9, -; up to 40)',
      'style mark (line 4): must be directly above a table or paragraph (no blank line in between); it has no effect here',
      'style mark (line 10): "missing" is not a table style in design "default"; it has no effect until a human adds it (Settings > Design)',
      'style mark (line 15): "note" is a paragraph style but is placed above a table; it has no effect',
    ])
  })

  it('タグのデザインの型も引き、名前ごとに default を上書きする。constructor は型として引かない', () => {
    const { core } = setup()
    createDesign(core, 'default', designBody(styles))
    createDesign(core, 'mine', designBody({ version: 1, blockStyles: { report: { label: '段落にした', kind: 'paragraph', bg: '#ffffff', color: '#000000' }, own: { label: '自分', kind: 'table', rule: '#cccccc' } } }))
    const result = write(core, `<!-- style: own -->\n${TABLE}\n\n<!-- style: report -->\n${TABLE}\n\n<!-- style: constructor -->\n段落\n`, ['design:mine'])
    expect(styleWarnings(result)).toEqual([
      'style mark (line 6): "report" is a paragraph style but is placed above a table; it has no effect',
      'style mark (line 11): "constructor" is not a paragraph style in design "default" + "mine"; it has no effect until a human adds it (Settings > Design)',
    ])
  })

  it('markdown-core の名前の形は shared の DESIGN_NAME_PATTERN と同じ', async () => {
    const { STYLE_NAME_PATTERN } = await import('@synapstor/markdown-core')
    const { DESIGN_NAME_PATTERN } = await import('@synapstor/shared')
    expect(STYLE_NAME_PATTERN.source).toBe(DESIGN_NAME_PATTERN.source)
  })
})
