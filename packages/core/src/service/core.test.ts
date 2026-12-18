import { isSynapstorError, parseActor, type SynapstorError } from '@synapstor/shared'
import { createTwoFilesPatch } from '@synapstor/markdown-core'
import { beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { z as z3 } from 'zod/v3'
import { openSqliteRepositories, type SqliteRepositories } from '../db/sqlite-repositories.js'
import { definePlugin, type SynapstorPlugin } from '../plugins/host.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'
import type { RateLimitOptions } from './rate-limit.js'

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')
const otherAgent = parseActor('agent:gemini-cli')

function setup(options: { rateLimit?: RateLimitOptions | false; plugins?: SynapstorPlugin[]; projectAutoCreate?: boolean } = {}) {
  const clock = new ManualClock()
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: options.rateLimit ?? false, plugins: options.plugins, projectAutoCreate: options.projectAutoCreate })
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

function changeCount(repos: SqliteRepositories): number {
  return repos.changeLog.latestSeq()
}

const SPEC_BODY = '# 認証\n\n## 流れ\n\nPKCE を必須にする。\n\n## トークン\n\nAES-256-GCM で暗号化して保存する。\n'

describe('楽観ロック', () => {
  it('古い base_rev は REVISION_CONFLICT（head の rev・作者・tldr と diff 付き）', () => {
    const { core } = setup()
    const created = core.createNode(human, { path: '/architecture/auth', kind: 'spec', tldr: '認証の方針', body: SPEC_BODY })
    const id = created.node.id
    const first = core.proposeMutation(human, {
      ref: id,
      base_rev: 1,
      reason: 'state を追記',
      ops: [{ op: 'append', section: '流れ', text: 'state は 1 回で消費する。' }],
      tldr: '認証の方針（PKCE と state）',
    })
    expect(first.outcome).toBe('applied')
    expect(first.node.rev).toBe(2)

    const error = catchError(() =>
      core.proposeMutation(human, { ref: id, base_rev: 1, reason: '別の変更', tags: ['domain:auth'] }),
    )
    expect(error.code).toBe('REVISION_CONFLICT')
    expect(error.extra.conflict).toMatchObject({ base_rev: 1, head_rev: 2, head_revision_id: first.node.head_revision_id })
    expect(error.extra.conflict?.diff_base_to_head).toContain('+state は 1 回で消費する。')
    expect(error.message).toContain('human:synaps')
    expect(error.hint).toContain('認証の方針（PKCE と state）')
    expect(error.hint).toContain('base_rev=2')
  })

  it('diff は 2,000 字で切る', () => {
    const { core } = setup()
    const created = core.createNode(human, { path: '/big', kind: 'spec', tldr: '大きい', body: 'a\n' })
    core.proposeMutation(human, {
      ref: created.node.id,
      base_rev: 1,
      reason: '大量追記',
      ops: [{ op: 'replace_body', text: Array.from({ length: 500 }, (_, i) => `行 ${i} の内容です`).join('\n') }],
      tldr: '大きくなった',
    })
    const error = catchError(() => core.proposeMutation(human, { ref: created.node.id, base_rev: 1, reason: 'x', title: 't' }))
    const diff = error.extra.conflict?.diff_base_to_head ?? ''
    expect(Array.from(diff).length).toBeLessThanOrEqual(2000)
    expect(diff).toContain('(truncated)')
  })
})

