// 整理の点検（decisions §50）の契約: 規則ごとの当たり・外れ、設定ノード（/ops/health）の効きかた、絞り込み、
// 読むだけで版を作らないこと、秘密の値を応答に出さないこと、数千件でも重くならないこと。
import { parseActor, type HealthFinding, type HealthRule } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')
const DAY = 24 * 60 * 60 * 1000

function setup() {
  const clock = new ManualClock()
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: false })
  const make = (path: string, extra: { kind?: string; tags?: string[]; body?: string; status?: 'draft' | 'active' } = {}) =>
    core.createNode(human, { path, kind: extra.kind ?? 'memory', tldr: path, body: extra.body ?? 'x', status: extra.status ?? 'active', tags: extra.tags ?? [] }).node
  const retire = (id: string, rev: number, tags: string[]) => core.proposeMutation(human, { ref: id, base_rev: rev, reason: 'r', status: 'deprecated', tags }).node
  const settings = (json: unknown) => make('/ops/health', { kind: 'spec', body: `# 点検の設定\n\n\`\`\`synapstor-health\n${JSON.stringify(json)}\n\`\`\`\n` })
  // 書き込みの直後は数秒だけ前の計算を使い回すので、規則の当たりを見るテストでは時計を進めてから読む
  const run = (query: Parameters<SynapstorCore['healthReport']>[1] = {}) => {
    clock.advance(6000)
    return core.healthReport(agent, query)
  }
  return { core, repos, clock, make, retire, settings, run }
}

function rulesOf(findings: HealthFinding[], rule: HealthRule): string[] {
  return findings.filter((f) => f.rule === rule).map((f) => f.path)
}

