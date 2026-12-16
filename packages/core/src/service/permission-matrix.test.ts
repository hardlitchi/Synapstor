// 主体 × kind × 保護・状態・リース × 操作 の「直接反映 / 提案 / 拒否」の表（governance.ts と decisions §7・§21・§30・§33）。
// 正は今のコードの挙動。decisions の文面が触れていない・食い違う箇所は、表の行のコメントに「§ との差」として書く。
// 1 セルごとに新しい DB を作る（前のセルの書き込みや提案が判定に混ざらないように）。
import { isSynapstorError, parseActor, type Principal } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

const owner: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
const member: Principal = parseActor('human:bob', { sponsor: 'human:bob', isOwner: false })
/** ノードを作ったエージェント（人が作ったノードでは、作った人 alice の配下のエージェント）。 */
const self: Principal = parseActor('agent:alice.claude-code.mac', { sponsor: 'human:alice' })
/** 別メンバー（bob）配下のエージェント。 */
const other: Principal = parseActor('agent:bob.claude-code.mac', { sponsor: 'human:bob' })
/** 同じスポンサー（alice）配下の別のエージェント（§30 の同スポンサー共有を見るための 5 列目）。 */
const sibling: Principal = parseActor('agent:alice.gemini-cli.dev', { sponsor: 'human:alice' })

const ACTORS = { owner, member, self, other, sibling } as const
type ActorName = keyof typeof ACTORS
const COLUMNS: ActorName[] = ['owner', 'member', 'self', 'other', 'sibling']

/** A = 直接反映、P = 提案になる、X = 拒否（FORBIDDEN など）。 */
type Verdict = 'A' | 'P' | 'X'

function setup() {
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock: new ManualClock(), rateLimit: false })
  // users 台帳を作ってマルチユーザーの状態にする（/ops の作成制限などが台帳の有無で変わるため）
  core.ensureOwner('alice')
  core.registerUser(owner, { actor: 'bob' })
  return { core, repos }
}

function verdict(fn: () => { outcome: string }): Verdict {
  try {
    const out = fn()
    if (out.outcome === 'proposed') return 'P'
    return 'A'
  } catch (error) {
    if (isSynapstorError(error) && error.code === 'FORBIDDEN') return 'X'
    throw error
  }
}

function startSession(core: SynapstorCore, principal: Principal): string {
  return core.reportStatus(principal, { target: 'session', action: 'start', title: 'work' }).session.id
}

type Kind = 'spec' | 'adr' | 'memory' | 'task' | 'scratchpad' | 'project'

interface NodeCase {
  kind: Kind
  /** H = 人（owner）が作った、A = self のエージェントが作った。 */
  creator: 'H' | 'A'
  status: 'draft' | 'active'
  protected: boolean
  /** task の生きたリースを持つ主体。 */
  lease?: ActorName
  /** owner member self other sibling の順の判定（propose_mutation と archive_node の両方で同じになる）。 */
  expect: string
  note?: string
}

/**
 * 編集（propose_mutation の tags の変更）と保管（archive_node）の表。governance.ts の decide は change が mutate でも
 * archive でも同じ分岐を通るので、両方を同じ期待値で確かめる。
 */