describe('冪等性', () => {
  it('同じ key の再送は最初の結果を返し、版を増やさない', () => {
    const { core, repos } = setup()
    const input = { path: '/memory/notes', kind: 'memory', tldr: '覚え書き', body: 'x', idempotency_key: 'k-1' }
    const first = core.createNode(agent, input)
    const seq = changeCount(repos)
    const again = core.createNode(agent, input)
    expect(again.replayed).toBe(true)
    expect(again.node.id).toBe(first.node.id)
    expect(again.revision.id).toBe(first.revision.id)
    expect(changeCount(repos)).toBe(seq)

    const mutation = { ref: first.node.id, base_rev: 1, reason: '追記', ops: [{ op: 'append' as const, text: 'y' }], tldr: '覚え書き 2', idempotency_key: 'k-2' }
    const m1 = core.proposeMutation(agent, mutation)
    const m2 = core.proposeMutation(agent, mutation)
    expect(m2.replayed).toBe(true)
    expect(m2.revision.rev).toBe(m1.revision.rev)
    expect(repos.revisions.list(first.node.id, { limit: 10 }).items).toHaveLength(2)
  })

  it('同じ key で中身が違えば VALIDATION_FAILED', () => {
    const { core } = setup()
    core.createNode(agent, { path: '/a', kind: 'memory', tldr: 't', body: 'x', idempotency_key: 'same' })
    const error = catchError(() => core.createNode(agent, { path: '/b', kind: 'memory', tldr: 't', body: 'x', idempotency_key: 'same' }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.extra.issues?.[0]?.path).toBe('idempotency_key')
  })

  it('key は actor ごと（別の actor の同じ key は別物）', () => {
    const { core } = setup()
    const a = core.createNode(agent, { path: '/a', kind: 'memory', tldr: 't', body: 'x', idempotency_key: 'k' })
    const b = core.createNode(otherAgent, { path: '/b', kind: 'memory', tldr: 't', body: 'x', idempotency_key: 'k' })
    expect(b.replayed).toBe(false)
    expect(b.node.id).not.toBe(a.node.id)
  })
})

describe('TLDR_STALE', () => {
  let core: SynapstorCore
  let id: string
  beforeEach(() => {
    ;({ core } = setup())
    id = core.createNode(agent, {
      path: '/memory/m',
      kind: 'memory',
      tldr: '元の要約',
      body: `# 見出し\n\n${'本文の行です。\n'.repeat(40)}`,
    }).node.id
  })

  it('本文を変えて tldr が無ければ止める', () => {
    const error = catchError(() => core.proposeMutation(agent, { ref: id, base_rev: 1, reason: 'r', ops: [{ op: 'append', text: '追記' }] }))
    expect(error.code).toBe('TLDR_STALE')
    expect(error.hint).toContain('tldr_unchanged_ack')
  })

  it('tldr_unchanged_ack なら据え置ける', () => {
    const result = core.proposeMutation(agent, { ref: id, base_rev: 1, reason: 'r', ops: [{ op: 'append', text: '追記' }], tldr_unchanged_ack: true })
    expect(result.node.tldr).toBe('元の要約')
  })

  it('小さな変更なら同じ tldr でも通る', () => {
    const result = core.proposeMutation(agent, { ref: id, base_rev: 1, reason: 'r', ops: [{ op: 'append', text: '一行' }], tldr: '元の要約' })
    expect(result.outcome).toBe('applied')
  })

  it('大きな変更で同じ tldr なら止める', () => {
    const error = catchError(() =>
      core.proposeMutation(agent, { ref: id, base_rev: 1, reason: 'r', ops: [{ op: 'replace_body', text: '# 見出し\n\n全部書き換えた。\n' }], tldr: '元の要約' }),
    )
    expect(error.code).toBe('TLDR_STALE')
  })

  it('見出しが変われば小さくても大きな変更とみなす', () => {
    const error = catchError(() =>
      core.proposeMutation(agent, { ref: id, base_rev: 1, reason: 'r', ops: [{ op: 'append', text: '## 新しい節' }], tldr: '元の要約' }),
    )
    expect(error.code).toBe('TLDR_STALE')
  })

  it('メタデータだけの変更では tldr は要らない', () => {
    const result = core.proposeMutation(agent, { ref: id, base_rev: 1, reason: 'r', tags: ['topic:x'] })
    expect(result.node.tags).toEqual(['topic:x'])
  })
})

describe('ガバナンス', () => {
  it('人が作った spec へのエージェントの変更は提案になり、head は変わらない', () => {
    const { core, repos } = setup()
    const spec = core.createNode(human, { path: '/spec/auth', kind: 'spec', tldr: '認証', body: SPEC_BODY, status: 'active' })
    const proposal = core.proposeMutation(agent, {
      ref: spec.node.id,
      base_rev: 1,
      reason: 'トークンの寿命を追記',
      ops: [{ op: 'append', section: 'トークン', text: '寿命は 1 時間。' }],
      tldr: '認証（トークン寿命つき）',
    })
    expect(proposal.outcome).toBe('proposed')
    expect(proposal.revision.state).toBe('proposed')
    expect(proposal.revision.rev).toBe(2)
    expect(proposal.node.rev).toBe(1)
    expect(proposal.governance.reason).toContain('human')
    const head = repos.nodes.findById(spec.node.id)!
    expect(head.rev).toBe(1)
    expect(head.body).toBe(SPEC_BODY)
    expect(repos.changeLog.listRecent(1)[0]?.kind).toBe('proposed')
  })

  it('人の変更はそのまま反映、承認で head が提案の版へ進む', () => {
    const { core, repos } = setup()
    const spec = core.createNode(human, { path: '/spec/auth', kind: 'spec', tldr: '認証', body: SPEC_BODY })
    const proposal = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: 'タグ', tags: ['domain:auth'] })
    const pending = core.listProposals(human)
    expect(pending.items).toHaveLength(1)
    expect(pending.items[0]).toMatchObject({ base_rev: 1, stale: false })

    const review = core.reviewProposal(human, proposal.revision.id, 'approve', { comment: 'OK' })
    expect(review.outcome).toBe('applied')
    expect(review.node.rev).toBe(2)
    expect(review.node.tags).toEqual(['domain:auth'])
    expect(review.node.author).toBe('agent:claude-code')
    expect(repos.revisions.findById(proposal.revision.id)?.state).toBe('applied')
    expect(core.listProposals(human).items).toHaveLength(0)
    expect(repos.changeLog.listRecent(1)[0]?.kind).toBe('approved')
  })

  it('「承認済み」には承認した提案だけが出て、直接の書き込みは混ざらない', () => {
    const { core } = setup()
    const spec = core.createNode(human, { path: '/spec/auth', kind: 'spec', tldr: '認証', body: SPEC_BODY })
    const proposal = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: 'タグ', tags: ['domain:auth'] })
    core.reviewProposal(human, proposal.revision.id, 'approve')
    // 承認のあとに直接の書き込みが続いても、承認した提案は一覧に残る
    for (let i = 0; i < 3; i++) {
      core.createNode(agent, { path: `/notes/n${i}`, kind: 'memory', tldr: `メモ ${i}`, body: '# メモ\n' })
    }
    core.proposeMutation(human, { ref: spec.node.id, base_rev: 2, reason: '人の直接編集', title: '認証の方針' })

    const applied = core.listProposals(human, { state: 'applied', limit: 2 })
    expect(applied.items.map((item) => item.revision.id)).toEqual([proposal.revision.id])
    expect(applied.next_cursor).toBeNull()
  })

  it('pending_total は 1 ページの上限を超えても承認待ちの総数を返す', () => {
    const { core } = setup()
    const spec = core.createNode(human, { path: '/spec/auth', kind: 'spec', tldr: '認証', body: SPEC_BODY })
    const other = core.createNode(human, { path: '/spec/other', kind: 'spec', tldr: '別', body: SPEC_BODY })
    for (let i = 0; i < 3; i++) core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: `タグ ${i}`, tags: [`n:${i}`] })
    core.proposeMutation(otherAgent, { ref: other.node.id, base_rev: 1, reason: 'タグ', tags: ['n:x'] })

    const page = core.listProposals(human, { limit: 1 })
    expect(page.items).toHaveLength(1)
    expect(page.pending_total).toBe(4)
    expect(core.listProposals(human, { node_id: spec.node.id, limit: 1 }).pending_total).toBe(3)
    expect(core.listProposals(human, { author: 'agent:gemini-cli' }).pending_total).toBe(1)
    // 承認済みの一覧を見ていても、承認待ちの総数は変わらない
    expect(core.listProposals(human, { state: 'applied' }).pending_total).toBe(4)
  })

  it('土台が head でなく、head と重なる提案を承認すると conflicted、head は変わらない', () => {
    const { core, repos } = setup()
    const spec = core.createNode(human, { path: '/spec/auth', kind: 'spec', tldr: '認証', body: SPEC_BODY })
    // 題を両側が別の値に変える（重ならなければ承認時にマージされる。decisions §33、auto-merge.test.ts）
    const proposal = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: 'タグと題', tags: ['domain:auth'], title: '認証の流れ' })
    const direct = core.proposeMutation(human, { ref: spec.node.id, base_rev: 1, reason: '人の直接編集', title: '認証の方針' })
    expect(direct.node.rev).toBe(3) // 提案が r2 を消費している
    expect(core.listProposals(human).items[0]?.stale).toBe(true)

    const review = core.reviewProposal(human, proposal.revision.id, 'approve')
    expect(review.outcome).toBe('conflicted')
    expect(review.node.rev).toBe(3)
    expect(repos.nodes.findById(spec.node.id)?.tags).toEqual([])
    expect(repos.revisions.findById(proposal.revision.id)?.state).toBe('conflicted')
    // 決着済みはもう動かせない
    expect(catchError(() => core.reviewProposal(human, proposal.revision.id, 'approve')).code).toBe('VALIDATION_FAILED')
  })

  it('却下と、エージェントによる承認の拒否', () => {
    const { core, repos } = setup()
    const spec = core.createNode(human, { path: '/spec/x', kind: 'adr', tldr: 'x', body: 'x' })
    const proposal = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: 'r', title: 't' })
    expect(catchError(() => core.reviewProposal(agent, proposal.revision.id, 'approve')).code).toBe('FORBIDDEN')
    const review = core.reviewProposal(human, proposal.revision.id, 'reject', { comment: '不要' })
    expect(review.outcome).toBe('rejected')
    expect(repos.revisions.findById(proposal.revision.id)?.state).toBe('rejected')
  })

  it('エージェント自身の memory / task / scratchpad は直接、他人のものは提案', () => {
    const { core } = setup()
    for (const kind of ['memory', 'task', 'scratchpad']) {
      const own = core.createNode(agent, { path: `/own/${kind}`, kind, tldr: 't', body: 'x' })
      expect(core.proposeMutation(agent, { ref: own.node.id, base_rev: 1, reason: 'r', title: '自分の' }).outcome).toBe('applied')
      expect(core.proposeMutation(otherAgent, { ref: own.node.id, base_rev: 2, reason: 'r', title: '他人の' }).outcome).toBe('proposed')
    }
  })

  it('エージェントが作った spec は draft なら直接、active なら提案', () => {
    const { core } = setup()
    const draft = core.createNode(agent, { path: '/spec/draft', kind: 'spec', tldr: 't', body: 'x' })
    expect(core.proposeMutation(agent, { ref: draft.node.id, base_rev: 1, reason: 'r', title: 'a' }).outcome).toBe('applied')
    const active = core.createNode(agent, { path: '/spec/active', kind: 'spec', tldr: 't', body: 'x', status: 'active' })
    expect(core.proposeMutation(agent, { ref: active.node.id, base_rev: 1, reason: 'r', title: 'a' }).outcome).toBe('proposed')
  })

  it('protected はエージェントの変更を常に提案にする（立てられるのは人だけ）', () => {
    const { core } = setup()
    expect(catchError(() => core.createNode(agent, { path: '/p', kind: 'memory', tldr: 't', body: 'x' }, { protected: true })).code).toBe('FORBIDDEN')
    const node = core.createNode(human, { path: '/p', kind: 'memory', tldr: 't', body: 'x' }, { protected: true })
    expect(core.proposeMutation(agent, { ref: node.node.id, base_rev: 1, reason: 'r', title: 'a' }).outcome).toBe('proposed')
  })

  it('人は既にあるノードを保護できる: 版を積んで head を進め、以後エージェントの変更は提案になる', () => {
    const { core, repos } = setup()
    // エージェントが作った memory（agent_owned）は、作成者なら承認なしで書き換えられる
    const rule = core.createNode(agent, { path: '/ops/user-preferences', kind: 'memory', tldr: '規則', body: 'x' })
    expect(core.proposeMutation(agent, { ref: rule.node.id, base_rev: 1, reason: 'r', title: 'a' }).outcome).toBe('applied')

    expect(catchError(() => core.setProtected(agent, rule.node.id, { protected: true, base_rev: 2 })).code).toBe('FORBIDDEN')
    expect(catchError(() => core.setProtected(human, rule.node.id, { protected: true, base_rev: 1 })).code).toBe('REVISION_CONFLICT')

    const before = changeCount(repos)
    const protectedOutcome = core.setProtected(human, rule.node.id, { protected: true, base_rev: 2, reason: '共有の規則' })
    expect(protectedOutcome).toMatchObject({ outcome: 'applied', node: { rev: 3, protected: true }, revision: { rev: 3, state: 'applied' } })
    const head = repos.nodes.findById(rule.node.id)!
    expect(head).toMatchObject({ rev: 3, protected: true, author: human.actor, body: 'x', title: 'a' })
    const revision = repos.revisions.findById(head.head_revision_id)!
    expect(revision).toMatchObject({ protected: true, state: 'applied', message: '共有の規則' })
    expect(changeCount(repos)).toBe(before + 1)
    expect(repos.changeLog.listRecent(1)[0]?.kind).toBe('updated')

    // 作成者のエージェントでも、以後は提案になる
    expect(core.proposeMutation(agent, { ref: rule.node.id, base_rev: 3, reason: 'r', title: 'b' }).outcome).toBe('proposed')
    // 差分の一覧に protected が出る（メタの変更として人に見える）
    const diff = core.diffRevisions(human, { ref: rule.node.id, from: 2, to: 3 })
    expect(diff.meta_changes.map((m) => m.field)).toContain('protected')
  })

  it('既に頼まれた状態なら版を積まない（待っている提案を無駄に衝突させない）', () => {
    const { core, repos } = setup()
    const node = core.createNode(human, { path: '/p', kind: 'memory', tldr: 't', body: 'x' }, { protected: true })
    const before = changeCount(repos)
    const outcome = core.setProtected(human, node.node.id, { protected: true, base_rev: 1 })
    expect(outcome).toMatchObject({ outcome: 'applied', node: { rev: 1, protected: true }, revision: { rev: 1 }, governance: { reason: 'already protected' } })
    expect(changeCount(repos)).toBe(before)
    expect(repos.nodes.findById(node.node.id)?.rev).toBe(1)
  })

  it('保護する前に出ていた提案を承認しても保護は外れない（土台が変わったので conflicted）', () => {
    const { core, repos } = setup()
    const rule = core.createNode(agent, { path: '/ops/rules', kind: 'memory', tldr: '規則', body: 'x' })
    // 別のエージェントの提案（agent_owned なので作成者以外は提案になる）。スナップショットは protected: false
    const pending = core.proposeMutation(otherAgent, { ref: rule.node.id, base_rev: 1, reason: '追記', title: '規則' })
    expect(pending.outcome).toBe('proposed')
    expect(repos.revisions.findById(pending.revision.id)?.protected).toBe(false)

    core.setProtected(human, rule.node.id, { protected: true, base_rev: 1 })
    const review = core.reviewProposal(human, pending.revision.id, 'approve')
    expect(review.outcome).toBe('conflicted')
    expect(repos.nodes.findById(rule.node.id)).toMatchObject({ protected: true, rev: 3 })
  })

  it('保護を外すのも人だけ。外せばガバナンスの既定に戻る', () => {
    const { core } = setup()
    const node = core.createNode(agent, { path: '/ops/x', kind: 'memory', tldr: 't', body: 'x' })
    core.setProtected(human, node.node.id, { protected: true, base_rev: 1 })
    expect(catchError(() => core.setProtected(agent, node.node.id, { protected: false, base_rev: 2 })).code).toBe('FORBIDDEN')
    const off = core.setProtected(human, node.node.id, { protected: false, base_rev: 2 })
    expect(off.node).toMatchObject({ rev: 3, protected: false })
    expect(core.proposeMutation(agent, { ref: node.node.id, base_rev: 3, reason: 'r', title: 'a' }).outcome).toBe('applied')
  })

  it('エージェントは propose_mutation で protected を変えられない（入力に混ぜても捨てられる）', () => {
    const { core, repos } = setup()
    const node = core.createNode(human, { path: '/p', kind: 'memory', tldr: 't', body: 'x' }, { protected: true })
    const proposal = core.proposeMutation(agent, { ref: node.node.id, base_rev: 1, reason: 'r', title: 'a', protected: false } as never)
    expect(proposal.outcome).toBe('proposed')
    expect(repos.revisions.findById(proposal.revision.id)?.protected).toBe(true)
    // 自分の agent_owned のノードでも、protected を立てる・外す経路は無い
    const own = core.createNode(agent, { path: '/own', kind: 'memory', tldr: 't', body: 'x' })
    const applied = core.proposeMutation(agent, { ref: own.node.id, base_rev: 1, reason: 'r', title: 'a', protected: true } as never)
    expect(applied.outcome).toBe('applied')
    expect(repos.nodes.findById(own.node.id)?.protected).toBe(false)
    // 人の Web の経路（MutateNodeRequest）でも protected は運ばれない。立てるのは setProtected だけ
    core.proposeMutation(human, { ref: own.node.id, base_rev: 2, title: 'b', protected: true } as never)
    expect(repos.nodes.findById(own.node.id)?.protected).toBe(false)
  })

  it('保管済みのノードは保護できない', () => {
    const { core } = setup()
    const node = core.createNode(human, { path: '/p', kind: 'memory', tldr: 't', body: 'x' })
    core.archiveNode(human, { ref: node.node.id, base_rev: 1, reason: 'r' })
    expect(catchError(() => core.setProtected(human, node.node.id, { protected: true, base_rev: 2 })).code).toBe('VALIDATION_FAILED')
  })

  it('移動の提案を承認すると path が変わる', () => {
    const { core, repos } = setup()
    const spec = core.createNode(human, { path: '/spec/old', kind: 'spec', tldr: 't', body: 'x' })
    const proposal = core.proposeMutation(agent, { ref: spec.node.id, base_rev: 1, reason: '整理', ops: [{ op: 'move', new_path: '/spec/new' }] })
    core.reviewProposal(human, proposal.revision.id, 'approve')
    expect(repos.nodes.findByPath('/spec/new')?.id).toBe(spec.node.id)
    expect(repos.nodes.findByPath('/spec/old')).toBeNull()
  })
})