describe('整理の点検', () => {
  it('project ノードが無い slug を出し、許可リストに載せた slug は出さない', () => {
    const { make, settings, run } = setup()
    make('/projects/alpha/knowledge/a')
    make('/notes/b', { tags: ['project:beta'] })
    make('/projects/gamma')
    make('/projects/gamma/knowledge/c')
    let report = run()
    expect(rulesOf(report.findings, 'PROJECT_NODE_MISSING').sort()).toEqual(['/projects/alpha', '/projects/beta'])
    const alpha = report.findings.find((f) => f.path === '/projects/alpha')!
    expect(alpha).toMatchObject({ severity: 'warn', node_id: null, project: 'alpha' })
    expect(alpha.fix).toContain('projectNodeOptional')

    settings({ version: 1, projectNodeOptional: ['beta'] })
    report = run()
    expect(report.settings).toEqual({ path: '/ops/health', source: 'node', errors: [] })
    expect(rulesOf(report.findings, 'PROJECT_NODE_MISSING')).toEqual(['/projects/alpha'])
  })

  it('目次: 25 件を超えたとき・現行と履歴が混ざるときだけ要ると言い、2 つあれば重複と言う', () => {
    const { make, retire, run } = setup()
    make('/projects/big')
    for (let i = 0; i < 26; i++) make(`/projects/big/knowledge/n${i}`)
    make('/projects/small')
    for (let i = 0; i < 25; i++) make(`/projects/small/knowledge/n${i}`)
    make('/projects/mixed')
    make('/projects/mixed/knowledge/now')
    for (let i = 0; i < 5; i++) make(`/projects/mixed/archive/old${i}`, { tags: ['type:historical'] })
    make('/projects/retired')
    make('/projects/retired/knowledge/now')
    for (let i = 0; i < 4; i++) {
      const n = make(`/projects/retired/knowledge/old${i}`)
      retire(n.id, n.rev, ['lifecycle:obsolete'])
    }
    make('/projects/dup')
    make('/projects/dup/knowledge')
    make('/projects/dup/knowledge/index', { body: '[a](/projects/dup/knowledge/a)' })
    make('/projects/dup/knowledge/a')

    const report = run()
    expect(rulesOf(report.findings, 'INDEX_MISSING').sort()).toEqual(['/projects/big/knowledge/index', '/projects/mixed/knowledge/index'])
    expect(rulesOf(report.findings, 'INDEX_DUPLICATE')).toEqual(['/projects/dup/knowledge'])
  })

  it('目次から辿れない knowledge 配下だけを出す（孫も辿る・プロジェクトの外は辿らない・目次の無いプロジェクトは見ない）', () => {
    const { make, run } = setup()
    make('/projects/p')
    const index = make('/projects/p/knowledge/index', { body: '- [a](/projects/p/knowledge/a)\n' })
    make('/projects/p/knowledge/a', { body: '[b](/projects/p/knowledge/b)' })
    make('/projects/p/knowledge/b')
    make('/projects/p/knowledge/lost')
    make('/projects/p/spec/outside-knowledge')
    make('/projects/q')
    make('/projects/q/knowledge/no-index-here')
    const report = run()
    expect(rulesOf(report.findings, 'NODE_UNLISTED')).toEqual(['/projects/p/knowledge/lost'])
    expect(report.findings.find((f) => f.rule === 'NODE_UNLISTED')!.fix).toContain(index.path)
  })

  it('根の検査は allowedRoots を書いたときだけ', () => {
    const { make, settings, run } = setup()
    make('/projects/p')
    make('/handoff/x')
    expect(rulesOf(run().findings, 'ROOT_OUT_OF_POLICY')).toEqual([])
    settings({ version: 1, allowedRoots: ['projects', 'ops'] })
    expect(rulesOf(run().findings, 'ROOT_OUT_OF_POLICY')).toEqual(['/handoff/x'])
  })

  it('レビュー資料は日数を超えたら知らせるだけで、消さない', () => {
    const { core, make, clock, run } = setup()
    const review = make('/projects/p/handoff/review-x', { kind: 'scratchpad', tags: ['review:artifact', 'project:p'] })
    clock.advance(14 * DAY - 10_000)
    expect(rulesOf(run().findings, 'REVIEW_STALE')).toEqual([])
    clock.advance(2 * DAY)
    expect(rulesOf(run().findings, 'REVIEW_STALE')).toEqual([review.path])
    expect(core.fetchNode(agent, { ref: review.id }).node).toMatchObject({ status: 'active', rev: review.rev })
  })

  it('タグ: 名前空間なし（quick-memo と許可したものは除く）。lifecycle:ephemeral は info', () => {
    const { make, settings, run } = setup()
    make('/a', { tags: ['multi-agent', 'topic:x'] })
    make('/b', { kind: 'task', tags: ['quick-memo', 'state:todo'] })
    make('/c', { kind: 'scratchpad', tags: ['review:artifact', 'lifecycle:ephemeral'] })
    let findings = run().findings
    expect(rulesOf(findings, 'TAG_UNNAMESPACED')).toEqual(['/a'])
    const eph = findings.filter((f) => f.rule === 'LIFECYCLE_MISMATCH')
    expect(eph).toHaveLength(1)
    expect(eph[0]).toMatchObject({ path: '/c', severity: 'info' })
    settings({ version: 1, bareTagsAllowed: ['multi-agent'] })
    findings = run().findings
    expect(rulesOf(findings, 'TAG_UNNAMESPACED')).toEqual([])
  })

  it('語彙の外のタグ: 語彙を書いたときだけ、既存ノードを 1 ノード 1 件で数える（名前空間なし・根・引退・マニュアルは除く）', () => {
    const { make, settings, run } = setup()
    make('/projects/p', { kind: 'project', tags: ['project:p'] })
    make('/projects/p/knowledge/a', { tags: ['project:p', 'type:howto', 'trait:multi-agent', 'colour:red', 'bare'] })
    make('/projects/p/knowledge/b', { tags: ['project:q', 'type:decision'] })
    make('/projects/p/knowledge/c', { tags: ['project:p', 'state:todo', 'type:decision'], kind: 'task' })
    make('/handoff/x', { tags: ['colour:blue'] })
    // 語彙が無いうちは見ない（既定は今と同じ）
    expect(rulesOf(run().findings, 'TAG_OUT_OF_VOCABULARY')).toEqual([])
    settings({
      version: 1,
      allowedRoots: ['projects'],
      tags: { namespaces: ['type', 'topic'], values: { type: ['decision', 'report'] }, deprecated: { 'trait:multi-agent': 'topic:multi-agent' } },
    })
    const findings = run().findings.filter((f) => f.rule === 'TAG_OUT_OF_VOCABULARY')
    expect(findings.map((f) => f.path)).toEqual(['/handoff/x', '/projects/p/knowledge/a', '/projects/p/knowledge/b'])
    const a = findings.find((f) => f.path === '/projects/p/knowledge/a')!
    expect(a).toMatchObject({ severity: 'info', project: 'p' })
    expect(a.message).toContain('type:howto')
    expect(a.message).toContain('trait:multi-agent')
    expect(a.message).toContain('colour:red')
    // 名前空間なしは TAG_UNNAMESPACED が持つので重ねない
    expect(a.message).not.toContain('bare')
    expect(a.fix).toContain('trait:multi-agent → topic:multi-agent')
    expect(findings.find((f) => f.path === '/projects/p/knowledge/b')!.fix).toContain('project:p を付ける')
    // 根の外は ROOT_OUT_OF_POLICY が持つので、/handoff/x は語彙（colour:）だけで出る
    expect(findings.find((f) => f.path === '/handoff/x')!.message).not.toContain('/handoff')
  })

  it('引退の理由タグと task の state: done で現役の task は正常として出さない', () => {
    const { make, retire, run } = setup()
    const noReason = make('/r/no-reason')
    retire(noReason.id, noReason.rev, [])
    make('/r/active-with-reason', { tags: ['lifecycle:done'] })
    make('/t/done', { kind: 'task', tags: ['state:done'] })
    make('/t/none', { kind: 'task' })
    make('/t/two', { kind: 'task', tags: ['state:todo', 'state:doing'] })
    make('/t/odd', { kind: 'task', tags: ['state:finished'] })
    const findings = run().findings
    expect(rulesOf(findings, 'LIFECYCLE_MISMATCH').sort()).toEqual(['/r/active-with-reason', '/r/no-reason'])
    expect(rulesOf(findings, 'TASK_STATE_MISMATCH').sort()).toEqual(['/t/none', '/t/odd', '/t/two'])
  })

  it('リンク: 無いパス・保管したノードは切れ、引退したノードは info（目次からと supersedes は除く）', () => {
    const { core, make, retire, run } = setup()
    const gone = make('/n/gone')
    const old = make('/n/old')
    make('/n/src', { body: '[x](/n/missing) [g](/n/gone) [o](/n/old)' })
    make('/projects/p')
    make('/projects/p/knowledge/index', { body: '[o](/n/old)' })
    core.archiveNode(human, { ref: gone.id, base_rev: gone.rev, reason: 'r' })
    retire(old.id, old.rev, ['lifecycle:obsolete'])
    const findings = run().findings
    expect(findings.filter((f) => f.rule === 'LINK_BROKEN').map((f) => f.message).sort()).toEqual([
      '/n/gone を指しているが、保管済み',
      '/n/missing を指しているが、そのパスにノードが無い',
    ])
    expect(findings.filter((f) => f.rule === 'LINK_TO_RETIRED').map((f) => [f.path, f.severity])).toEqual([['/n/src', 'info']])
  })

  it('秘密の形は種類だけを出し、値は応答に入れない', () => {
    const { repos, make, run } = setup()
    const node = make('/n/leak')
    const secret = 'AKIA' + 'ABCDEFGHIJKLMNOP'
    // 書き込みの検査（§32）より前に入ったものを再現するため、head を直接書く
    const head = repos.nodes.findById(node.id)!
    expect(repos.nodes.updateHead({ ...head, body: `key ${secret}` }, head.rev)).toBe(true)
    const report = run()
    const hit = report.findings.find((f) => f.rule === 'SECRET_SHAPED')!
    expect(hit).toMatchObject({ severity: 'error', path: '/n/leak' })
    expect(JSON.stringify(report)).not.toContain(secret)
    expect(JSON.stringify(report)).not.toContain('AKIA')
  })

  it('壊れた設定は error で出し、既定で点検を続ける。disabledRules は効く', () => {
    const { core, make, settings, clock, run } = setup()
    make('/a', { tags: ['bare'] })
    const s = settings({ version: 2 })
    let report = run()
    expect(report.settings.source).toBe('default')
    expect(report.findings[0]).toMatchObject({ rule: 'HEALTH_SETTINGS_INVALID', severity: 'error', node_id: s.id })
    expect(rulesOf(report.findings, 'TAG_UNNAMESPACED')).toEqual(['/a'])
    core.proposeMutation(human, { ref: s.id, base_rev: s.rev, reason: 'fix', tldr_unchanged_ack: true, ops: [{ op: 'replace_body', text: '```synapstor-health\n{"version":1,"disabledRules":["TAG_UNNAMESPACED"]}\n```\n' }] })
    clock.advance(1000)
    report = run()
    expect(report.findings.map((f) => f.rule)).not.toContain('HEALTH_SETTINGS_INVALID')
    expect(rulesOf(report.findings, 'TAG_UNNAMESPACED')).toEqual([])
  })

  it('プロジェクト・規則・重さで絞れ、counts は規則で絞る前の数', () => {
    const { make, run } = setup()
    make('/projects/a/knowledge/x', { tags: ['bare'] })
    make('/projects/b/knowledge/y', { tags: ['bare'] })
    const all = run()
    expect(all.projects).toEqual([
      { slug: 'a', count: 2 },
      { slug: 'b', count: 2 },
    ])
    const a = run({ project: 'a', rules: 'TAG_UNNAMESPACED' as never })
    expect(a.findings.map((f) => f.path)).toEqual(['/projects/a/knowledge/x'])
    expect(a.total).toBe(1)
    expect(a.counts.map((c) => [c.rule, c.count])).toEqual([
      ['PROJECT_NODE_MISSING', 1],
      ['TAG_UNNAMESPACED', 1],
    ])
    expect(run({ severity: 'warn' as never }).findings.every((f) => f.severity === 'warn')).toBe(true)
    const limited = run({ limit: 1 as never })
    expect(limited).toMatchObject({ total: 4, truncated: true })
    expect(limited.findings).toHaveLength(1)
  })

  it('読むだけ: 版も change_log も増えず、書き込みの直後は数秒だけ前の計算を使い回す', () => {
    const { core, repos, make, clock } = setup()
    make('/a', { tags: ['bare'] })
    const seq = repos.changeLog.latestSeq()
    expect(core.healthReport(agent).total).toBe(1)
    expect(repos.changeLog.latestSeq()).toBe(seq)
    make('/b', { tags: ['bare'] })
    // 書き込みが続いても毎回全件を数え直さない（計算は同期で MCP も待たせるため）
    expect(core.healthReport(agent).total).toBe(1)
    clock.advance(5001)
    expect(core.healthReport(agent).total).toBe(2)
  })

  it('同梱のマニュアルだけの KB では error・warn が 0 件（--fail-on warn が初期状態で落ちない）', () => {
    const { core, run } = setup()
    core.syncManual('sync')
    const r = run()
    expect(r.nodes).toBeGreaterThan(0)
    expect(r.findings.filter((f) => f.severity !== 'info')).toEqual([])
    expect(r.by_severity.error + r.by_severity.warn).toBe(0)
  })

  it('id で保管済みのノードを指すリンクは、同じパスに新しいノードがあっても切れている', () => {
    const { core, make, run } = setup()
    const old = make('/n/target')
    make('/n/by-id', { body: `[x](synapstor://node/${old.id})` })
    make('/n/by-path', { body: '[x](/n/target)' })
    core.archiveNode(human, { ref: old.id, base_rev: old.rev, reason: 'r' })
    make('/n/target')
    expect(run().findings.filter((f) => f.rule === 'LINK_BROKEN').map((f) => f.path)).toEqual(['/n/by-id'])
  })

  it('allowedRoots に書かなくても /ops と /manual は許し、下書きの設定は効かないと info で知らせる', () => {
    const { core, make, run } = setup()
    make('/handoff/x')
    const s = core.createNode(human, { path: '/ops/health', kind: 'spec', tldr: 's', status: 'draft', body: '```synapstor-health\n{"version":1,"allowedRoots":["projects"]}\n```\n' }).node
    let r = run()
    expect(r.settings.source).toBe('default')
    expect(r.findings.find((f) => f.rule === 'HEALTH_SETTINGS_INVALID')).toMatchObject({ severity: 'info', node_id: s.id })
    expect(r.findings.filter((f) => f.rule === 'ROOT_OUT_OF_POLICY')).toEqual([])
    core.proposeMutation(human, { ref: s.id, base_rev: s.rev, reason: 'on', status: 'active' })
    r = run()
    expect(r.settings.source).toBe('node')
    expect(r.findings.map((f) => f.rule)).not.toContain('HEALTH_SETTINGS_INVALID')
    expect(r.findings.filter((f) => f.rule === 'ROOT_OUT_OF_POLICY').map((f) => f.path)).toEqual(['/handoff/x'])
  })

  it('仕様の要件（§55）: レベルは spec タグ → project ノード → 設定の既定。off は何も出さない', () => {
    const { make, settings, run } = setup()
    const specBody = '## AUTH-1 ログイン\n\n```gherkin\nScenario: ok\n  Given a\n```\n\n- AUTH-2: ログアウト\n- AUTH-2: 重複\n'
    make('/projects/p')
    make('/projects/p/spec/off', { kind: 'spec', body: specBody })
    make('/projects/p/spec/light', { kind: 'spec', body: specBody.replace(/AUTH/g, 'LT'), tags: ['spec:light'] })
    make('/projects/p/spec/strict', { kind: 'spec', body: specBody.replace(/AUTH/g, 'ST'), tags: ['spec:strict'] })
    make('/projects/p/tasks/t', { kind: 'task', tags: ['state:todo', 'req:st-1'] })
    let report = run({ project: 'p' })
    expect(rulesOf(report.findings, 'SPEC_REQ_DUPLICATE').sort()).toEqual(['/projects/p/spec/light', '/projects/p/spec/strict'])
    expect(rulesOf(report.findings, 'SPEC_ACCEPTANCE_MISSING')).toEqual(['/projects/p/spec/strict'])
    const unlinked = report.findings.find((f) => f.rule === 'SPEC_REQ_UNLINKED')!
    expect(unlinked.path).toBe('/projects/p/spec/strict')
    expect(unlinked.message).toContain('ST-2')
    expect(unlinked.message).not.toContain('ST-1')

    // 既定を light にすると、タグの無い spec も重複を見る。別の spec と重なる ID も出す
    settings({ version: 1, spec: { defaultLevel: 'light' } })
    make('/projects/p/spec/other', { kind: 'spec', body: '- AUTH-1: 別の定義\n' })
    report = run({ project: 'p' })
    const dup = rulesOf(report.findings, 'SPEC_REQ_DUPLICATE')
    expect(dup).toContain('/projects/p/spec/off')
    expect(dup).toContain('/projects/p/spec/other')
  })

  it('仕様の書き込み時 warning（§55）: strict の spec に受け入れ条件の無い要件があれば知らせ、書き込みは通す', () => {
    const { core } = setup()
    core.createNode(human, { path: '/projects/q', kind: 'project', tldr: 'q', body: 'x', status: 'active', tags: ['spec:strict'] })
    const result = core.createNode(agent, { path: '/projects/q/spec/a', kind: 'spec', tldr: 'a', body: '- QA-1: 何か\n', tags: ['project:q'] })
    expect(result.outcome).toBe('applied')
    expect(result.warnings.map((w) => w.code)).toContain('SPEC_ACCEPTANCE_MISSING')
    const light = core.createNode(agent, { path: '/projects/q/spec/b', kind: 'spec', tldr: 'b', body: '- QA-2: 何か\n', tags: ['project:q', 'spec:light'] })
    expect(light.warnings.map((w) => w.code)).not.toContain('SPEC_ACCEPTANCE_MISSING')
  })

  it('spec・adr の構造（§56）: 記録の見出しは info、draft adr の滞留・承認待ちの多さは warn。memory と同梱マニュアルは見ない', () => {
    const { core, make, clock, settings, run } = setup()
    make('/projects/p')
    make('/projects/p/spec/log', { kind: 'spec', body: '# 仕様\n\n## 決定\n\nx\n\n## 経過\n\n- 承認待ち\n' })
    make('/projects/p/knowledge/mem', { body: '## 経過\n\nx\n' })
    make('/projects/p/adr/0001-old', { kind: 'adr', status: 'draft', body: '## 決定\n\nx\n' })
    clock.advance(31 * DAY)
    make('/projects/p/adr/0002-new', { kind: 'adr', status: 'draft', body: '## 決定\n\nx\n' })
    // 人が作った active な spec へのエージェントの変更は提案になる。11 件で目安（10）を超える
    for (let i = 0; i < 11; i++) {
      const n = make(`/projects/p/spec/s${i}`, { kind: 'spec' })
      expect(core.proposeMutation(agent, { ref: n.id, base_rev: n.rev, reason: 'r', ops: [{ op: 'append', text: 'y' }], tldr_unchanged_ack: true }).outcome).toBe('proposed')
    }
    core.syncManual('sync')
    let report = run({ project: 'p' })
    expect(rulesOf(report.findings, 'SPEC_ADR_LOG_HEADING')).toEqual(['/projects/p/spec/log'])
    expect(report.findings.find((f) => f.rule === 'SPEC_ADR_LOG_HEADING')).toMatchObject({ severity: 'info' })
    expect(rulesOf(report.findings, 'DRAFT_ADR_STALE')).toEqual(['/projects/p/adr/0001-old'])
    expect(report.findings.find((f) => f.rule === 'PENDING_PROPOSALS_HIGH')).toMatchObject({ severity: 'warn', path: '/projects/p', project: 'p' })
    expect(run().findings.filter((f) => f.rule === 'SPEC_ADR_LOG_HEADING' && f.path.startsWith('/manual/'))).toEqual([])

    // 設定で目安を変えられ、disabledRules で止められる
    settings({ version: 1, docStructure: { pendingProposalsMax: 20, draftAdrStaleDays: 60 }, disabledRules: ['SPEC_ADR_LOG_HEADING'] })
    report = run({ project: 'p' })
    expect(rulesOf(report.findings, 'PENDING_PROPOSALS_HIGH')).toEqual([])
    expect(rulesOf(report.findings, 'DRAFT_ADR_STALE')).toEqual([])
    expect(rulesOf(report.findings, 'SPEC_ADR_LOG_HEADING')).toEqual([])
  })

  it('spec・adr の書き込み時 warning（§56）: 記録の見出しの追記・保護した節の消失・大きな縮み・draft adr の積み上がり。書き込みは通す', () => {
    const { core } = setup()
    const body = `# 仕様\n\n## 決定\n\n${'a'.repeat(2500)}\n\n## 不変制約・却下済み案\n\n- 却下: X\n`
    const created = core.createNode(agent, { path: '/projects/r/spec/a', kind: 'spec', tldr: 'a', body, tags: ['project:r'] })
    expect(created.warnings.map((w) => w.code)).toEqual([])
    const appended = core.proposeMutation(agent, { ref: created.node.id, base_rev: created.node.rev, reason: 'r', ops: [{ op: 'append', text: '## 経過\n\n- PR 待ち\n' }], tldr_unchanged_ack: true })
    expect(appended.outcome).toBe('applied')
    expect(appended.warnings.map((w) => w.code)).toEqual(['SPEC_ADR_LOG_HEADING'])
    // 既にある記録の見出しを別件で触っても繰り返さない
    const again = core.proposeMutation(agent, { ref: created.node.id, base_rev: appended.node.rev, reason: 'r', ops: [{ op: 'append', text: '- 済み\n' }], tldr_unchanged_ack: true })
    expect(again.warnings.map((w) => w.code)).toEqual([])
    const shrunk = core.proposeMutation(agent, { ref: created.node.id, base_rev: again.node.rev, reason: 'r', ops: [{ op: 'replace_body', text: '# 仕様\n\n## 決定\n\n短く\n' }], tldr: 'short' })
    expect(shrunk.warnings.map((w) => w.code).sort()).toEqual(['LARGE_BODY_SHRINK', 'PROTECTED_SECTION_DROPPED'])

    for (let i = 0; i < 5; i++) core.createNode(agent, { path: `/projects/r/adr/000${i}-x`, kind: 'adr', tldr: 'x', body: '## 決定\n\nx\n', tags: ['project:r'] })
    const sixth = core.createNode(agent, { path: '/projects/r/adr/0005-x', kind: 'adr', tldr: 'x', body: '## 決定\n\nx\n', tags: ['project:r'] })
    expect(sixth.outcome).toBe('applied')
    expect(sixth.warnings.map((w) => w.code)).toEqual(['DRAFT_ADR_BACKLOG_HIGH'])
  })

  it('3,000 件でも 1 回の点検が 2 秒に収まり、書き込みの後は変わったノードだけを読み直す', () => {
    const { core, make, clock } = setup()
    for (let p = 0; p < 30; p++) {
      make(`/projects/p${p}`)
      make(`/projects/p${p}/knowledge/index`, { body: Array.from({ length: 50 }, (_, i) => `- [n${i}](/projects/p${p}/knowledge/n${i})`).join('\n') })
      for (let i = 0; i < 98; i++) make(`/projects/p${p}/knowledge/n${i}`, { tags: [`project:p${p}`, 'topic:x'], body: `# n${i}\n\n${'本文 '.repeat(200)}\n[next](/projects/p${p}/knowledge/n${i + 1})` })
    }
    const started = performance.now()
    const report = core.healthReport(agent)
    const elapsed = performance.now() - started
    expect(report.nodes).toBe(3000)
    expect(elapsed).toBeLessThan(2000)
    // 1 件書いた後は変わったノードの本文だけを読む（全件の本文と秘密の形の検査をやり直さない）
    make('/projects/p0/knowledge/extra', { tags: ['project:p0'] })
    clock.advance(6000)
    const again = performance.now()
    expect(core.healthReport(agent).nodes).toBe(3001)
    const incremental = performance.now() - again
    expect(incremental).toBeLessThan(elapsed)
  }, 60_000)
})
