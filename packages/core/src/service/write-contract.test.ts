// SynapstorCore の書き込み入口ごとの共通契約（版・change_log・rev の数、途中失敗の巻き戻し、冪等キー、作者、秘密）。
// core.ts を分ける・transaction の位置を動かすときに、どの入口もこの契約を黙って外れていないことを確かめる安全網。
// 数は「今のコードの仕様」を表 ENTRY_COUNTS に書き、入口ごとに違う理由をそこにコメントする。
import { isSynapstorError, parseActor, type Principal, type SynapstorError } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { openSqliteRepositories, type SqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

const alice: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
const aliceClaude: Principal = parseActor('agent:alice.claude-code.mac', { sponsor: 'human:alice' })

// 本物と同じ形の、使えない値（secrets.test.ts と同じ作り）
const FAKE_GITHUB = `ghp_${'a1B2c3D4e5'.repeat(4)}`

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

/** 書き込みが残す行の数。版・change_log・冪等キー・審査・リースの 5 つを見る（どれも 1 トランザクションで揃って増えるべきもの）。 */
interface Counts {
  revisions: number
  changeLog: number
  idempotency: number
  reviews: number
  leases: number
}

function counts(repos: SqliteRepositories): Counts {
  const n = (table: string) => (repos.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return { revisions: n('revisions'), changeLog: n('change_log'), idempotency: n('idempotency_keys'), reviews: n('reviews'), leases: n('task_leases') }
}

function delta(before: Counts, after: Counts): Counts {
  return {
    revisions: after.revisions - before.revisions,
    changeLog: after.changeLog - before.changeLog,
    idempotency: after.idempotency - before.idempotency,
    reviews: after.reviews - before.reviews,
    leases: after.leases - before.leases,
  }
}

function lastChangeKind(repos: SqliteRepositories): string {
  return (repos.db.prepare('SELECT kind FROM change_log ORDER BY seq DESC LIMIT 1').get() as { kind: string }).kind
}

function headRev(core: SynapstorCore, id: string): number {
  return core.getNode(alice, id).node.rev
}

// repos のメソッドを一時的に投げるものに差し替える。本体を変えずに「書き込みの最後の一手で落ちた」状況を作るため。
// afterEach で必ず戻す（同じ repos を後のテストで使わないが、差し替えの漏れを他の検証に持ち込まないように）
const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
})
function inject<T extends object, K extends keyof T>(target: T, method: K): void {
  const original = target[method]
  ;(target as Record<K, unknown>)[method] = () => {
    throw new Error(`injected failure in ${String(method)}`)
  }
  restores.push(() => {
    target[method] = original
  })
}

const BODY = '# メモ\n\n## 一\n\n最初の段。\n\n## 二\n\n次の段。\n'

/** 入口ごとに作る前提のノードと、その入口の 1 回の呼び出し。 */
interface Entry {
  name: string
  /** 1 回の呼び出しで増える行の数（今のコードの仕様）。 */
  expected: Counts
  /** 呼び出しの後の head の rev - 前の rev。 */
  revStep: number
  /** 最後に積まれる change_log の kind。 */
  changeKind: string
  /** 前提を作って、呼び出しを返す。id は rev を測るノード。 */
  prepare: (env: ReturnType<typeof setup>) => { id: string | null; call: () => unknown }
}

const NONE: Counts = { revisions: 0, changeLog: 0, idempotency: 0, reviews: 0, leases: 0 }
const ONE = (extra: Partial<Counts> = {}): Counts => ({ ...NONE, revisions: 1, changeLog: 1, ...extra })

function humanSpec(core: SynapstorCore, path = '/specs/a'): string {
  return core.createNode(alice, { path, kind: 'spec', tldr: '仕様', body: BODY, status: 'active' }).node.id
}

function startSession(core: SynapstorCore, principal: Principal): string {
  return core.reportStatus(principal, { target: 'session', action: 'start', title: 'work' }).session.id
}