const NODE_CASES: NodeCase[] = [
  // human_review（spec / adr / project）。人が作ったもの・現役のものはエージェントからは提案（§7）
  { kind: 'spec', creator: 'H', status: 'active', protected: false, expect: 'AAPPP' },
  { kind: 'spec', creator: 'A', status: 'active', protected: false, expect: 'AAPPP', note: '§7 の文面は「人が作った spec / adr」だけ。エージェントが作った現役のものも提案になる（builtin の description どおり）' },
  { kind: 'spec', creator: 'H', status: 'draft', protected: false, expect: 'AAPPP' },
  {
    kind: 'spec',
    creator: 'A',
    status: 'draft',
    protected: false,
    expect: 'AAAAA',
    note: '§ との差: エージェントが作った下書きの spec は、別メンバーのエージェント（other）も直接書ける。§30 の「別メンバーのエージェントからは proposed」は agent_owned にしか掛かっていない',
  },
  { kind: 'adr', creator: 'H', status: 'active', protected: false, expect: 'AAPPP' },
  { kind: 'adr', creator: 'A', status: 'active', protected: false, expect: 'AAPPP' },
  { kind: 'adr', creator: 'A', status: 'draft', protected: false, expect: 'AAAAA', note: 'spec の下書きと同じ' },
  { kind: 'project', creator: 'H', status: 'active', protected: false, expect: 'AAPPP' },
  { kind: 'project', creator: 'A', status: 'active', protected: false, expect: 'AAPPP' },
  { kind: 'project', creator: 'A', status: 'draft', protected: false, expect: 'AAAAA', note: 'spec の下書きと同じ（repos の変更だけは別に提案になる。下の操作表）' },

  // agent_owned（memory / scratchpad）。作成者と同じスポンサーの配下なら直接、別メンバーのエージェントは提案（§30）
  { kind: 'memory', creator: 'A', status: 'active', protected: false, expect: 'AAAPA' },
  {
    kind: 'memory',
    creator: 'H',
    status: 'active',
    protected: false,
    expect: 'AAAPA',
    note: '§ との差: 人が作った memory も、その人の配下のエージェントは直接書ける（node.sponsor = 作った人）。§7 は「エージェント自身の memory」、§30 は「エージェント同士」としか書いていない',
  },
  { kind: 'memory', creator: 'A', status: 'draft', protected: false, expect: 'AAAPA', note: 'agent_owned は status を見ない' },
  { kind: 'scratchpad', creator: 'A', status: 'active', protected: false, expect: 'AAAPA' },
  { kind: 'scratchpad', creator: 'H', status: 'active', protected: false, expect: 'AAAPA', note: 'memory と同じ' },

  // agent_owned（task）。同スポンサーの共有は無く、作成者か生きたリースの担当だけ（§21・§30）
  { kind: 'task', creator: 'A', status: 'active', protected: false, expect: 'AAAPP' },
  { kind: 'task', creator: 'H', status: 'active', protected: false, expect: 'AAPPP' },
  { kind: 'task', creator: 'A', status: 'active', protected: false, lease: 'other', expect: 'AAPAP', note: '§21: 担当が持ち主になり、作成者でも提案' },
  { kind: 'task', creator: 'A', status: 'active', protected: false, lease: 'self', expect: 'AAAPP' },
  { kind: 'task', creator: 'H', status: 'active', protected: false, lease: 'other', expect: 'AAPPP', note: '§21: 人が作った task は担当でも提案' },

  // protected はどの kind でもエージェントからは提案（§7）。人は直接
  ...(['spec', 'adr', 'memory', 'task', 'scratchpad', 'project'] as const).flatMap((kind) => [
    { kind, creator: 'A' as const, status: 'active' as const, protected: true, expect: 'AAPPP' },
    { kind, creator: 'H' as const, status: 'active' as const, protected: true, expect: 'AAPPP' },
  ]),
  { kind: 'task', creator: 'A', status: 'active', protected: true, lease: 'self', expect: 'AAPPP', note: '保護はリースの例外より先に効く' },
]

let pathSeq = 0
function prepareNode(core: SynapstorCore, c: NodeCase): { id: string; rev: number } {
  const creator = c.creator === 'H' ? owner : self
  const created = core.createNode(creator, { path: `/m/n${++pathSeq}`, kind: c.kind, tldr: 't', body: '# t\n', status: c.status })
  let rev = created.node.rev
  const id = created.node.id
  if (c.protected) rev = core.setProtected(owner, id, { protected: true, base_rev: rev }).node.rev
  if (c.lease) {
    const holder = ACTORS[c.lease]
    startSession(core, holder)
    rev = core.claimTask(holder, { ref: id }).node.rev
  }
  return { id, rev }
}

function label(c: NodeCase): string {
  return `${c.kind} / 作成 ${c.creator === 'H' ? '人' : 'エージェント'} / ${c.status}${c.protected ? ' / protected' : ''}${c.lease ? ` / 担当 ${c.lease}` : ''}`
}

describe('ノードの編集・保管: 主体 × kind × 作成者・状態・保護・リース', () => {
  for (const c of NODE_CASES) {
    it(`${label(c)} → ${c.expect}`, () => {
      const edits: Verdict[] = []
      const archives: Verdict[] = []
      for (const name of COLUMNS) {
        const principal = ACTORS[name]
        {
          const { core } = setup()
          const { id, rev } = prepareNode(core, c)
          edits.push(verdict(() => core.proposeMutation(principal, { ref: id, base_rev: rev, reason: 'matrix', tags: ['domain:matrix'] })))
        }
        {
          const { core } = setup()
          const { id, rev } = prepareNode(core, c)
          archives.push(verdict(() => core.archiveNode(principal, { ref: id, base_rev: rev, reason: 'matrix' })))
        }
      }
      expect({ edit: edits.join(''), archive: archives.join('') }).toEqual({ edit: c.expect, archive: c.expect })
    })
  }
})

interface OpCase {
  name: string
  expect: string
  run: (core: SynapstorCore, principal: Principal) => Verdict
  note?: string
}

function humanSpec(core: SynapstorCore, path = '/specs/a') {
  return core.createNode(owner, { path, kind: 'spec', tldr: 't', body: '# t\n', status: 'active' }).node
}

