import { isSynapstorError, parseActor, type Principal, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories, type SqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * 承認時の自動マージ（decisions §33、adr 0021）の契約。
 * 土台が古くても重ならなければ merged + 新しい版 M、重なれば今までどおり conflicted で head は動かない。
 */

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

const BODY = ['# 認証', '', '## 流れ', '', 'PKCE を必須にする。', '', '## 保存', '', 'トークンは暗号化する。', '', '## 期限', '', '1 時間で切れる。', ''].join('\n')

function setup(humanName?: string) {
  const clock = new ManualClock(new Date('2026-11-20T10:00:00.000Z'))
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: false, ...(humanName ? { humanName } : {}) })
  return { core, repos, clock }
}

function catchError(fn: () => unknown): SynapstorError {
  try {
    fn()
  } catch (error) {
    if (isSynapstorError(error)) return error
    throw error
  }
  throw new Error('expected SynapstorError')
}

/** 人の spec（r1）に、エージェントの提案（r2、土台 r1）を出し、人が直接 r3 を書く。 */
function staleProposal(
  options: {
    proposal?: Record<string, unknown>
    direct?: Record<string, unknown>
    who?: { human: Principal; agent: Principal }
  } = {},
) {
  const ctx = setup(options.who ? 'alice' : undefined)
  const h = options.who?.human ?? human
  const a = options.who?.agent ?? agent
  const spec = ctx.core.createNode(h, { path: '/spec/auth', kind: 'spec', tldr: '認証の方針', title: '認証', tags: ['domain:auth'], body: BODY })
  const proposal = ctx.core.proposeMutation(a, {
    ref: spec.node.id,
    base_rev: 1,
    reason: '流れを直す',
    ops: [{ op: 'replace_body', text: BODY.replace('PKCE を必須にする。', 'PKCE（S256）を必須にする。') }],
    tldr_unchanged_ack: true,
    ...options.proposal,
  })
  expect(proposal.outcome).toBe('proposed')
  const direct = ctx.core.proposeMutation(h, {
    ref: spec.node.id,
    base_rev: 1,
    reason: '期限を直す',
    ops: [{ op: 'replace_body', text: BODY.replace('1 時間で切れる。', '30 分で切れる。') }],
    tldr_unchanged_ack: true,
    ...options.direct,
  })
  expect(direct.outcome).toBe('applied')
  expect(direct.node.rev).toBe(3)
  return { ...ctx, h, a, nodeId: spec.node.id, proposalId: proposal.revision.id, headRevisionId: direct.revision.id }
}

/** change_log の最後の行。payload は一覧の型に出ないので、ここでは表から直接読む（テストだけ）。 */
function lastChange(repos: SqliteRepositories) {
  const row = repos.db.prepare('SELECT kind, node_id, revision_id, payload FROM change_log ORDER BY seq DESC LIMIT 1').get() as {
    kind: string
    node_id: string
    revision_id: string | null
    payload: string | null
  }
  return { ...row, payload: row.payload === null ? null : (JSON.parse(row.payload) as Record<string, unknown>) }
}

function reviewsOf(repos: SqliteRepositories, revisionId: string) {
  return repos.db.prepare('SELECT outcome, result_revision_id FROM reviews WHERE revision_id = ?').all(revisionId)
}

