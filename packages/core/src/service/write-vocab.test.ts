// 書き込み時のタグ語彙・パス規約の構造化 warning（decisions §52）の契約: 設定が無ければ何も出ない、
// 出ても拒否しない、lifecycle は重複して出さない、describe_schema に語彙が載る。
import { parseActor } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

const VOCAB = {
  version: 1,
  allowedRoots: ['projects', 'ops', 'notes'],
  tags: {
    namespaces: ['type', 'project', 'trait', 'lifecycle', 'topic'],
    values: { type: ['decision', 'howto', 'pitfall'] },
    deprecated: { 'trait:multi-agent': null, 'multi-agent': null, 'type:memo': 'type:howto' },
  },
}

function setup(withSettings = true) {
  const core = new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock: new ManualClock(), rateLimit: false })
  if (withSettings) {
    core.createNode(human, { path: '/ops/health', kind: 'spec', tldr: 's', status: 'active', body: `\`\`\`synapstor-health\n${JSON.stringify(VOCAB)}\n\`\`\`\n` })
  }
  const write = (path: string, tags: string[]) => core.createNode(agent, { path, kind: 'memory', tldr: 't', body: 'x', tags })
  const codes = (r: { warnings: Array<{ code?: string }> }) => r.warnings.map((w) => w.code).filter(Boolean)
  return { core, write, codes }
}

describe('書き込み時の語彙 warning', () => {
  it('設定が無ければ何も出さない', () => {
    const { write, codes } = setup(false)
    expect(codes(write('/weird/x', ['bare', 'zzz:1']))).toEqual([])
  })

  it('語彙に合っていれば出ない', () => {
    const { write, codes } = setup()
    expect(codes(write('/projects/a/x', ['type:howto', 'project:a']))).toEqual([])
  })

  it('各コードを構造化して返し、拒否しない', () => {
    const { write } = setup()
    const r = write('/misc/x', ['bare', 'zzz:1', 'type:weird', 'trait:multi-agent', 'multi-agent', 'type:memo'])
    expect(r.outcome).toBe('applied')
    const byCode = (c: string) => r.warnings.filter((w) => (w as { code?: string }).code === c)
    expect(byCode('TAG_UNNAMESPACED')).toHaveLength(1)
    expect(byCode('TAG_NS_UNKNOWN')).toHaveLength(1)
    expect(byCode('TAG_VALUE_UNKNOWN')).toHaveLength(1)
    expect(byCode('TAG_DEPRECATED')).toHaveLength(3)
    expect(byCode('PATH_ROOT_OUT_OF_POLICY')).toHaveLength(1)
    expect(r.warnings.find((w) => (w as { fix?: string }).fix === 'replace it with type:howto')).toMatchObject({ severity: 'warning', code: 'TAG_DEPRECATED' })
  })

  it('/projects/<slug>/ 配下で project タグが無い・違うと PROJECT_TAG_MISMATCH', () => {
    const { write, codes } = setup()
    expect(codes(write('/projects/a/x', []))).toEqual(['PROJECT_TAG_MISMATCH'])
    expect(codes(write('/projects/a/y', ['project:b']))).toEqual(['PROJECT_TAG_MISMATCH'])
  })

  it('lifecycle: は既存の warning だけで、語彙の warning を重ねない', () => {
    const { write } = setup()
    const r = write('/notes/x', ['lifecycle:ephemeral'])
    expect(r.warnings.map((w) => (w as { code?: string }).code).filter(Boolean)).toEqual([])
    expect(r.warnings.some((w) => w.message.includes('lifecycle tag'))).toBe(true)
  })

  it('propose_mutation でも出る', () => {
    const { core, write } = setup()
    const n = write('/notes/x', []).node
    const r = core.proposeMutation(agent, { ref: n.id, base_rev: n.rev, reason: 'r', tags: ['type:nope'] })
    expect(r.warnings.map((w) => (w as { code?: string }).code)).toContain('TAG_VALUE_UNKNOWN')
  })

  it('describe_schema に語彙が載る（設定が無ければ載らない）', () => {
    expect(setup().core.describeSchema(agent).vocabulary).toMatchObject({ roots: ['ops', 'manual', 'projects', 'notes'], values: { type: ['decision', 'howto', 'pitfall'] } })
    expect(setup(false).core.describeSchema(agent).vocabulary).toBeUndefined()
  })

  it('製品が付ける名前空間（state: prio: など）は namespaces に無くても警告しない', () => {
    const { write, codes } = setup()
    expect(codes(write('/notes/p', ['state:done', 'prio:high', 'assignee:human:x', 'source:import', 'review:artifact']))).toEqual([])
  })

  it('既存ノードの編集では、新しく入ったタグ・変わったパスだけを見る', () => {
    const { core, write, codes } = setup()
    const n = write('/notes/old', ['bare', 'type:weird']).node
    expect(codes(core.proposeMutation(agent, { ref: n.id, base_rev: n.rev, reason: 'r', tldr: 'changed' }))).toEqual([])
    const r = core.proposeMutation(agent, { ref: n.id, base_rev: n.rev + 1, reason: 'r', tags: ['bare', 'type:weird', 'zzz:1'] })
    expect(codes(r)).toEqual(['TAG_NS_UNKNOWN'])
  })

  it('語彙の一覧は 20 件で切る・設定の値に制御文字は入れられない', () => {
    const many = Array.from({ length: 30 }, (_, i) => `v${i}`)
    const core = new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock: new ManualClock(), rateLimit: false })
    const cfg = (j: unknown) => `\`\`\`synapstor-health\n${JSON.stringify(j)}\n\`\`\`\n`
    core.createNode(human, { path: '/ops/health', kind: 'spec', tldr: 's', status: 'active', body: cfg({ version: 1, tags: { values: { type: many } } }) })
    const r = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 't', body: 'x', tags: ['type:zz'] })
    expect(r.warnings[0]!.message).toContain('…(+10)')
    const bad = new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock: new ManualClock(), rateLimit: false })
    bad.createNode(human, { path: '/ops/health', kind: 'spec', tldr: 's', status: 'active', body: cfg({ version: 1, tags: { values: { type: ['a\nb'] } } }) })
    expect(bad.healthReport(agent).settings.errors.length).toBeGreaterThan(0)
  })
})