/**
 * 入口ごとの数の表。違いの理由:
 * - create_node: 新しいノードは rev 1。前の rev が無いので revStep は「0 → 1」とみなして 1。
 * - propose（提案）: 版は積むが head は動かない（提案も rev を消費するが head の rev は進まない。decisions §6）。
 * - review approve（早送り）: 提案の版がそのまま head になるので版は増えない。審査が 1 行。rev は提案の rev に飛ぶ（ここでは +1）。
 * - review approve（自動マージ）: マージの版 M を 1 つ積む（§33）。rev は今の head の次（提案は既に r2 を消費済みで、M はその後ろに付く）。
 * - review reject: 版も head も変わらない。審査と change_log が 1 行ずつ。
 * - protect（既にその状態）: 何も積まない（待っている提案を無駄に衝突させないため）。
 * - claim_task: 担当の交代を内容の同じ版として 1 つ積む（§21）。リースは 1 タスク 1 行なので初回だけ 1 増える。
 * - claim_task（延長）: 版を作らない（§21）。
 * - release_task: 版 1、リースの行は消さず released_at を立てる（増えない）。
 * - merge_nodes: 残す側の propose と消す側の archive の 2 つの書き込み。
 * - create_node に idempotency_key: 冪等キーが同じトランザクションで 1 行。
 */