describe('保管（archive）とパスの再利用', () => {
  it('保管すると検索から外れ、同じパスで作り直せる', () => {
    const { core, repos } = setup()
    const first = core.createNode(human, { path: '/notes/a', kind: 'memory', tldr: '最初のノード', body: 'x', status: 'active' })
    const archived = core.archiveNode(human, { ref: '/notes/a', base_rev: 1, reason: '不要になった' })
    expect(archived.outcome).toBe('applied')
    expect(archived.node.status).toBe('archived')
    expect(archived.revision.status).toBe('archived')
    expect(repos.changeLog.listRecent(1)[0]?.kind).toBe('archived')

    expect(core.searchIndex(agent, { query: '最初のノード' }).items).toHaveLength(0)
    expect(core.searchIndex(agent, { query: '最初のノード', status: ['archived'] }).items).toHaveLength(1)
    expect(catchError(() => core.fetchNode(agent, { ref: '/notes/a' })).code).toBe('NOT_FOUND')

    const second = core.createNode(human, { path: '/notes/a', kind: 'memory', tldr: '二代目', body: 'y' })
    expect(second.node.id).not.toBe(first.node.id)
    expect(core.fetchNode(agent, { ref: '/notes/a' }).node.id).toBe(second.node.id)
    // 古い id では保管済みのまま読める（履歴は消えない）
    expect(core.fetchNode(agent, { ref: first.node.id }).node.status).toBe('archived')
    // 保管済みは書き換えられない
    expect(catchError(() => core.proposeMutation(human, { ref: first.node.id, base_rev: 2, reason: 'r', title: 'x' })).code).toBe('VALIDATION_FAILED')
  })

  it('人の spec をエージェントが保管しようとすると提案になる', () => {
    const { core, repos } = setup()
    const spec = core.createNode(human, { path: '/spec/s', kind: 'spec', tldr: 't', body: 'x' })
    const result = core.archiveNode(agent, { ref: spec.node.id, base_rev: 1, reason: '古い' })
    expect(result.outcome).toBe('proposed')
    expect(repos.nodes.findById(spec.node.id)?.status).toBe('draft')
    core.reviewProposal(human, result.revision.id, 'approve')
    expect(repos.nodes.findById(spec.node.id)?.status).toBe('archived')
  })
})

describe('NOT_FOUND', () => {
  it('近いパスを did_you_mean に入れる', () => {
    const { core } = setup()
    core.createNode(human, { path: '/architecture/auth', kind: 'spec', tldr: 't', body: 'x' })
    core.createNode(human, { path: '/architecture/storage', kind: 'spec', tldr: 't', body: 'x' })
    const typo = catchError(() => core.fetchNode(agent, { ref: '/architecure/auth' }))
    expect(typo.code).toBe('NOT_FOUND')
    expect(typo.extra.did_you_mean?.[0]).toBe('/architecture/auth')
    const missingSegment = catchError(() => core.fetchNode(agent, { ref: '/auth' }))
    expect(missingSegment.extra.did_you_mean).toContain('/architecture/auth')
  })
})

describe('ops', () => {
  it('replace_section / append(section) / patch / move', () => {
    const { core, repos } = setup()
    const node = core.createNode(human, { path: '/doc', kind: 'spec', tldr: 't', body: SPEC_BODY })
    const r2 = core.proposeMutation(human, {
      ref: node.node.id,
      base_rev: 1,
      reason: 'r',
      ops: [
        { op: 'replace_section', section: '流れ', text: 'PKCE (S256) を必須にする。\n' },
        { op: 'append', section: 'トークン', text: '鍵は環境変数で渡す。' },
      ],
      tldr_unchanged_ack: true,
    })
    const body2 = repos.nodes.findById(node.node.id)!.body
    // 節の差し替えは markdown-core の replaceSection（見出しと中身の間・次の節との間の空行を保つ）
    expect(body2).toContain('## 流れ\n\nPKCE (S256) を必須にする。\n\n## トークン')
    expect(body2).toContain('AES-256-GCM で暗号化して保存する。\n\n鍵は環境変数で渡す。')

    const diff = core.diffRevisions(human, { ref: node.node.id, from: 1, to: r2.node.rev })
    expect(diff.diff).toContain('-PKCE を必須にする。')
    const patched = body2.replace('鍵は環境変数で渡す。', '鍵は KMS で渡す。')
    const patch = core.diffRevisions(human, { ref: node.node.id, from: 2 }).diff // 同じ版同士は空の diff
    expect(patch).not.toContain('@@')
    const r3 = core.proposeMutation(human, {
      ref: node.node.id,
      base_rev: 2,
      reason: 'r',
      ops: [{ op: 'patch', diff: createTwoFilesPatch('a', 'b', body2, patched) }, { op: 'move', new_path: '/docs/auth' }],
      tldr_unchanged_ack: true,
    })
    expect(r3.node.path).toBe('/docs/auth')
    expect(repos.nodes.findById(node.node.id)!.body).toContain('鍵は KMS で渡す。')
    expect(repos.changeLog.listRecent(1)[0]?.kind).toBe('moved')
    const meta = core.diffRevisions(human, { ref: node.node.id, from: 2, to: 3 }).meta_changes
    expect(meta).toEqual([{ field: 'path', before: '/doc', after: '/docs/auth' }])
  })

  it('op ごとの必須フィールドの欠けや当たらない diff は位置つきで VALIDATION_FAILED', () => {
    const { core } = setup()
    const node = core.createNode(human, { path: '/doc', kind: 'spec', tldr: 't', body: SPEC_BODY })
    const error = catchError(() =>
      core.proposeMutation(human, {
        ref: node.node.id,
        base_rev: 1,
        reason: 'r',
        ops: [{ op: 'replace_section', text: 'x' }, { op: 'replace_section', section: '無い節', text: 'x' }, { op: 'patch', diff: '@@ -1 +1 @@\n-無い行\n+x\n' }, { op: 'move' }],
      }),
    )
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.extra.issues?.map((i) => i.path)).toEqual(['ops.0.section', 'ops.1.section', 'ops.2.diff', 'ops.3.new_path'])
    expect(error.extra.issues?.[1]?.message).toContain('流れ')
  })

  it('行番号の無い @@ の patch は hunk 0 件として断り、ほかの op と一緒でも黙って落とさない', () => {
    const { core, repos } = setup()
    const node = core.createNode(human, { path: '/doc', kind: 'spec', tldr: 't', body: SPEC_BODY })
    const bare = '--- a\n+++ b\n@@\n-PKCE を必須にする。\n+PKCE (S256) を必須にする。\n'
    const alone = catchError(() =>
      core.proposeMutation(human, { ref: node.node.id, base_rev: 1, reason: 'r', ops: [{ op: 'patch', diff: bare }], tldr_unchanged_ack: true }),
    )
    expect(alone.code).toBe('VALIDATION_FAILED')
    expect(alone.extra.issues?.map((i) => i.path)).toEqual(['ops.0.diff'])
    expect(alone.extra.issues?.[0]?.message).toContain('no hunks')

    const mixed = catchError(() =>
      core.proposeMutation(human, {
        ref: node.node.id,
        base_rev: 1,
        reason: 'r',
        ops: [{ op: 'replace_section', section: 'トークン', text: '鍵は KMS で渡す。\n' }, { op: 'patch', diff: bare }],
        tldr_unchanged_ack: true,
      }),
    )
    expect(mixed.code).toBe('VALIDATION_FAILED')
    expect(mixed.extra.issues?.map((i) => i.path)).toEqual(['ops.1.diff'])
    // replace_section の分だけが当たった版を作らない
    expect(repos.nodes.findById(node.node.id)!.rev).toBe(1)
    expect(repos.nodes.findById(node.node.id)!.body).toBe(SPEC_BODY)
  })

  it('変更が何も無ければ VALIDATION_FAILED、使用中のパスへの移動も拒否', () => {
    const { core } = setup()
    const a = core.createNode(human, { path: '/a', kind: 'spec', tldr: 't', body: 'x' })
    core.createNode(human, { path: '/b', kind: 'spec', tldr: 't', body: 'x' })
    expect(catchError(() => core.proposeMutation(human, { ref: a.node.id, base_rev: 1, reason: 'r' })).code).toBe('VALIDATION_FAILED')
    const move = catchError(() => core.proposeMutation(human, { ref: a.node.id, base_rev: 1, reason: 'r', ops: [{ op: 'move', new_path: '/b' }] }))
    expect(move.extra.issues?.[0]?.path).toBe('ops.new_path')
  })
})