/** ガバナンスの外で、入口が主体で決め打ちしている操作の表（owner member self other sibling の順）。 */
const OP_CASES: OpCase[] = [
  {
    name: 'create_node（新規は誰でも直接）',
    expect: 'AAAAA',
    run: (core, p) => verdict(() => core.createNode(p, { path: '/notes/new', kind: 'spec', tldr: 't', body: '# t\n' })),
  },
  {
    name: 'create_node（protected つき）',
    expect: 'AAXXX',
    run: (core, p) => verdict(() => core.createNode(p, { path: '/notes/new', kind: 'spec', tldr: 't', body: '# t\n' }, { protected: true })),
  },
  {
    name: 'create_node（/ops 配下、マルチユーザー）',
    expect: 'AAXXX',
    note: '§30',
    run: (core, p) => verdict(() => core.createNode(p, { path: '/ops/rules', kind: 'memory', tldr: 't', body: '# t\n' })),
  },
  {
    name: 'propose_mutation の move で自分のノードを /ops 配下へ（マルチユーザー）',
    expect: 'AAXXX',
    note: '§30: 作成と同じく人だけ。以前は作成にしか検査が無く、作成者のエージェントは move で承認なしに置けた',
    run: (core, p) => {
      const node = core.createNode(p, { path: '/notes/m', kind: 'memory', tldr: 't', body: '# t\n' }).node
      return verdict(() => core.proposeMutation(p, { ref: node.id, base_rev: node.rev, reason: 'r', ops: [{ op: 'move', new_path: '/ops/agents/x' }] }))
    },
  },
  {
    name: 'create_node（別の人の個人パス /users/bob/ 配下）',
    expect: 'AAXAX',
    note: '§30: 個人パスに置けるのはその人の配下のエージェントだけ（bob 配下の other は置ける）',
    run: (core, p) => verdict(() => core.createNode(p, { path: '/users/bob/agents/x', kind: 'memory', tldr: 't', body: '# t\n' })),
  },
  {
    name: 'propose_mutation の move で自分のノードを別の人の個人パスへ',
    expect: 'AAXAX',
    note: '§30',
    run: (core, p) => {
      const node = core.createNode(p, { path: '/notes/u', kind: 'memory', tldr: 't', body: '# t\n' }).node
      return verdict(() => core.proposeMutation(p, { ref: node.id, base_rev: node.rev, reason: 'r', ops: [{ op: 'move', new_path: '/users/bob/notes/u' }] }))
    },
  },
  {
    name: 'create_node（/manual 配下、製品マニュアル）',
    expect: 'AAXXX',
    note: '§44: 同期（synapstor manual）だけが書く。単一利用でもエージェントは置けない',
    run: (core, p) => verdict(() => core.createNode(p, { path: '/manual/synapstor/x', kind: 'memory', tldr: 't', body: '# t\n' })),
  },
  {
    name: 'create_node（project に repos）',
    expect: 'AAXXX',
    note: '§21',
    run: (core, p) => verdict(() => core.createNode(p, { path: '/projects/w', kind: 'project', tldr: 't', body: '# t\n', repos: ['github.com/example/w'] })),
  },
  {
    name: 'propose_mutation で repos を変える（作成者の下書きの project でも）',
    expect: 'AAPPP',
    note: '§21: kind の既定に関わらずエージェントからは提案',
    run: (core, p) => {
      const node = core.createNode(self, { path: '/projects/w', kind: 'project', tldr: 't', body: '# t\n' }).node
      return verdict(() => core.proposeMutation(p, { ref: node.id, base_rev: node.rev, reason: 'r', repos: ['github.com/example/w'] }))
    },
  },
  {
    name: '人が引退させた memory を現役に戻す',
    expect: 'AAPPP',
    note: '§28: 作成者のエージェント・同スポンサーでも提案',
    run: (core, p) => {
      const node = core.createNode(self, { path: '/notes/r', kind: 'memory', tldr: 't', body: '# t\n' }).node
      const retired = core.proposeMutation(owner, { ref: node.id, base_rev: node.rev, status: 'deprecated', tags: ['lifecycle:obsolete'] })
      return verdict(() => core.proposeMutation(p, { ref: node.id, base_rev: retired.node.rev, reason: 'r', status: 'active', tags: [] }))
    },
  },
  {
    name: 'restore（保管済みを戻す）',
    expect: 'AAXXX',
    note: '§30: 人なら誰でも（オーナー限定ではない）',
    run: (core, p) => {
      const node = humanSpec(core)
      const archived = core.archiveNode(owner, { ref: node.id, base_rev: node.rev, reason: 'r' })
      return verdict(() => core.restoreNode(p, node.id, { base_rev: archived.node.rev, reason: 'back' }))
    },
  },
  {
    name: 'protect の切り替え',
    expect: 'AAXXX',
    note: '§7・§30',
    run: (core, p) => {
      const node = humanSpec(core)
      return verdict(() => core.setProtected(p, node.id, { protected: true, base_rev: node.rev }))
    },
  },
  {
    name: '提案の承認',
    expect: 'AAXXX',
    note: '§7・§30: 人なら誰でも',
    run: (core, p) => {
      const node = humanSpec(core)
      const proposal = core.proposeMutation(self, { ref: node.id, base_rev: node.rev, reason: 'r', tags: ['domain:x'] })
      return verdict(() => {
        const out = core.reviewProposal(p, proposal.revision.id, 'approve')
        expect(out.outcome).toBe('applied')
        return out
      })
    },
  },
  {
    name: '提案の却下',
    expect: 'AAXXX',
    run: (core, p) => {
      const node = humanSpec(core)
      const proposal = core.proposeMutation(self, { ref: node.id, base_rev: node.rev, reason: 'r', tags: ['domain:x'] })
      return verdict(() => {
        core.reviewProposal(p, proposal.revision.id, 'reject')
        return { outcome: 'applied' }
      })
    },
  },
  {
    name: '承認時の自動マージ（土台が head でない提案）',
    expect: 'AAXXX',
    note: '§33',
    run: (core, p) => {
      const node = core.createNode(owner, { path: '/specs/a', kind: 'spec', tldr: 't', body: '# t\n\n## 一\n\na\n\n## 二\n\nb\n', status: 'active' }).node
      const proposal = core.proposeMutation(self, { ref: node.id, base_rev: 1, reason: 'r', ops: [{ op: 'append', section: '一', text: 'x' }], tldr_unchanged_ack: true })
      core.proposeMutation(owner, { ref: node.id, base_rev: 1, ops: [{ op: 'append', section: '二', text: 'y' }], tldr_unchanged_ack: true })
      return verdict(() => {
        const out = core.reviewProposal(p, proposal.revision.id, 'approve')
        expect(out.outcome).toBe('merged')
        return { outcome: 'applied' }
      })
    },
  },
  {
    name: 'purge（完全に消す）',
    expect: 'AXXXX',
    note: '§35: オーナーだけ',
    run: (core, p) => {
      const node = humanSpec(core)
      const archived = core.archiveNode(owner, { ref: node.id, base_rev: node.rev, reason: 'r' })
      return verdict(() => {
        core.purgeNode(p, node.id, { base_rev: archived.node.rev, confirm_path: node.path, reason: 'gone' })
        return { outcome: 'applied' }
      })
    },
  },
  {
    name: 'move_node（Web の一括移動）',
    expect: 'AAXXX',
    note: '§31',
    run: (core, p) => {
      const node = humanSpec(core, '/notes/a')
      return verdict(() => {
        core.moveNode(p, node.id, { base_rev: node.rev, new_path: '/notes/b' })
        return { outcome: 'applied' }
      })
    },
  },
  {
    name: 'merge_nodes（まとめる）',
    expect: 'AAXXX',
    note: '§27',
    run: (core, p) => {
      const keep = humanSpec(core, '/specs/keep')
      const drop = humanSpec(core, '/specs/drop')
      return verdict(() => {
        core.mergeNodes(p, { keep: keep.id, keep_base_rev: keep.rev, drop: drop.id, drop_base_rev: drop.rev })
        return { outcome: 'applied' }
      })
    },
  },
  {
    name: 'claim_task（誰でも取れる。版はガバナンスを通さない）',
    expect: 'AAAAA',
    note: '§21',
    run: (core, p) => {
      const node = core.createNode(owner, { path: '/tasks/t', kind: 'task', tldr: 't', body: '# t\n' }).node
      startSession(core, p)
      return verdict(() => {
        core.claimTask(p, { ref: node.id })
        return { outcome: 'applied' }
      })
    },
  },
  {
    name: 'release_task（self が担当のリースを外す）',
    expect: 'AAAXX',
    note: '§21・§30: 人は強制解放できる。エージェントは自分の担当だけ（同スポンサーでも不可）',
    run: (core, p) => {
      const node = core.createNode(self, { path: '/tasks/t', kind: 'task', tldr: 't', body: '# t\n' }).node
      startSession(core, self)
      core.claimTask(self, { ref: node.id })
      return verdict(() => {
        core.releaseTask(p, { ref: node.id })
        return { outcome: 'applied' }
      })
    },
  },
]

describe('主体で決め打ちの操作', () => {
  for (const c of OP_CASES) {
    it(`${c.name} → ${c.expect}`, () => {
      const got = COLUMNS.map((name) => c.run(setup().core, ACTORS[name])).join('')
      expect(got).toBe(c.expect)
    })
  }
})