const ENTRIES: Entry[] = [
  {
    name: 'create_node',
    expected: ONE(),
    revStep: 1,
    changeKind: 'created',
    prepare: ({ core }) => ({ id: null, call: () => core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: '# x\n' }) }),
  },
  {
    name: 'create_node（idempotency_key つき）',
    expected: ONE({ idempotency: 1 }),
    revStep: 1,
    changeKind: 'created',
    prepare: ({ core }) => ({ id: null, call: () => core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: '# x\n', idempotency_key: 'k-create' }) }),
  },
  {
    name: 'create_node（claim つき）',
    expected: ONE({ leases: 1 }),
    revStep: 1,
    changeKind: 'created',
    prepare: ({ core }) => {
      startSession(core, aliceClaude)
      return { id: null, call: () => core.createNode(aliceClaude, { path: '/tasks/x', kind: 'task', tldr: 'x', body: '# x\n', claim: true }) }
    },
  },
  {
    name: 'create_quick_todo',
    expected: ONE(),
    revStep: 1,
    changeKind: 'created',
    prepare: ({ core }) => ({ id: null, call: () => core.createQuickTodo(alice, { text: '牛乳を買う' }) }),
  },
  {
    name: 'propose_mutation（直接反映）',
    expected: ONE({ idempotency: 1 }),
    revStep: 1,
    changeKind: 'updated',
    prepare: ({ core }) => {
      const id = core.createNode(aliceClaude, { path: '/notes/m', kind: 'memory', tldr: 'm', body: BODY }).node.id
      return { id, call: () => core.proposeMutation(aliceClaude, { ref: id, base_rev: 1, reason: 'r', ops: [{ op: 'append', section: '一', text: '足す。' }], tldr_unchanged_ack: true, idempotency_key: 'k-p' }) }
    },
  },
  {
    name: 'propose_mutation（提案になる）',
    expected: ONE({ idempotency: 1 }),
    revStep: 0,
    changeKind: 'proposed',
    prepare: ({ core }) => {
      const id = humanSpec(core)
      return { id, call: () => core.proposeMutation(aliceClaude, { ref: id, base_rev: 1, reason: 'r', tags: ['domain:x'], idempotency_key: 'k-p' }) }
    },
  },
  {
    name: 'propose_mutation（move）',
    expected: ONE(),
    revStep: 1,
    changeKind: 'moved',
    prepare: ({ core }) => {
      const id = core.createNode(aliceClaude, { path: '/notes/m', kind: 'memory', tldr: 'm', body: BODY }).node.id
      return { id, call: () => core.proposeMutation(aliceClaude, { ref: id, base_rev: 1, reason: 'r', ops: [{ op: 'move', new_path: '/notes/n' }] }) }
    },
  },
  {
    name: 'propose_mutation（引退 = status deprecated）',
    expected: ONE(),
    revStep: 1,
    changeKind: 'updated',
    prepare: ({ core }) => {
      const id = core.createNode(aliceClaude, { path: '/tasks/t', kind: 'task', tldr: 't', body: '# t\n' }).node.id
      return { id, call: () => core.proposeMutation(aliceClaude, { ref: id, base_rev: 1, reason: 'done', status: 'deprecated', tags: ['lifecycle:done'] }) }
    },
  },
  {
    name: 'archive_node',
    expected: ONE({ idempotency: 1 }),
    revStep: 1,
    changeKind: 'archived',
    prepare: ({ core }) => {
      const id = humanSpec(core)
      return { id, call: () => core.archiveNode(alice, { ref: id, base_rev: 1, reason: 'r', idempotency_key: 'k-a' }) }
    },
  },
  {
    name: 'restore',
    expected: ONE(),
    revStep: 1,
    changeKind: 'updated',
    prepare: ({ core }) => {
      const id = humanSpec(core)
      core.archiveNode(alice, { ref: id, base_rev: 1, reason: 'r' })
      return { id, call: () => core.restoreNode(alice, id, { base_rev: 2, reason: 'back' }) }
    },
  },
  {
    name: 'protect',
    expected: ONE(),
    revStep: 1,
    changeKind: 'updated',
    prepare: ({ core }) => {
      const id = humanSpec(core)
      return { id, call: () => core.setProtected(alice, id, { protected: true, base_rev: 1 }) }
    },
  },
  {
    name: 'protect（既にその状態）',
    expected: NONE,
    revStep: 0,
    changeKind: 'created',
    prepare: ({ core }) => {
      const id = humanSpec(core)
      return { id, call: () => core.setProtected(alice, id, { protected: false, base_rev: 1 }) }
    },
  },
  {
    name: 'move_node（Web の移動）',
    expected: ONE(),
    revStep: 1,
    changeKind: 'moved',
    prepare: ({ core }) => {
      const id = humanSpec(core, '/notes/a')
      return { id, call: () => core.moveNode(alice, id, { base_rev: 1, new_path: '/notes/b' }) }
    },
  },
  {
    name: 'merge_nodes',
    expected: { ...NONE, revisions: 2, changeLog: 2 },
    revStep: 1,
    changeKind: 'archived',
    prepare: ({ core }) => {
      const keep = humanSpec(core, '/specs/keep')
      const drop = humanSpec(core, '/specs/drop')
      return { id: keep, call: () => core.mergeNodes(alice, { keep, keep_base_rev: 1, drop, drop_base_rev: 1 }) }
    },
  },
  {
    name: 'review approve（早送り）',
    expected: { ...NONE, changeLog: 1, reviews: 1 },
    revStep: 1,
    changeKind: 'approved',
    prepare: ({ core }) => {
      const id = humanSpec(core)
      const proposal = core.proposeMutation(aliceClaude, { ref: id, base_rev: 1, reason: 'r', tags: ['domain:x'] })
      return { id, call: () => core.reviewProposal(alice, proposal.revision.id, 'approve') }
    },
  },
  {
    name: 'review approve（自動マージ）',
    expected: { ...NONE, revisions: 1, changeLog: 1, reviews: 1 },
    revStep: 1,
    changeKind: 'approved',
    prepare: ({ core }) => {
      const id = humanSpec(core)
      const proposal = core.proposeMutation(aliceClaude, { ref: id, base_rev: 1, reason: 'r', ops: [{ op: 'append', section: '一', text: '提案。' }], tldr_unchanged_ack: true })
      // 提案が r2 を消費したので、人の編集は r3。提案の土台（r1）はもう head ではないが、別の節なので重ならない
      core.proposeMutation(alice, { ref: id, base_rev: 1, ops: [{ op: 'append', section: '二', text: '人。' }], tldr_unchanged_ack: true })
      return { id, call: () => core.reviewProposal(alice, proposal.revision.id, 'approve') }
    },
  },
  {
    name: 'review reject',
    expected: { ...NONE, changeLog: 1, reviews: 1 },
    revStep: 0,
    changeKind: 'rejected',
    prepare: ({ core }) => {
      const id = humanSpec(core)
      const proposal = core.proposeMutation(aliceClaude, { ref: id, base_rev: 1, reason: 'r', tags: ['domain:x'] })
      return { id, call: () => core.reviewProposal(alice, proposal.revision.id, 'reject') }
    },
  },
  {
    name: 'claim_task',
    expected: ONE({ leases: 1 }),
    revStep: 1,
    changeKind: 'updated',
    prepare: ({ core }) => {
      startSession(core, aliceClaude)
      const id = core.createNode(aliceClaude, { path: '/tasks/t', kind: 'task', tldr: 't', body: '# t\n' }).node.id
      return { id, call: () => core.claimTask(aliceClaude, { ref: id }) }
    },
  },
  {
    name: 'claim_task（延長）',
    expected: NONE,
    revStep: 0,
    changeKind: 'updated',
    prepare: ({ core }) => {
      startSession(core, aliceClaude)
      const id = core.createNode(aliceClaude, { path: '/tasks/t', kind: 'task', tldr: 't', body: '# t\n' }).node.id
      core.claimTask(aliceClaude, { ref: id })
      return { id, call: () => core.claimTask(aliceClaude, { ref: id }) }
    },
  },
  {
    name: 'release_task',
    expected: ONE(),
    revStep: 1,
    changeKind: 'updated',
    prepare: ({ core }) => {
      startSession(core, aliceClaude)
      const id = core.createNode(aliceClaude, { path: '/tasks/t', kind: 'task', tldr: 't', body: '# t\n' }).node.id
      core.claimTask(aliceClaude, { ref: id })
      return { id, call: () => core.releaseTask(aliceClaude, { ref: id }) }
    },
  },
]