describe('検証', () => {
  it('path・tags・kind・関係の相手を検査する', () => {
    const { core } = setup()
    const error = catchError(() =>
      core.createNode(agent, { path: '/Bad Path', kind: 'nope', tldr: 't', body: 'x', tags: ['A|B'], depends_on: ['01JBQ7Z8Y6X5W4V3T2S1R0QPN0'] }),
    )
    expect(error.code).toBe('VALIDATION_FAILED')
    const paths = error.extra.issues?.map((i) => i.path) ?? []
    expect(paths).toEqual(expect.arrayContaining(['path', 'kind', 'tags.0', 'depends_on.0']))
  })

  it('既に使われているパスへの作成は拒否', () => {
    const { core } = setup()
    core.createNode(agent, { path: '/x', kind: 'memory', tldr: 't', body: 'x' })
    expect(catchError(() => core.createNode(agent, { path: '/x', kind: 'memory', tldr: 't', body: 'x' })).code).toBe('VALIDATION_FAILED')
  })

  it('入力に author を混ぜても principal が作者になる', () => {
    const { core } = setup()
    const result = core.createNode(agent, { path: '/x', kind: 'memory', tldr: 't', body: 'x', author: 'human:synaps' } as never)
    expect(result.node.author).toBe('agent:claude-code')
    expect(result.revision.author).toBe('agent:claude-code')
  })

  it('role と actor が食い違う principal は拒否', () => {
    const { core } = setup()
    expect(catchError(() => core.createNode({ actor: 'agent:x', role: 'human' }, { path: '/x', kind: 'memory', tldr: 't', body: 'x' })).code).toBe('FORBIDDEN')
  })
})

describe('関係と被リンク', () => {
  it('明示の関係と本文の wikilink / 内部リンクを relations に持つ', () => {
    const { core } = setup()
    const target = core.createNode(human, { path: '/architecture/auth', kind: 'spec', tldr: 't', body: 'x' })
    const other = core.createNode(human, { path: '/other', kind: 'spec', tldr: 't', body: 'x' })
    const source = core.createNode(agent, {
      path: '/memory/m',
      kind: 'memory',
      tldr: 't',
      body: '[[architecture/auth]] と [他](/other) を参照。`[[/ignored]]`\n\n```\n[[architecture/auth]]\n```\n',
      depends_on: [target.node.id],
    })
    const fetched = core.fetchNode(human, { ref: target.node.id, include: ['backlinks'] })
    expect(fetched.backlinks).toEqual(
      expect.arrayContaining([
        { node_id: source.node.id, path: '/memory/m', type: 'depends_on' },
        { node_id: source.node.id, path: '/memory/m', type: 'link' },
      ]),
    )
    expect(core.getNode(human, other.node.id).backlinks).toEqual([{ node_id: source.node.id, path: '/memory/m', type: 'link' }])
  })

  it('まだ無いパスへのリンクは、後からそのパスにノードが作られた・移動してきたときに張られる', () => {
    const { core, repos } = setup()
    const source = core.createNode(agent, {
      path: '/memory/plan',
      kind: 'memory',
      tldr: 't',
      // wikilink（ルートから）、相対リンク（ミラーのファイル名）、絶対パス + アンカー
      body: '[[specs/later]] と [隣](./sibling.md) と [深い](/deep/node#節) を後で書く。\n',
    })
    expect(core.getNode(human, source.node.id).backlinks).toEqual([])

    const later = core.createNode(human, { path: '/specs/later', kind: 'spec', tldr: 't', body: 'x' })
    expect(core.getNode(human, later.node.id).backlinks).toEqual([{ node_id: source.node.id, path: '/memory/plan', type: 'link' }])
    const sibling = core.createNode(agent, { path: '/memory/sibling', kind: 'memory', tldr: 't', body: 'x' })
    expect(core.getNode(human, sibling.node.id).backlinks).toEqual([{ node_id: source.node.id, path: '/memory/plan', type: 'link' }])

    // 移動してきたノードにも張る（人の spec なので人が動かす）
    const moved = core.createNode(human, { path: '/tmp/node', kind: 'spec', tldr: 't', body: 'x' })
    expect(core.getNode(human, moved.node.id).backlinks).toEqual([])
    core.proposeMutation(human, { ref: moved.node.id, base_rev: 1, ops: [{ op: 'move', new_path: '/deep/node' }] })
    expect(core.getNode(human, moved.node.id).backlinks).toEqual([{ node_id: source.node.id, path: '/memory/plan', type: 'link' }])

    // 保管済みになったら、同じパスに作り直した新しいノードの方へも張る
    core.archiveNode(human, { ref: later.node.id, base_rev: 1, reason: '作り直す' })
    const again = core.createNode(human, { path: '/specs/later', kind: 'spec', tldr: 't', body: 'y' })
    expect(core.getNode(human, again.node.id).backlinks).toEqual([{ node_id: source.node.id, path: '/memory/plan', type: 'link' }])

    // 書き手がリンクを消したら、どちらの索引からも消える
    core.proposeMutation(agent, { ref: source.node.id, base_rev: 1, reason: 'r', ops: [{ op: 'replace_body', text: 'なし\n' }], tldr: 't2' })
    expect(core.getNode(human, sibling.node.id).backlinks).toEqual([])
    const third = core.createNode(agent, { path: '/memory/third', kind: 'memory', tldr: 't', body: '[[memory/plan]]' })
    expect(repos.nodes.listBacklinks(source.node.id)).toEqual([{ node_id: third.node.id, path: '/memory/third', type: 'link' }])
  })

  it('reindexAll は既存の DB の link_targets を埋め、後から作られたノードへのリンクも解決する', () => {
    const { core, repos } = setup()
    const a = core.createNode(agent, { path: '/memory/a', kind: 'memory', tldr: 't', body: '[[memory/b]]' })
    const b = core.createNode(agent, { path: '/memory/b', kind: 'memory', tldr: 't', body: '[[memory/a]]' })
    // 0002 より前の DB を再現する: 索引を空にしてから作り直す
    repos.nodes.replaceRelations(a.node.id, {}, [])
    repos.nodes.replaceRelations(b.node.id, {}, [])
    repos.nodes.replaceLinkTargets(a.node.id, [])
    repos.nodes.replaceLinkTargets(b.node.id, [])
    expect(core.reindexAll()).toEqual({ nodes: 2 })
    expect(repos.nodes.listBacklinks(a.node.id)).toEqual([{ node_id: b.node.id, path: '/memory/b', type: 'link' }])
    expect(repos.nodes.listBacklinks(b.node.id)).toEqual([{ node_id: a.node.id, path: '/memory/a', type: 'link' }])
  })

  it('reindexIfNeeded は link_targets が欠けた DB のときだけ作り直す', () => {
    const { core, repos } = setup()
    expect(core.reindexIfNeeded()).toBeNull() // 空の DB
    const a = core.createNode(agent, { path: '/memory/a', kind: 'memory', tldr: 't', body: '[[memory/b]]' })
    core.createNode(agent, { path: '/memory/plain', kind: 'memory', tldr: 't', body: 'リンクなし' })
    expect(core.reindexIfNeeded()).toBeNull() // 索引が揃っている
    repos.nodes.replaceLinkTargets(a.node.id, [])
    expect(core.reindexIfNeeded()).toEqual({ nodes: 2 })
    expect(core.reindexIfNeeded()).toBeNull()
  })
})