describe('承認時の自動マージ', () => {
  it('重ならなければ提案は merged、新しい版 M が head の上に積まれる', () => {
    const { core, repos, nodeId, proposalId, headRevisionId } = staleProposal()

    const preview = core.mergePreview(human, proposalId)
    expect(preview).toMatchObject({ stale: true, mergeable: true, unchanged: false, base_rev: 1, head_rev: 3, conflicts: [] })
    // head → マージ後なので、提案の変更だけが見え、人の直接編集（30 分）は差分に出ない
    expect(preview.merged_diff).toContain('+PKCE（S256）を必須にする。')
    expect(preview.merged_diff).not.toContain('-1 時間で切れる。')

    const review = core.reviewProposal(human, proposalId, 'approve', { head_rev: 3 })
    expect(review.outcome).toBe('merged')
    expect(review.revision.state).toBe('merged')
    expect(review.node.rev).toBe(4)
    expect(review.merged_revision?.rev).toBe(4)

    const p = repos.revisions.findById(proposalId)!
    expect(p.state).toBe('merged')
    const m = repos.revisions.findByRev(nodeId, 4)!
    expect(m).toMatchObject({ state: 'applied', parent_revision_id: headRevisionId, author: agent.actor, source: 'mcp' })
    expect(m.message).toBe('auto-merge r2 onto r3 (base r1): 流れを直す')
    expect(m.body).toContain('PKCE（S256）を必須にする。')
    expect(m.body).toContain('30 分で切れる。')

    const node = repos.nodes.findById(nodeId)!
    expect(node).toMatchObject({ rev: 4, head_revision_id: m.id, author: agent.actor })
    expect(node.body).toBe(m.body)

    expect(reviewsOf(repos, proposalId)).toEqual([{ outcome: 'merged', result_revision_id: m.id }])
    const change = lastChange(repos)
    expect(change).toMatchObject({ kind: 'approved', revision_id: m.id, node_id: nodeId })
    expect(change.payload).toMatchObject({ merged: true, proposal_revision_id: proposalId, proposal_rev: 2, base_rev: 1, head_rev: 3 })

    // 承認待ちから外れ、「マージ済み」で引ける（マージ先の rev 付き）
    expect(core.listProposals(human).items).toHaveLength(0)
    const merged = core.listProposals(human, { state: 'merged' }).items
    expect(merged.map((item) => [item.revision.id, item.merged_rev])).toEqual([[proposalId, 4]])
    // 版の一覧（REST・MCP 共通）で merged が読める
    expect(core.listRevisions(human, { ref: nodeId }).items.map((r) => `${r.rev}:${r.state}`)).toEqual(['4:applied', '3:applied', '2:merged', '1:applied'])
  })

  it('本文が重なれば conflicted、head は変わらない', () => {
    const { core, repos, nodeId, proposalId } = staleProposal({
      direct: { ops: [{ op: 'replace_body', text: BODY.replace('PKCE を必須にする。', 'PKCE を推奨する。') }] },
    })
    const preview = core.mergePreview(human, proposalId)
    expect(preview.mergeable).toBe(false)
    expect(preview.conflicts).toEqual([expect.objectContaining({ field: 'body', reason: 'overlap', base_from: 5 })])

    const review = core.reviewProposal(human, proposalId, 'approve', { head_rev: 3 })
    expect(review.outcome).toBe('conflicted')
    expect(review.merged_revision).toBeUndefined()
    expect(repos.nodes.findById(nodeId)!.rev).toBe(3)
    expect(repos.revisions.findById(proposalId)!.state).toBe('conflicted')
    expect(repos.revisions.nextRev(nodeId)).toBe(4)
    expect(reviewsOf(repos, proposalId)).toEqual([{ outcome: 'conflicted', result_revision_id: null }])
    expect(lastChange(repos)).toMatchObject({ kind: 'conflicted', revision_id: proposalId })
  })

  it('tldr: 提案が ack なら head の tldr、両側が別の tldr なら衝突', () => {
    const acked = staleProposal({ direct: { tldr: '認証の方針（期限つき）', tldr_unchanged_ack: undefined } })
    expect(acked.core.reviewProposal(human, acked.proposalId, 'approve').outcome).toBe('merged')
    expect(acked.repos.nodes.findById(acked.nodeId)!.tldr).toBe('認証の方針（期限つき）')

    const warned = staleProposal({ direct: { tldr: '認証の方針（期限つき）', tldr_unchanged_ack: undefined } })
    expect(warned.core.mergePreview(human, warned.proposalId).warnings.some((w) => w.includes('tldr'))).toBe(true)

    const both = staleProposal({
      proposal: { tldr: 'S256 の PKCE', tldr_unchanged_ack: undefined },
      direct: { tldr: '認証の方針（期限つき）', tldr_unchanged_ack: undefined },
    })
    expect(both.core.mergePreview(human, both.proposalId).conflicts.map((c) => c.field)).toEqual(['tldr'])
    expect(both.core.reviewProposal(human, both.proposalId, 'approve').outcome).toBe('conflicted')
  })

  it('tags・title を両側が別の値に変えたら衝突。片側だけなら採る', () => {
    const tags = staleProposal({ proposal: { tags: ['domain:auth', 'area:oauth'] }, direct: { tags: ['domain:security'] } })
    expect(tags.core.reviewProposal(human, tags.proposalId, 'approve').outcome).toBe('conflicted')

    const title = staleProposal({ proposal: { title: '認証の流れ' }, direct: { title: '認証と認可' } })
    expect(title.core.reviewProposal(human, title.proposalId, 'approve').outcome).toBe('conflicted')

    const one = staleProposal({ proposal: { tags: ['domain:auth', 'area:oauth'] }, direct: { title: '認証と認可' } })
    expect(one.core.reviewProposal(human, one.proposalId, 'approve').outcome).toBe('merged')
    expect(one.repos.nodes.findById(one.nodeId)).toMatchObject({ tags: ['domain:auth', 'area:oauth'], title: '認証と認可' })
  })

  it('head 側で protected・status が変わったら衝突', () => {
    const ctx = setup()
    const spec = ctx.core.createNode(human, { path: '/spec/p', kind: 'spec', tldr: 't', body: BODY })
    const proposal = ctx.core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: 'r', title: '題' })
    ctx.core.setProtected(human, spec.node.id, { base_rev: 1, protected: true })
    expect(ctx.core.mergePreview(human, proposal.revision.id).conflicts.map((c) => c.field)).toEqual(['protected'])
    expect(ctx.core.reviewProposal(human, proposal.revision.id, 'approve').outcome).toBe('conflicted')
    expect(ctx.repos.nodes.findById(spec.node.id)!.rev).toBe(3)

    const status = staleProposal({ direct: { status: 'deprecated', tags: ['domain:auth', 'lifecycle:obsolete'] } })
    expect(status.core.mergePreview(human, status.proposalId).conflicts.map((c) => c.field)).toEqual(['status'])
    expect(status.core.reviewProposal(human, status.proposalId, 'approve').outcome).toBe('conflicted')
    expect(status.repos.nodes.findById(status.nodeId)!.status).toBe('deprecated')
  })

  it('path がどちらかで変わったら衝突（移動はマージしない）', () => {
    const headMoved = staleProposal({ direct: { ops: [{ op: 'move', new_path: '/spec/authn' }], tldr_unchanged_ack: undefined } })
    expect(headMoved.core.reviewProposal(human, headMoved.proposalId, 'approve').outcome).toBe('conflicted')
    expect(headMoved.repos.nodes.findById(headMoved.nodeId)!.path).toBe('/spec/authn')

    const proposalMoved = staleProposal({ proposal: { ops: [{ op: 'move', new_path: '/spec/authn' }], tldr_unchanged_ack: undefined } })
    expect(proposalMoved.core.mergePreview(human, proposalMoved.proposalId).conflicts.map((c) => c.field)).toEqual(['path'])
    expect(proposalMoved.core.reviewProposal(human, proposalMoved.proposalId, 'approve').outcome).toBe('conflicted')
    expect(proposalMoved.repos.nodes.findById(proposalMoved.nodeId)!.path).toBe('/spec/auth')
  })

  it('head_rev が今の head と違えば 409、提案は proposed のまま', () => {
    const { core, repos, nodeId, proposalId } = staleProposal()
    const error = catchError(() => core.reviewProposal(human, proposalId, 'approve', { head_rev: 1 }))
    expect(error.code).toBe('REVISION_CONFLICT')
    expect(error.extra.conflict).toMatchObject({ head_rev: 3 })
    expect(repos.revisions.findById(proposalId)!.state).toBe('proposed')
    expect(reviewsOf(repos, proposalId)).toEqual([])
    expect(repos.nodes.findById(nodeId)!.rev).toBe(3)
    // 却下は head が進んでいても通す（中身を反映しないため）
    expect(core.reviewProposal(human, proposalId, 'reject', { head_rev: 1 }).outcome).toBe('rejected')
  })

  it('マージの結果が検査に通らなければ conflicted', () => {
    // 片方ずつは本文の上限（256 KiB）に収まるが、合わせると越える
    const big = 'x'.repeat(140 * 1024)
    const { core, repos, nodeId, proposalId } = staleProposal({
      proposal: { ops: [{ op: 'replace_body', text: BODY.replace('PKCE を必須にする。', big) }] },
      direct: { ops: [{ op: 'replace_body', text: BODY.replace('1 時間で切れる。', big) }] },
    })
    const preview = core.mergePreview(human, proposalId)
    expect(preview.mergeable).toBe(false)
    expect(preview.conflicts).toEqual([expect.objectContaining({ field: 'validation', reason: 'invalid' })])
    expect(core.reviewProposal(human, proposalId, 'approve').outcome).toBe('conflicted')
    expect(repos.nodes.findById(nodeId)!.rev).toBe(3)
  })

  it('提案の中身が既に head と同じなら、版を積まずに merged（結果は今の head）', () => {
    const same = BODY.replace('PKCE を必須にする。', 'PKCE（S256）を必須にする。')
    const { core, repos, nodeId, proposalId, headRevisionId } = staleProposal({ direct: { ops: [{ op: 'replace_body', text: same }] } })
    expect(core.mergePreview(human, proposalId)).toMatchObject({ mergeable: true, unchanged: true, merged_diff: expect.not.stringContaining('+PKCE') })
    const review = core.reviewProposal(human, proposalId, 'approve', { head_rev: 3 })
    expect(review.outcome).toBe('merged')
    expect(review.merged_revision?.id).toBe(headRevisionId)
    expect(repos.nodes.findById(nodeId)!.rev).toBe(3)
    expect(repos.revisions.nextRev(nodeId)).toBe(4)
    // 版を積まないので結果の版は記録しない（今の head を「承認済みの中身」にしない）
    expect(reviewsOf(repos, proposalId)).toEqual([{ outcome: 'merged', result_revision_id: null }])
    expect(lastChange(repos)).toMatchObject({ kind: 'approved', revision_id: headRevisionId, payload: expect.objectContaining({ merged: true, unchanged: true }) })
  })

  it('同じ土台から出た 2 件の提案を続けて承認できる（1 件目は fast、2 件目はマージ）', () => {
    const { core, repos } = setup()
    const spec = core.createNode(human, { path: '/spec/two', kind: 'spec', tldr: 't', body: BODY })
    const first = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: '一つ目', ops: [{ op: 'replace_body', text: BODY.replace('PKCE を必須にする。', 'A') }], tldr_unchanged_ack: true })
    const second = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: '二つ目', ops: [{ op: 'replace_body', text: BODY.replace('1 時間で切れる。', 'B') }], tldr_unchanged_ack: true })
    expect(core.reviewProposal(human, first.revision.id, 'approve').outcome).toBe('applied')
    expect(core.listProposals(human).items[0]?.stale).toBe(true)
    const preview = core.mergePreview(human, second.revision.id)
    expect(preview.head_rev).toBe(2)
    const review = core.reviewProposal(human, second.revision.id, 'approve', { head_rev: preview.head_rev })
    expect(review.outcome).toBe('merged')
    const node = repos.nodes.findById(spec.node.id)!
    expect(node.rev).toBe(4)
    expect(node.body).toBe(BODY.replace('PKCE を必須にする。', 'A').replace('1 時間で切れる。', 'B'))
    expect(repos.revisions.findByRev(spec.node.id, 4)!.message).toBe('auto-merge r3 onto r2 (base r1): 二つ目')
  })

  describe('出所の注意書き（Provenance Notice、decisions §30）', () => {
    const alice: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
    const aliceClaude: Principal = parseActor('agent:alice.claude-code.mac', { sponsor: 'human:alice' })
    const bobClaude: Principal = parseActor('agent:bob.claude-code.mac', { sponsor: 'human:bob' })
    const carolClaude: Principal = parseActor('agent:carol.claude-code.mac', { sponsor: 'human:carol' })
    const NOTICE = /^unreviewed note by another member's agent/

    /** Bob のエージェントの memory（r1）に、Alice のエージェントが提案（r2）し、Bob のエージェントが直接 r3 を書く。 */
    function unreviewedHead(direct: string) {
      const ctx = setup('alice')
      const memo = ctx.core.createNode(bobClaude, { path: '/memory/finding', kind: 'memory', tldr: '調査メモ', body: BODY, status: 'active' })
      const proposal = ctx.core.proposeMutation(aliceClaude, {
        ref: memo.node.id,
        base_rev: 1,
        reason: '流れを直す',
        ops: [{ op: 'replace_body', text: BODY.replace('PKCE を必須にする。', 'PKCE（S256）を必須にする。') }],
        tldr_unchanged_ack: true,
      })
      expect(proposal.outcome).toBe('proposed')
      const head = ctx.core.proposeMutation(bobClaude, { ref: memo.node.id, base_rev: 1, reason: '直接', ops: [{ op: 'replace_body', text: direct }], tldr_unchanged_ack: true })
      expect(head.outcome).toBe('applied')
      return { ...ctx, nodeId: memo.node.id, proposalId: proposal.revision.id }
    }

    it('マージ先の head が人の版なら、M は注意書きなし', () => {
      const { core, repos, nodeId, proposalId } = staleProposal({ who: { human: alice, agent: aliceClaude } })
      expect(core.reviewProposal(alice, proposalId, 'approve').outcome).toBe('merged')
      const head = repos.nodes.findById(nodeId)!
      expect(head.author).toBe(aliceClaude.actor)
      expect(repos.revisions.hasReview(head.head_revision_id)).toBe(true)
      expect(core.fetchNode(bobClaude, { ref: nodeId }).provenance_notice).toBeUndefined()
    })

    it('マージ先の head が未審査の別メンバーのエージェントの版なら、M にも注意書きを付けたまま', () => {
      const { core, repos, nodeId, proposalId } = unreviewedHead(BODY.replace('1 時間で切れる。', '30 分で切れる。'))
      expect(core.fetchNode(carolClaude, { ref: nodeId }).provenance_notice).toMatch(NOTICE)
      expect(core.reviewProposal(alice, proposalId, 'approve').outcome).toBe('merged')
      const head = repos.nodes.findById(nodeId)!
      expect(head.rev).toBe(4)
      expect(head.author).toBe(aliceClaude.actor)
      // M は Bob のエージェントの未審査の変更（30 分）も含むので、レビュー済みにしない
      expect(head.body).toContain('30 分で切れる。')
      expect(core.fetchNode(carolClaude, { ref: nodeId }).provenance_notice).toMatch(NOTICE)
    })

    it('中身が既に head と同じで版を積まないとき、未審査の head をレビュー済みにしない', () => {
      const { core, repos, nodeId, proposalId } = unreviewedHead(BODY.replace('PKCE を必須にする。', 'PKCE（S256）を必須にする。'))
      expect(core.reviewProposal(alice, proposalId, 'approve').outcome).toBe('merged')
      const head = repos.nodes.findById(nodeId)!
      expect(head.rev).toBe(3)
      expect(reviewsOf(repos, proposalId)).toEqual([{ outcome: 'merged', result_revision_id: null }])
      expect(repos.revisions.hasReview(head.head_revision_id)).toBe(false)
      expect(core.fetchNode(aliceClaude, { ref: nodeId }).provenance_notice).toMatch(NOTICE)
      expect(core.fetchNode(carolClaude, { ref: nodeId }).provenance_notice).toMatch(NOTICE)
    })
  })
})