describe('(a) 1 回の呼び出しで積む行の数と rev', () => {
  it.each(ENTRIES.map((entry) => [entry.name, entry] as const))('%s', (_name, entry) => {
    const env = setup()
    const { id, call } = entry.prepare(env)
    const before = counts(env.repos)
    const revBefore = id ? headRev(env.core, id) : 0
    const result = call() as { node?: { id: string } }
    expect(delta(before, counts(env.repos))).toEqual(entry.expected)
    const measured = id ?? result.node!.id
    expect(headRev(env.core, measured) - revBefore).toBe(entry.revStep)
    expect(lastChangeKind(env.repos)).toBe(entry.changeKind)
  })
})

/**
 * 書き込みの最後の一手（change_log の追記、冪等キーの保存）で投げたとき、それまでに書いた版・head・審査・リースが
 * 1 行も残らないこと。change_log の追記はどの入口でも最後に近い所にあるので、ここで落とせば「途中まで書けた」状態を作れる。
 * 何も書かない入口（protect の既にその状態、claim の延長）は対象外。
 */
describe('(b) 途中で失敗したら何も残さない', () => {
  const writing = ENTRIES.filter((entry) => entry.expected.changeLog > 0)
  it.each(writing.map((entry) => [entry.name, entry] as const))('%s: change_log の追記で落ちる', (_name, entry) => {
    const env = setup()
    const { id, call } = entry.prepare(env)
    const before = counts(env.repos)
    const headBefore = id ? env.core.getNode(alice, id).node : null
    inject(env.repos.changeLog, 'append')
    expect(call).toThrow(/injected failure/)
    restores.pop()!()
    expect(counts(env.repos)).toEqual(before)
    if (id && headBefore) {
      const headAfter = env.core.getNode(alice, id).node
      expect({ rev: headAfter.rev, head: headAfter.head_revision_id, path: headAfter.path, status: headAfter.status, protected: headAfter.protected }).toEqual({
        rev: headBefore.rev,
        head: headBefore.head_revision_id,
        path: headBefore.path,
        status: headBefore.status,
        protected: headBefore.protected,
      })
    }
  })

  it.each(writing.filter((entry) => entry.expected.idempotency > 0).map((entry) => [entry.name, entry] as const))('%s: 冪等キーの保存で落ちる', (_name, entry) => {
    const env = setup()
    const { call } = entry.prepare(env)
    const before = counts(env.repos)
    inject(env.repos.idempotency, 'save')
    expect(call).toThrow(/injected failure/)
    restores.pop()!()
    expect(counts(env.repos)).toEqual(before)
  })

  it('提案の審査で落ちても、提案は proposed のまま（もう一度審査できる）', () => {
    const env = setup()
    const id = humanSpec(env.core)
    const proposal = env.core.proposeMutation(aliceClaude, { ref: id, base_rev: 1, reason: 'r', tags: ['domain:x'] })
    inject(env.repos.changeLog, 'append')
    expect(() => env.core.reviewProposal(alice, proposal.revision.id, 'approve')).toThrow(/injected failure/)
    restores.pop()!()
    expect(env.repos.revisions.findById(proposal.revision.id)?.state).toBe('proposed')
    expect(env.core.reviewProposal(alice, proposal.revision.id, 'approve').outcome).toBe('applied')
  })

  it('claim_task で落ちたら、リースも取れていない', () => {
    const env = setup()
    startSession(env.core, aliceClaude)
    const id = env.core.createNode(aliceClaude, { path: '/tasks/t', kind: 'task', tldr: 't', body: '# t\n' }).node.id
    inject(env.repos.changeLog, 'append')
    expect(() => env.core.claimTask(aliceClaude, { ref: id })).toThrow(/injected failure/)
    restores.pop()!()
    expect(env.repos.leases.find(id, new Date().toISOString())).toBeNull()
  })
})