describe('記法の検証（decisions §16）', () => {
  it('KaTeX で組めない数式は warning（書き込みは通る）。mermaid は検証しない', () => {
    const { core } = setup()
    const ok = core.createNode(agent, {
      path: '/memory/math',
      kind: 'memory',
      tldr: 't',
      body: '式 $a^2 + b^2 = c^2$ と\n\n$$\n\\frac{1}{2}\n$$\n\n```mermaid\nこれは図ではない\n```\n',
    })
    expect(ok.outcome).toBe('applied')
    expect(ok.warnings).toEqual([])

    const bad = core.createNode(agent, {
      path: '/memory/bad-math',
      kind: 'memory',
      tldr: 't',
      body: '# 式\n\n文中の $\\frac{1}{$ は壊れている。\n\n```math\n\\begin{matrix} a\n```\n\n$$\n\\unknowncommand{x}\n$$\n',
    })
    expect(bad.outcome).toBe('applied')
    expect(bad.warnings).toHaveLength(3)
    expect(bad.warnings.every((w) => w.severity === 'warning' && w.message.startsWith('KaTeX cannot render this math:'))).toBe(true)
    // 行は本文の 0 始まり（文中の数式は段の行、ブロックは開きの行）
    expect(bad.warnings.map((w) => w.line).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([2, 4, 8])
    expect(bad.warnings.some((w) => w.message.includes('\\unknowncommand'))).toBe(true)

    // 更新でも同じ検査が掛かる
    const updated = core.proposeMutation(agent, {
      ref: ok.node.id,
      base_rev: 1,
      reason: 'r',
      ops: [{ op: 'append', text: '$\\sqrt{$' }],
      tldr_unchanged_ack: true,
    })
    expect(updated.warnings).toHaveLength(1)
  })
})

describe('fetch_node の段階読み', () => {
  it('outline_only → sections → max_chars/offset', () => {
    const { core } = setup()
    const body = SPEC_BODY + '```sh\n# not a heading\n```\n' + '長い段落。'.repeat(30) + '\n'
    const node = core.createNode(human, { path: '/doc', kind: 'spec', tldr: 't', body })
    const outline = core.fetchNode(agent, { ref: '/doc', outline_only: true })
    expect(outline.body).toBeNull()
    expect(outline.outline.map((e) => e.anchor)).toEqual(['認証', '流れ', 'トークン'])

    const sections = core.fetchNode(agent, { ref: node.node.id, sections: ['トークン', '無い'] })
    expect(sections.body).toContain('AES-256-GCM')
    expect(sections.body).not.toContain('PKCE')
    expect(sections.missing_sections).toEqual(['無い'])
    expect(catchError(() => core.fetchNode(agent, { ref: '/doc', sections: ['無い'] })).extra.did_you_mean).toContain('流れ')

    const part1 = core.fetchNode(agent, { ref: '/doc', max_chars: 100 })
    expect(Array.from(part1.body!).length).toBe(100)
    expect(part1.next_offset).toBe(100)
    const part2 = core.fetchNode(agent, { ref: '/doc', max_chars: 100_000, offset: part1.next_offset! })
    expect(part1.body! + part2.body!).toBe(body)
    expect(part2.next_offset).toBeNull()
  })

  it('collapse_blocks は大きなブロックを記法の要約つきの 1 行に畳む（節を選んだ後に畳む）', () => {
    const { core } = setup()
    const graph = '```mermaid\nflowchart TD\n' + Array.from({ length: 25 }, (_, i) => `  n${i} --> n${i + 1}`).join('\n') + '\n```'
    const body = `# 図\n\n## 流れ\n\n${graph}\n\n## 小さい\n\n\`\`\`sh\necho hi\n\`\`\`\n`
    core.createNode(human, { path: '/doc', kind: 'spec', tldr: 't', body })
    const full = core.fetchNode(agent, { ref: '/doc' })
    expect(full.collapsed).toBeUndefined()
    expect(full.body).toContain('n24 --> n25')

    const folded = core.fetchNode(agent, { ref: '/doc', collapse_blocks: true })
    expect(folded.collapsed).toBe(true)
    expect(folded.body).not.toContain('n24 --> n25')
    expect(folded.body).toMatch(/\[mermaid: flowchart[^\]]*26 lines, #流れ\]/)
    // 小さいブロックは畳まない
    expect(folded.body).toContain('echo hi')
    expect(folded.total_chars).toBeLessThan(full.total_chars)

    const section = core.fetchNode(agent, { ref: '/doc', sections: ['流れ'], collapse_blocks: true })
    expect(section.body).toMatch(/^## 流れ\n\n\[mermaid: /)

    // 畳むものが無い節では collapsed を立てない（原文のまま書き戻せる）
    const small = core.fetchNode(agent, { ref: '/doc', sections: ['小さい'], collapse_blocks: true })
    expect(small.collapsed).toBeUndefined()
    expect(small.body).toContain('echo hi')
  })

  it('古い版を rev で読める', () => {
    const { core } = setup()
    const node = core.createNode(human, { path: '/doc', kind: 'spec', tldr: 't', body: 'v1' })
    core.proposeMutation(human, { ref: node.node.id, base_rev: 1, reason: 'r', ops: [{ op: 'replace_body', text: 'v2' }], tldr: 't2' })
    const old = core.fetchNode(agent, { ref: '/doc', rev: 1 })
    expect(old.body).toBe('v1')
    expect(old.revision?.rev).toBe(1)
    expect(old.node.rev).toBe(2)
    expect(core.listRevisions(agent, { ref: '/doc' }).items.map((r) => r.rev)).toEqual([2, 1])
  })
})

describe('change_log', () => {
  it('書き込みごとに 1 行、同じトランザクションで', () => {
    const { core, repos } = setup()
    const node = core.createNode(human, { path: '/a', kind: 'spec', tldr: 't', body: 'x' })
    core.proposeMutation(human, { ref: node.node.id, base_rev: 1, reason: 'r', title: 'x' })
    const failed = catchError(() => core.proposeMutation(human, { ref: node.node.id, base_rev: 1, reason: 'r', title: 'y' }))
    expect(failed.code).toBe('REVISION_CONFLICT')
    core.archiveNode(human, { ref: node.node.id, base_rev: 2, reason: 'r' })
    expect(repos.changeLog.listSince(0, 10).map((e) => e.kind)).toEqual(['created', 'updated', 'archived'])
  })
})

describe('レート制限', () => {
  it('principal ごとのトークンバケツ', () => {
    const { core, clock } = setup({ rateLimit: { writesPerMinute: 3 } })
    for (let i = 0; i < 3; i++) core.createNode(agent, { path: `/n${i}`, kind: 'memory', tldr: 't', body: 'x' })
    const error = catchError(() => core.createNode(agent, { path: '/n3', kind: 'memory', tldr: 't', body: 'x' }))
    expect(error.code).toBe('RATE_LIMITED')
    expect(error.extra.retry_after_s).toBe(20)
    // 別の principal は別のバケツ
    expect(core.createNode(otherAgent, { path: '/o', kind: 'memory', tldr: 't', body: 'x' }).outcome).toBe('applied')
    clock.advance(20_000)
    expect(core.createNode(agent, { path: '/n3', kind: 'memory', tldr: 't', body: 'x' }).outcome).toBe('applied')
  })
})

describe('report_status', () => {
  it('セッションの開始・更新・停止?・終了', () => {
    const { core, clock } = setup()
    const started = core.reportStatus(agent, { target: 'session', action: 'start', title: 'M1 の実装', message: 'core を書く' }, { vendor: 'claude-code' })
    const sessionId = started.session.id
    expect(started.session).toMatchObject({ actor: 'agent:claude-code', vendor: 'claude-code', state: 'active', liveness: 'working' })
    expect(started.session.last_event?.message).toBe('core を書く')

    clock.advance(16 * 60 * 1000)
    expect(core.listSessions(human).items[0]?.liveness).toBe('stalled')

    const updated = core.reportStatus(agent, { target: 'session', action: 'update', session_id: sessionId, message: 'テストを書く' })
    expect(updated.session.liveness).toBe('working')
    expect(updated.session.last_event).toMatchObject({ kind: 'update', message: 'テストを書く' })

    expect(catchError(() => core.reportStatus(otherAgent, { target: 'session', action: 'update', session_id: sessionId, message: 'x' })).code).toBe('FORBIDDEN')

    const ended = core.reportStatus(agent, { target: 'session', action: 'end', session_id: sessionId, summary: '完了' })
    expect(ended.session).toMatchObject({ state: 'ended', liveness: 'ended', summary: '完了' })
    expect(catchError(() => core.reportStatus(agent, { target: 'session', action: 'update', session_id: sessionId })).code).toBe('VALIDATION_FAILED')
    expect(catchError(() => core.reportStatus(agent, { target: 'session', action: 'update' })).code).toBe('VALIDATION_FAILED')
  })

  it('project への報告はダッシュボードに出る', () => {
    const { core } = setup()
    const project = core.createNode(human, { path: '/projects/synapstor', kind: 'project', tldr: 'ナレッジ基盤', body: 'x', status: 'active' })
    core.reportStatus(agent, { target: 'project', action: 'start', ref: '/projects/synapstor', title: 'M1', message: '開始' })
    core.reportStatus(agent, { target: 'project', action: 'update', ref: project.node.id, message: 'core のテスト中' })
    expect(catchError(() => core.reportStatus(agent, { target: 'app', action: 'start', ref: project.node.id })).code).toBe('VALIDATION_FAILED')

    const dashboard = core.dashboardSummary(human)
    expect(dashboard.projects).toHaveLength(1)
    expect(dashboard.projects[0]).toMatchObject({ id: project.node.id, active_sessions: 1, last_message: 'core のテスト中' })
    expect(dashboard.sessions).toHaveLength(1)
    expect(dashboard.recent_changes[0]?.kind).toBe('created')
    // 報告はノードの版を作らない
    expect(core.listRevisions(human, { ref: project.node.id }).items).toHaveLength(1)
  })

  it('ダッシュボードの ToDo: 未完了の総数は画面に出す上限で頭打ちにならない', () => {
    const { core } = setup()
    for (let i = 0; i < 105; i += 1) {
      core.createNode(human, { path: `/projects/synapstor/tasks/t-${i}`, kind: 'task', tldr: `t${i}`, body: 'x', status: 'active', tags: ['state:todo'] })
    }
    const todos = core.dashboardSummary(human).todos
    expect(todos.open).toBe(105)
    expect(todos.items.length).toBeLessThanOrEqual(50)
  })

  it('state: タグの無い task を作ると warning（作成時だけ）、release で終わっていなければ still_open', () => {
    const { core } = setup()
    core.reportStatus(agent, { target: 'session', action: 'start', title: 'x' })
    const bare = core.createNode(agent, { path: '/projects/synapstor/handoff', kind: 'task', tldr: 'handoff', body: 'x', status: 'active' })
    expect(bare.warnings.some((w) => w.message.startsWith('task without a state: tag'))).toBe(true)
    const tagged = core.createNode(agent, { path: '/projects/synapstor/tasks/a', kind: 'task', tldr: 'a', body: 'x', status: 'active', tags: ['state:todo'], claim: true })
    expect(tagged.warnings.some((w) => w.message.startsWith('task without a state: tag'))).toBe(false)
    const memo = core.createNode(agent, { path: '/projects/synapstor/notes', kind: 'memory', tldr: 'm', body: 'x', status: 'active' })
    expect(memo.warnings).toEqual([])
    // 既存の task の編集では出さない
    const edited = core.proposeMutation(agent, { ref: bare.node.id, base_rev: bare.node.rev, tldr: 'handoff 2', reason: 'x' })
    expect(edited.warnings.some((w) => w.message.startsWith('task without a state: tag'))).toBe(false)

    expect(core.releaseTask(agent, { ref: tagged.node.id })).toMatchObject({ outcome: 'released', still_open: true })
    core.claimTask(agent, { ref: tagged.node.id })
    const head = core.fetchNode(agent, { ref: tagged.node.id }).node
    core.proposeMutation(agent, { ref: head.id, base_rev: head.rev, tags: ['state:done'], reason: '完了' })
    expect(core.releaseTask(agent, { ref: tagged.node.id })).toMatchObject({ outcome: 'released', still_open: false })
  })

  it('ダッシュボードの ToDo: 終わっていない task を保留 → 作業中 → 未着手で並べ、リースは作業中とみなす', () => {
    const { core } = setup()
    const task = (slug: string, tags: string[], status: 'draft' | 'active' = 'active') =>
      core.createNode(human, { path: `/projects/synapstor/tasks/${slug}`, kind: 'task', tldr: slug, body: 'x', status, tags })
    task('todo-low', ['project:synapstor', 'prio:p3'])
    task('todo-human', ['project:synapstor', 'assignee:human', 'prio:p2'], 'draft')
    task('blocked', ['state:blocked', 'prio:p1'])
    task('done', ['state:done'])
    const archived = task('archived', [])
    core.archiveNode(human, { ref: archived.node.id, base_rev: archived.node.rev, reason: '不要' })
    const leased = core.createNode(agent, { path: '/projects/synapstor/tasks/leased', kind: 'task', tldr: 'leased', body: 'x', status: 'active' })
    const session = core.reportStatus(agent, { target: 'session', action: 'start', title: 'x' })
    core.claimTask(agent, { ref: leased.node.id, session_id: session.session.id })

    const todos = core.dashboardSummary(human).todos
    expect(todos.items.map((t) => [t.tldr, t.state])).toEqual([
      ['blocked', 'blocked'],
      ['leased', 'doing'],
      ['todo-human', 'todo'],
      ['todo-low', 'todo'],
    ])
    expect(todos).toMatchObject({ open: 4, blocked: 1, for_human: 1 })
    expect(todos).not.toHaveProperty('done')
    expect(todos.recent_done).toHaveLength(1)
    expect(todos.recent_done[0]).toMatchObject({ tldr: 'done', state: 'done' })

    // セッションが終わればリースは空き、タグどおり未着手に戻る
    core.reportStatus(agent, { target: 'session', action: 'end', session_id: session.session.id })
    expect(core.dashboardSummary(human).todos.items.find((t) => t.tldr === 'leased')).toMatchObject({ state: 'todo', holder: null })
  })

  it('report_status の pause: レート制限待機での一時停止とリース延長', () => {
    const { core, clock } = setup()
    const session = core.reportStatus(agent, { target: 'session', action: 'start', title: '長編作業' })
    const sessionId = session.session.id
    const task = core.createNode(agent, { path: '/projects/synapstor/tasks/t1', kind: 'task', tldr: 't1', body: 'x', status: 'active' })
    core.claimTask(agent, { ref: task.node.id, session_id: sessionId })

    const resumesAt = new Date(clock.now().getTime() + 45 * 60 * 1000).toISOString()
    const paused = core.reportStatus(agent, {
      target: 'session',
      action: 'pause',
      session_id: sessionId,
      pause_reason: 'rate_limit',
      resumes_at: resumesAt,
      message: 'Rate limit hit, pausing for 45min',
    })
    expect(paused.session).toMatchObject({
      state: 'active',
      liveness: 'paused',
      paused_until: resumesAt,
      pause_reason: 'rate_limit',
    })

    // ダッシュボードでも paused と認識され、タスクは作業中のまま保持される
    const sessions = core.listSessions(human).items
    expect(sessions.find((s) => s.id === sessionId)?.liveness).toBe('paused')
    const todos = core.dashboardSummary(human).todos
    expect(todos.items.find((t) => t.id === task.node.id)?.state).toBe('doing')

    // 再開の update で paused が解除される
    clock.advance(45 * 60 * 1000)
    const resumed = core.reportStatus(agent, {
      target: 'session',
      action: 'update',
      session_id: sessionId,
      message: 'Resumed after rate limit',
    })
    expect(resumed.session.liveness).toBe('working')
    expect(resumed.session.paused_until).toBeNull()
  })

  it('createQuickTodo: クイックメモ作成とダッシュボード反映', () => {
    const { core } = setup()
    const outcome = core.createQuickTodo(human, {
      text: '一時停止中の作業メモ\n後で詳細を詰める',
      prio: 'p1',
      for_human: true,
    })
    expect(outcome.outcome).toBe('applied')
    expect(outcome.node.title).toBe('一時停止中の作業メモ')
    expect(outcome.node.path).toMatch(/^\/tasks\/inbox\/\d{8}-/)
    expect(outcome.node.tags).toContain('state:todo')
    expect(outcome.node.tags).toContain('quick-memo')
    expect(outcome.node.tags).toContain('prio:p1')
    expect(outcome.node.tags).toContain('assignee:human')

    const todos = core.dashboardSummary(human).todos
    expect(todos.items.find((t) => t.id === outcome.node.id)).toMatchObject({
      title: '一時停止中の作業メモ',
      prio: 'p1',
      for_human: true,
      state: 'todo',
    })
  })
})

describe('端末（host）', () => {
  const token = (core: SynapstorCore, actor: string, host: string | null, revoked = false) =>
    core.repos.tokens.insert({
      id: `01J0000000000000000000${String(core.repos.tokens.list().length).padStart(4, '0')}`,
      token_sha256: `${actor}-${host}-${core.repos.tokens.list().length}`,
      actor: actor as never,
      role: 'agent',
      label: null,
      host,
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
      revoked_at: revoked ? '2026-01-02T00:00:00.000Z' : null,
    })

  it('引数の host を正規化して先に使い、無ければ接続の既定、どちらも無ければ null', () => {
    const { core } = setup()
    const fromArg = core.reportStatus(agent, { target: 'session', action: 'start', title: 'a', host: 'Synaps-MacBook.local' }, { host: 'vps-1' })
    expect(fromArg.session.host).toBe('synaps-macbook')
    const fromToken = core.reportStatus(agent, { target: 'session', action: 'start', title: 'b' }, { host: 'vps-1' })
    expect(fromToken.session.host).toBe('vps-1')
    const unknown = core.reportStatus(agent, { target: 'session', action: 'start', title: 'c', host: '...' })
    expect(unknown.session.host).toBeNull()
    // 端末で絞り込める
    expect(core.listSessions(human, { host: 'vps-1' }).items.map((s) => s.title)).toEqual(['b'])
  })

  it('ダッシュボードの端末: 報告のある端末と、端末名付きのトークンだけの端末を合わせる', () => {
    const { core, clock } = setup()
    token(core, 'agent:claude-code.vps-1', 'vps-1')
    token(core, 'agent:gemini-cli.vps-1', 'vps-1')
    token(core, 'agent:claude-code.idle-pc', 'idle-pc')
    token(core, 'agent:claude-code.gone', 'gone', true)
    core.reportStatus(agent, { target: 'session', action: 'start', title: 'old' }, { vendor: 'claude', host: 'vps-1' })
    clock.advance(16 * 60 * 1000)
    core.reportStatus(otherAgent, { target: 'session', action: 'start', title: 'new' }, { vendor: 'gemini', host: 'vps-1' })
    core.reportStatus(agent, { target: 'session', action: 'start', title: 'laptop' }, { vendor: 'claude', host: 'laptop' })

    const hosts = core.dashboardSummary(human).hosts
    expect(hosts.map((h) => h.host)).toEqual(['vps-1', 'laptop', 'idle-pc'])
    expect(hosts[0]).toMatchObject({ working_sessions: 1, stalled_sessions: 1, tokens: 2 })
    expect(hosts[0]!.vendors.sort()).toEqual(['claude', 'gemini'])
    expect(hosts[1]).toMatchObject({ working_sessions: 1, stalled_sessions: 0, tokens: 0 })
    // 取り消したトークンしかない端末は出さない
    expect(hosts[2]).toMatchObject({ host: 'idle-pc', working_sessions: 0, tokens: 1, last_seen_at: null })
  })
})

describe('プラグイン', () => {
  const plugin = definePlugin({
    name: 'demo',
    setup(ctx) {
      ctx.registerKind({
        name: 'runbook',
        description: 'Operational runbook',
        governanceDefault: 'open',
        frontmatterSchema: z.object({ tags: z.array(z.string()).refine((tags) => tags.some((t) => t.startsWith('service:')), 'needs a service: tag') }).loose(),
      })
      ctx.registerNotation({
        fence: 'demo',
        validate: (source) =>
          source.includes('BAD') ? [{ severity: 'error', message: 'BAD is not allowed', line: 0 }] : source.includes('WARN') ? [{ severity: 'warning', message: 'careful' }] : [],
        summarize: (source) => `${source.split('\n').length} lines`,
      })
      ctx.registerTool({
        name: 'make_note',
        description: 'Create a scratchpad note',
        inputSchema: z.object({ slug: z.string().max(40), text: z.string() }),
        handler: (tctx, input, principal) =>
          tctx.core.createNode(principal, { path: `/notes/${input.slug}`, kind: 'scratchpad', tldr: input.text.slice(0, 50), body: input.text }),
      })
    },
  })

  it('引退した kind（architecture、decisions §46）は新しく作れない。既にあるノードは直せる', () => {
    const { core, repos } = setup()
    const error = catchError(() => core.createNode(human, { path: '/maps/shop', kind: 'architecture', tldr: 't', body: '# 店\n' }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(JSON.stringify(error.extra)).toContain('architecture is retired')
    // 引退より前に作られたノード（kind は版に残り変えられない）を、索引を経ずに直接置いて、直せることを確かめる
    const made = core.createNode(human, { path: '/maps/old', kind: 'spec', tldr: 't', body: '# 旧\n' }).node
    repos.db.prepare(`UPDATE nodes SET kind = 'architecture' WHERE id = ?`).run(made.id)
    const out = core.proposeMutation(human, { ref: made.id, base_rev: made.rev, ops: [{ op: 'append', text: '\n追記\n' }], tldr_unchanged_ack: true })
    expect(out.outcome).toBe('applied')
  })

  it('kind・記法・ツールを登録でき、組込み kind と並んで describe_schema に出る', async () => {
    const { core } = setup({ plugins: [plugin] })
    const schema = core.describeSchema(agent)
    expect(schema.kinds.map((k) => k.name)).toEqual(['spec', 'adr', 'task', 'memory', 'scratchpad', 'project', 'app', 'architecture', 'runbook'])
    expect(schema.kinds.find((k) => k.name === 'runbook')).toMatchObject({ governance: 'open', plugin: 'demo' })
    expect(schema.notations).toEqual([
      { fence: 'math', plugin: 'notations', validates: true, summarizes: false },
      { fence: 'mermaid', plugin: 'notations', validates: false, summarizes: true },
      { fence: 'wireframe', plugin: 'notations', validates: true, summarizes: true, hint: expect.stringContaining('One part per line') },
      { fence: 'chart', plugin: 'notations', validates: true, summarizes: true, hint: expect.stringContaining('Charts and data tables from CSV') },
      { fence: 'gherkin', plugin: 'notations', validates: true, summarizes: true, hint: expect.stringContaining('Acceptance criteria as Gherkin') },
      { fence: 'demo', plugin: 'demo', validates: true, summarizes: true },
    ])
    expect(schema.plugin_tools).toEqual([{ name: 'demo__make_note', description: 'Create a scratchpad note' }])
    expect(catchError(() => core.describeSchema(agent, { kind: 'runbok' })).extra.did_you_mean).toContain('runbook')

    // ツールの書き込みは core を通り、作者は principal
    const result = (await core.callPluginTool(agent, 'demo__make_note', { slug: 'hello', text: 'こんにちは' })) as { node: { author: string; path: string } }
    expect(result.node).toMatchObject({ author: 'agent:claude-code', path: '/notes/hello' })
    await expect(core.callPluginTool(agent, 'demo__make_note', { slug: 1 })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })

  it('frontmatter スキーマ違反と記法の error は拒否、warning は通す', () => {
    const { core } = setup({ plugins: [plugin] })
    expect(catchError(() => core.createNode(agent, { path: '/rb', kind: 'runbook', tldr: 't', body: 'x' })).extra.issues?.[0]?.path).toBe('frontmatter.tags')
    const bad = catchError(() => core.createNode(agent, { path: '/rb', kind: 'runbook', tldr: 't', tags: ['service:api'], body: 'a\n```demo\nBAD\n```\n' }))
    expect(bad.extra.issues?.[0]?.message).toContain('line 3')
    const ok = core.createNode(agent, { path: '/rb', kind: 'runbook', tldr: 't', tags: ['service:api'], body: '```demo\nWARN\n```\n' })
    expect(ok.warnings).toEqual([{ severity: 'warning', message: 'careful', line: 0 }])
    // open な kind は他のエージェントも直接書ける
    expect(core.proposeMutation(otherAgent, { ref: '/rb', base_rev: 1, reason: 'r', title: 'x' }).outcome).toBe('applied')
  })

  it('wireframe: 知らない部品は warning（行は本文全体の行）で通し、collapse_blocks で 1 行に畳む', () => {
    const { core } = setup()
    const body = '# 画面\n\n```wireframe\nscreen ログイン device=mobile\n  input メール\n  carousel 写真\n  button 送信 primary\n```\n'
    const created = core.createNode(agent, { path: '/wf', kind: 'memory', tldr: 't', body })
    expect(created.warnings).toEqual([{ severity: 'warning', message: 'wireframe: unknown part "carousel"; drawn as a plain box', line: 5 }])
    // 畳むのは 20 行を超えるブロックだけ
    const long = '```wireframe\nscreen 一覧 device=desktop\n' + Array.from({ length: 24 }, (_, i) => `  text 行${i}\n`).join('') + '```\n'
    core.createNode(agent, { path: '/wf2', kind: 'memory', tldr: 't', body: long })
    expect(core.fetchNode(agent, { ref: '/wf2', collapse_blocks: true }).body).toContain('wireframe: 一覧 (desktop, 25 parts: 24 text)')
  })

  it('chart: 列名の誤りは warning（行は本文全体の行）で通し、collapse_blocks で 1 行に畳む', () => {
    const { core } = setup()
    const body = '# 売上\n\n```chart\ntype: bar\ny: 売り上げ\n\n月,売上\n1月,10\n2月,x\n```\n'
    const created = core.createNode(agent, { path: '/ch', kind: 'memory', tldr: 't', body })
    expect(created.warnings?.map((w) => w.message)).toEqual([
      'chart: y column "売り上げ" not found (columns: 月, 売上)',
    ])
    // 列の誤りは行を持たないのでフェンスの開始行（0 始まり）
    expect(created.warnings?.[0]?.line).toBe(2)
    const long = '```chart\ntype: line\ntitle: 推移\n\nk,v\n' + Array.from({ length: 24 }, (_, i) => `${i},${i * 2}\n`).join('') + '```\n'
    core.createNode(agent, { path: '/ch2', kind: 'memory', tldr: 't', body: long })
    expect(core.fetchNode(agent, { ref: '/ch2', collapse_blocks: true }).body).toContain('line chart "推移": 24 rows × 2 columns (k, v)')
  })

  it('規則に合わない登録は読み込み時に止める', () => {
    const badSchema = definePlugin({
      name: 'bad',
      setup(ctx) {
        ctx.registerTool({ name: 'x', description: 'x', inputSchema: z.object({ a: z.union([z.string(), z.number()]) }), handler: () => null })
      },
    })
    expect(() => setup({ plugins: [badSchema] })).toThrow(/マルチベンダー互換/)
    const badName = definePlugin({ name: 'Bad-Name', setup: () => {} })
    expect(() => setup({ plugins: [badName] })).toThrow()
    const dupKind = definePlugin({ name: 'dup', setup: (ctx) => ctx.registerKind({ name: 'spec' }) })
    expect(() => setup({ plugins: [dupKind] })).toThrow(/既に登録/)
  })

  it('zod 3 のスキーマを渡すプラグインは、何を直すかの分かる文で止める', () => {
    // 第三者のプラグインが zod 3 のまま残っていると、変換器の中で意味の取れない TypeError になるため
    const tool = definePlugin({
      name: 'old_tool',
      setup(ctx) {
        ctx.registerTool({ name: 'x', description: 'x', inputSchema: z3.object({ a: z3.string() }) as unknown as z.ZodObject, handler: () => null })
      },
    })
    expect(() => setup({ plugins: [tool] })).toThrow(/zod 4 のスキーマではありません/)
    const kind = definePlugin({
      name: 'old_kind',
      setup: (ctx) => ctx.registerKind({ name: 'legacy', frontmatterSchema: z3.object({ tags: z3.array(z3.string()) }) as unknown as z.ZodType }),
    })
    expect(() => setup({ plugins: [kind] })).toThrow(/frontmatterSchema が zod 4 のスキーマではありません/)
  })
})

describe('セッションの自動管理', () => {
  const laptop = { vendor: 'claude-code', host: 'laptop' }

  it('ツールを呼んだだけで auto のセッションが始まり、生存確認は間隔を空けて書く', () => {
    const { core, clock } = setup()
    core.noteToolCall(agent, laptop)
    const [session] = core.listSessions(human, {}).items
    expect(session).toMatchObject({ actor: 'agent:claude-code', host: 'laptop', source: 'auto', state: 'active', title: 'claude-code の作業（自動）' })
    expect(core.repos.sessions.listEvents(session!.id, 10)).toHaveLength(1)

    clock.advance(30_000)
    core.noteToolCall(agent, laptop)
    expect(core.repos.sessions.findById(session!.id)!.last_seen_at).toBe(session!.last_seen_at)
    clock.advance(31_000)
    core.noteToolCall(agent, laptop)
    expect(core.repos.sessions.findById(session!.id)!.last_seen_at).not.toBe(session!.last_seen_at)
    // 生存確認ではイベントを足さない（読むだけのツールで履歴を膨らませない）
    expect(core.repos.sessions.listEvents(session!.id, 10)).toHaveLength(1)
    // 別の端末は別のセッション
    core.noteToolCall(agent, { vendor: 'claude-code', host: 'vps-1' })
    expect(core.listSessions(human, {}).items).toHaveLength(2)
  })

  it('人の接続は記録しない', () => {
    const { core } = setup()
    core.noteToolCall(human, laptop)
    expect(core.listSessions(human, {}).items).toHaveLength(0)
  })

  it('report_status の start は auto / hook のセッションを引き継ぐ。フック自身の start は引き継がない', () => {
    const { core } = setup()
    core.noteToolCall(agent, laptop)
    const auto = core.listSessions(human, {}).items[0]!
    const started = core.reportStatus(agent, { target: 'session', action: 'start', title: 'ログイン画面を直す' }, laptop)
    expect(started.session.id).toBe(auto.id)
    expect(started.session).toMatchObject({ source: 'report', title: 'ログイン画面を直す' })
    // 引き継いだあとは report なので、次の start は新しいセッション
    const second = core.reportStatus(agent, { target: 'session', action: 'start', title: '別の作業' }, laptop)
    expect(second.session.id).not.toBe(auto.id)

    const hook = core.reportStatus(otherAgent, { target: 'session', action: 'start', title: 'repo' }, { host: 'laptop', source: 'hook' })
    const hook2 = core.reportStatus(otherAgent, { target: 'session', action: 'start', title: 'repo' }, { host: 'laptop', source: 'hook' })
    expect(hook2.session.id).not.toBe(hook.session.id)
    expect(core.reportStatus(otherAgent, { target: 'session', action: 'start', title: 'x' }, { host: 'laptop' }).session.id).toBe(hook2.session.id)
  })

  it('引き継ぐのは 10 分以内に始まったものだけ（同じトークンの別の窓の作業を上書きしない）', () => {
    const { core, clock } = setup()
    core.noteToolCall(agent, laptop)
    const old = core.listSessions(human, {}).items[0]!
    clock.advance(11 * 60 * 1000)
    const started = core.reportStatus(agent, { target: 'session', action: 'start', title: '新しい作業' }, laptop)
    expect(started.session.id).not.toBe(old.id)
    expect(core.repos.sessions.findById(old.id)!.source).toBe('auto')
  })

  it('端末名の無いトークンでも、host 引数で始めたセッションとツール呼び出しが 1 行にまとまる', () => {
    const { core } = setup()
    core.noteToolCall(agent, { vendor: 'claude-code', host: null })
    const started = core.reportStatus(agent, { target: 'session', action: 'start', title: 'x', host: 'laptop' })
    expect(started.session).toMatchObject({ host: 'laptop', source: 'report' })
    core.noteToolCall(agent, { vendor: 'claude-code', host: null })
    expect(core.listSessions(human, {}).items).toHaveLength(1)
    // 逆順（start が先）でも増えない
    core.reportStatus(otherAgent, { target: 'session', action: 'start', title: 'y', host: 'vps-1' })
    core.noteToolCall(otherAgent, { host: null })
    expect(core.listSessions(human, {}).items).toHaveLength(2)
  })

  it('session_id を省いた update / end は、この端末で動いている自分のセッションに付く', () => {
    const { core } = setup()
    core.noteToolCall(agent, laptop)
    const auto = core.listSessions(human, {}).items[0]!
    expect(core.reportStatus(agent, { target: 'session', action: 'update', message: 'テストを書いています' }, laptop).session.id).toBe(auto.id)
    expect(core.reportStatus(agent, { target: 'session', action: 'end', summary: '済み' }, laptop).session.state).toBe('ended')
    expect(catchError(() => core.reportStatus(agent, { target: 'session', action: 'update' }, laptop)).code).toBe('VALIDATION_FAILED')
  })

  it('2 時間報告の無いセッションは終える。終えた時刻は最後の報告の時刻', () => {
    const { core, clock } = setup()
    const old = core.reportStatus(agent, { target: 'session', action: 'start', title: 'old' }).session
    clock.advance(60 * 60 * 1000)
    const recent = core.reportStatus(otherAgent, { target: 'session', action: 'start', title: 'recent' }).session
    clock.advance(60 * 60 * 1000 + 1)
    expect(core.endIdleSessions()).toBe(1)
    const ended = core.repos.sessions.findById(old.id)!
    expect(ended).toMatchObject({ state: 'ended', ended_at: old.last_seen_at })
    expect(core.repos.sessions.lastEvent(old.id)!.message).toContain('自動')
    expect(core.repos.sessions.findById(recent.id)!.state).toBe('active')
    // 終わったセッションに生存確認が来ても生き返らない
    core.repos.sessions.seen(old.id, new Date(clock.now().getTime() + 1000).toISOString())
    expect(core.repos.sessions.findById(old.id)!.state).toBe('ended')
  })
})

describe('report_status の project', () => {
  it('自動作成を有効にすると、git の remote からプロジェクトを作り、同じリポジトリは同じノードに寄る（資格情報は残さない）', () => {
    const { core } = setup({ projectAutoCreate: true })
    const a = core.reportStatus(agent, { target: 'session', action: 'start', title: 'a', project: 'https://synaps:ghp_x@github.com/hardlitchi/Synapstor.git' })
    expect(a.node).toMatchObject({ path: '/projects/synapstor', kind: 'project' })
    const node = core.repos.nodes.findById(a.node!.id)!
    expect(node.repos).toEqual(['github.com/hardlitchi/synapstor'])
    expect(node.tags).toEqual([])
    expect(node.status).toBe('draft')
    expect(JSON.stringify(node)).not.toContain('ghp_x')
    const b = core.reportStatus(otherAgent, { target: 'session', action: 'start', title: 'b', project: 'git@github.com:hardlitchi/synapstor.git' })
    expect(b.node!.id).toBe(a.node!.id)
  })

  it('人が作ったノードにタグか同じパスがあれば、そちらに寄る。別のリポジトリのタグなら別のパスに作る', () => {
    const { core } = setup({ projectAutoCreate: true })
    const mine = core.createNode(human, { path: '/work/vellum', kind: 'project', tldr: 'vellum', tags: ['repo:github.com/hardlitchi/vellum'], body: '# vellum\n' })
    expect(core.reportStatus(agent, { target: 'session', action: 'start', title: 'x', project: 'https://github.com/hardlitchi/vellum' }).node!.id).toBe(mine.node.id)

    const byPath = core.createNode(human, { path: '/projects/notes', kind: 'project', tldr: 'notes', body: '# notes\n' })
    expect(core.reportStatus(agent, { target: 'session', action: 'start', title: 'y', project: 'notes' }).node!.id).toBe(byPath.node.id)

    core.createNode(human, { path: '/projects/tool', kind: 'project', tldr: 'tool', tags: ['repo:github.com/a/tool'], body: '# tool\n' })
    const other = core.reportStatus(agent, { target: 'session', action: 'start', title: 'z', project: 'https://github.com/b/tool.git' })
    expect(other.node!.path).toBe('/projects/tool-2')
  })

  it('project からノードを作るのは start のときだけ', () => {
    const { core } = setup()
    const started = core.reportStatus(agent, { target: 'session', action: 'start', title: 'a' })
    core.reportStatus(agent, { target: 'session', action: 'update', session_id: started.session.id, project: 'https://github.com/a/b' })
    expect(core.repos.nodes.listByKind('project', ['draft', 'active'])).toEqual([])
  })

  it('自動作成で作れなくても報告は受ける', () => {
    const { core } = setup({ projectAutoCreate: true })
    core.createNode(human, { path: '/projects/x', kind: 'spec', tldr: 'spec', body: '# x\n' })
    for (const n of [2, 3, 4, 5]) core.createNode(human, { path: `/projects/x-${n}`, kind: 'spec', tldr: 'spec', body: '# x\n' })
    const result = core.reportStatus(agent, { target: 'session', action: 'start', title: 'x', project: 'x' })
    expect(result.node).toBeNull()
    expect(result.session.project_ref).toBeNull()
  })
})

describe('つながり（get_graph）', () => {
  /**
   * /a → /b（depends_on）→ /c（本文のリンク）、/d → /a（refs）、/e は孤立、/x は保管済み。
   *   d -refs-> a -depends_on-> b -link-> c
   */
  function graphSetup() {
    const ctx = setup()
    const { core } = ctx
    const c = core.createNode(agent, { path: '/g/c', kind: 'memory', tldr: 'c', body: 'c' })
    const b = core.createNode(agent, { path: '/g/b', kind: 'memory', tldr: 'b', body: '[[g/c]] を見る', tags: ['area:x'] })
    const a = core.createNode(agent, { path: '/g/a', kind: 'task', tldr: 'a', body: 'a', depends_on: [b.node.id] })
    const d = core.createNode(agent, { path: '/g/d', kind: 'memory', tldr: 'd', body: 'd', refs: [a.node.id] })
    const e = core.createNode(agent, { path: '/g/e', kind: 'memory', tldr: 'e', body: 'e' })
    const x = core.createNode(agent, { path: '/g/x', kind: 'memory', tldr: 'x', body: '[[g/a]]' })
    core.archiveNode(agent, { ref: x.node.id, base_rev: 1, reason: '不要' })
    return { ...ctx, ids: { a: a.node.id, b: b.node.id, c: c.node.id, d: d.node.id, e: e.node.id, x: x.node.id } }
  }

  it('起点から段ごとに広げ、段数を付ける（保管済みのノードはたどらない）', () => {
    const { core, ids } = graphSetup()
    const one = core.getGraph(agent, { ref: '/g/a' })
    expect(one.root).toBe(ids.a)
    expect(one.nodes.map((n) => [n.path, n.depth])).toEqual([
      ['/g/a', 0],
      ['/g/b', 1],
      ['/g/d', 1],
    ])
    expect(one.edges).toEqual(
      expect.arrayContaining([
        { src: ids.a, dst: ids.b, type: 'depends_on' },
        { src: ids.d, dst: ids.a, type: 'refs' },
      ]),
    )
    expect(one.edges).toHaveLength(2)

    const two = core.getGraph(agent, { ref: ids.a, depth: 2 })
    expect(two.nodes.map((n) => n.path)).toEqual(['/g/a', '/g/b', '/g/d', '/g/c'])
    expect(two.edges).toContainEqual({ src: ids.b, dst: ids.c, type: 'link' })
  })

  it('向き・辺の種類・kind で絞れる', () => {
    const { core } = graphSetup()
    expect(core.getGraph(agent, { ref: '/g/a', direction: 'out', depth: 3 }).nodes.map((n) => n.path)).toEqual(['/g/a', '/g/b', '/g/c'])
    expect(core.getGraph(agent, { ref: '/g/a', direction: 'in' }).nodes.map((n) => n.path)).toEqual(['/g/a', '/g/d'])
    expect(core.getGraph(agent, { ref: '/g/a', depth: 3, types: ['depends_on'] }).nodes.map((n) => n.path)).toEqual(['/g/a', '/g/b'])
    // 起点は kind に合わなくても残す
    expect(core.getGraph(agent, { ref: '/g/a', depth: 3, kind: 'memory' }).nodes.map((n) => n.path)).toEqual(['/g/a', '/g/b', '/g/d', '/g/c'])
    expect(core.getGraph(agent, { ref: '/g/a', depth: 3, tags: ['area:x'] }).nodes.map((n) => n.path)).toEqual(['/g/a', '/g/b'])
  })

  it('limit で遠い段から切り、truncated と total_nodes で知らせる', () => {
    const { core } = graphSetup()
    const cut = core.getGraph(agent, { ref: '/g/a', depth: 2, limit: 2 })
    expect(cut.nodes.map((n) => n.path)).toEqual(['/g/a', '/g/b'])
    expect(cut).toMatchObject({ total_nodes: 4, truncated: true })
  })

  it('ref を省くと全体の概観。つながりの多い順で、孤立したノードは最後、保管済みは出さない', () => {
    const { core, ids } = graphSetup()
    const all = core.getGraph(agent, {})
    expect(all.root).toBeNull()
    expect(all.nodes[0]?.id).toBe(ids.a)
    expect(all.nodes.at(-1)?.id).toBe(ids.e)
    expect(all.nodes.map((n) => n.id)).not.toContain(ids.x)
    expect(all.nodes.every((n) => n.depth === undefined)).toBe(true)
    expect(all.edges).toHaveLength(3)
    expect(core.graphForWeb(human, { path_prefix: '/g', types: 'link' as never }).edges).toEqual([{ src: ids.b, dst: ids.c, type: 'link' }])
  })

  it('無い起点は NOT_FOUND（近いパスの候補付き）、段数の上限を超えると VALIDATION_FAILED', () => {
    const { core } = graphSetup()
    const missing = catchError(() => core.getGraph(agent, { ref: '/g/aa' }))
    expect(missing.code).toBe('NOT_FOUND')
    expect(catchError(() => core.getGraph(agent, { ref: '/g/a', depth: 4 })).code).toBe('VALIDATION_FAILED')
  })
})