describe('(c) 同じ idempotency_key の再送', () => {
  // 冪等キーを受け取る入口は create_node / propose_mutation / archive_node の 3 つだけ（restore・protect・審査・claim・release は受け取らない）
  const keyed = ENTRIES.filter((entry) => entry.expected.idempotency > 0)
  it.each(keyed.map((entry) => [entry.name, entry] as const))('%s: replayed が返り、何も増えず rev も進まない', (_name, entry) => {
    const env = setup()
    const { id, call } = entry.prepare(env)
    const first = call() as { replayed: boolean; node: { id: string; rev: number }; revision: { id: string } }
    expect(first.replayed).toBe(false)
    const before = counts(env.repos)
    const rev = headRev(env.core, id ?? first.node.id)
    const second = call() as typeof first
    expect(second.replayed).toBe(true)
    expect(second.revision.id).toBe(first.revision.id)
    expect(second.node.rev).toBe(first.node.rev)
    expect(counts(env.repos)).toEqual(before)
    expect(headRev(env.core, id ?? first.node.id)).toBe(rev)
  })

  it('同じ key で中身が違えば VALIDATION_FAILED で、何も書かない', () => {
    const env = setup()
    env.core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: '# x\n', idempotency_key: 'k' })
    const before = counts(env.repos)
    const error = catchError(() => env.core.createNode(aliceClaude, { path: '/notes/y', kind: 'memory', tldr: 'y', body: '# y\n', idempotency_key: 'k' }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(counts(env.repos)).toEqual(before)
  })

  it('失敗した要求は key を残さない（直して同じ key で送り直せる）', () => {
    const env = setup()
    const bad = catchError(() => env.core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: `# x\n${FAKE_GITHUB}\n`, idempotency_key: 'k' }))
    expect(bad.code).toBe('VALIDATION_FAILED')
    expect(counts(env.repos).idempotency).toBe(0)
    expect(env.core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: '# x\n', idempotency_key: 'k' }).replayed).toBe(false)
  })
})

describe('(d) 作者は principal から決まり、入力の author 系の値は無視する', () => {
  // 入力のスキーマは z.object（strip）なので、知らないキーは黙って落ちる。落ちずに使われたら作者の詐称になる
  const forged = { author: 'human:mallory', sponsor: 'human:mallory', created_by: 'human:mallory', reviewer: 'human:mallory' }
  const forgedBody = '# x\n\nauthor: human:mallory\nsponsor: human:mallory\ncreated_by: human:mallory\n'

  function expectAuthor(repos: SqliteRepositories, core: SynapstorCore, nodeId: string, revisionId: string, principal: Principal, creator: Principal = principal) {
    const revision = repos.revisions.findById(revisionId)!
    expect(revision.author).toBe(principal.actor)
    expect(revision.sponsor).toBe('human:alice')
    const node = core.getNode(alice, nodeId).node
    expect(node.created_by).toBe(creator.actor)
    expect(node.sponsor).toBe('human:alice')
  }

  it('create_node', () => {
    const { core, repos } = setup()
    const out = core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: forgedBody, ...forged } as never)
    expectAuthor(repos, core, out.node.id, out.revision.id, aliceClaude)
    expect(out.node.author).toBe(aliceClaude.actor)
  })

  it('create_quick_todo', () => {
    const { core, repos } = setup()
    const out = core.createQuickTodo(alice, { text: '買う', ...forged } as never)
    expectAuthor(repos, core, out.node.id, out.revision.id, alice)
  })

  it('propose_mutation（直接反映と提案の両方）', () => {
    const { core, repos } = setup()
    const own = core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: '# x\n' }).node.id
    const applied = core.proposeMutation(aliceClaude, { ref: own, base_rev: 1, reason: 'r', ops: [{ op: 'replace_body', text: forgedBody }], tldr_unchanged_ack: true, ...forged } as never)
    expect(applied.outcome).toBe('applied')
    expectAuthor(repos, core, own, applied.revision.id, aliceClaude)
    expect(applied.node.author).toBe(aliceClaude.actor)

    const spec = humanSpec(core)
    const proposed = core.proposeMutation(aliceClaude, { ref: spec, base_rev: 1, reason: 'r', tags: ['domain:x'], ...forged } as never)
    expect(proposed.outcome).toBe('proposed')
    expectAuthor(repos, core, spec, proposed.revision.id, aliceClaude, alice)
  })

  it('archive_node', () => {
    const { core, repos } = setup()
    const own = core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: '# x\n' }).node.id
    const out = core.archiveNode(aliceClaude, { ref: own, base_rev: 1, reason: 'r', ...forged } as never)
    expectAuthor(repos, core, own, out.revision.id, aliceClaude)
  })

  it('審査: 承認した head の作者は提案者、審査者は principal（入力の reviewer は使わない）', () => {
    const { core, repos } = setup()
    const spec = humanSpec(core)
    const proposal = core.proposeMutation(aliceClaude, { ref: spec, base_rev: 1, reason: 'r', tags: ['domain:x'] })
    core.reviewProposal(alice, proposal.revision.id, 'approve', { comment: 'ok', ...forged } as never)
    expect(core.getNode(alice, spec).node.author).toBe(aliceClaude.actor)
    const review = repos.db.prepare('SELECT reviewer FROM reviews WHERE revision_id = ?').get(proposal.revision.id) as { reviewer: string }
    expect(review.reviewer).toBe(alice.actor)
  })

  it('claim_task / release_task', () => {
    const { core, repos } = setup()
    startSession(core, aliceClaude)
    const id = core.createNode(aliceClaude, { path: '/tasks/t', kind: 'task', tldr: 't', body: '# t\n' }).node.id
    core.claimTask(aliceClaude, { ref: id, ...forged } as never)
    expect(repos.revisions.findById(core.getNode(alice, id).node.head_revision_id)!.author).toBe(aliceClaude.actor)
    core.releaseTask(aliceClaude, { ref: id, ...forged } as never)
    expect(repos.revisions.findById(core.getNode(alice, id).node.head_revision_id)!.author).toBe(aliceClaude.actor)
  })
})

describe('(e) 秘密の検査は create 以外の入口でも効く', () => {
  function expectRejected(env: ReturnType<typeof setup>, fn: () => unknown) {
    const before = counts(env.repos)
    const error = catchError(fn)
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(JSON.stringify(error.extra)).not.toContain(FAKE_GITHUB)
    expect(counts(env.repos)).toEqual(before)
  }

  it('create_node（基準）', () => {
    const env = setup()
    expectRejected(env, () => env.core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: `# x\n${FAKE_GITHUB}\n` }))
  })

  it('propose_mutation: 本文・tldr・title（直接反映になる場合も、提案になる場合も）', () => {
    const env = setup()
    const own = env.core.createNode(aliceClaude, { path: '/notes/x', kind: 'memory', tldr: 'x', body: '# x\n' }).node.id
    const spec = humanSpec(env.core)
    for (const ref of [own, spec]) {
      expectRejected(env, () => env.core.proposeMutation(aliceClaude, { ref, base_rev: 1, reason: 'r', ops: [{ op: 'append', text: FAKE_GITHUB }], tldr_unchanged_ack: true }))
      expectRejected(env, () => env.core.proposeMutation(aliceClaude, { ref, base_rev: 1, reason: 'r', tldr: `t ${FAKE_GITHUB}` }))
      expectRejected(env, () => env.core.proposeMutation(aliceClaude, { ref, base_rev: 1, reason: 'r', title: FAKE_GITHUB }))
    }
    // 人の Web の編集も同じ
    expectRejected(env, () => env.core.proposeMutation(alice, { ref: spec, base_rev: 1, ops: [{ op: 'replace_body', text: `# a\n${FAKE_GITHUB}\n` }], tldr_unchanged_ack: true }))
  })

  it('create_quick_todo', () => {
    const env = setup()
    expectRejected(env, () => env.core.createQuickTodo(alice, { text: `鍵 ${FAKE_GITHUB}` }))
  })

  it('merge_nodes（人が画面で書いた本文）', () => {
    const env = setup()
    const keep = humanSpec(env.core, '/specs/keep')
    const drop = humanSpec(env.core, '/specs/drop')
    expectRejected(env, () => env.core.mergeNodes(alice, { keep, keep_base_rev: 1, drop, drop_base_rev: 1, body: `# k\n${FAKE_GITHUB}\n` }))
  })
})
