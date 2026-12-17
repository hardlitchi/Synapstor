import { isSynapstorError, parseActor, type Principal, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'
import { moveOrder, rewriteForMove } from './move.js'

/**
 * 人の移動（decisions §31）の契約。
 * - 下のノードもまとめて移し、移したノードを指すリンク（絶対・wikilink・ずれる相対）を書き換える。全部で 1 トランザクション
 * - dry_run は書かない。ぶつかるパス・上限・確かめの要る警告があれば、何も書かずに止める
 * - 古いパスで引くと NOT_FOUND に移動先が付く（転送は持たない）
 * - エージェントは使えない
 */

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

function setup(rateLimit: false | { writesPerMinute: number } = false) {
  const clock = new ManualClock()
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit })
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

function make(core: SynapstorCore, path: string, body = `# ${path}\n`, who: Principal = human) {
  return core.createNode(who, { path, kind: 'memory', status: 'active', tldr: path, body }).node
}

describe('まとめて移す', () => {
  it('下のノードも移し、絶対・wikilink・ずれる相対のリンクを書き換え、木の中の相対リンクはそのまま', () => {
    const { core } = setup()
    const root = make(core, '/team/guide', '# ガイド\n\n[手順](./guide/setup) と [外](./other)\n')
    const child = make(core, '/team/guide/setup', '# 手順\n\n[親へ](../guide) [兄弟](./faq)\n')
    make(core, '/team/guide/faq')
    make(core, '/team/other')
    const ref = make(core, '/notes/a', '# 参照\n\n[ガイド](/team/guide#節) [[team/guide/setup]] `[コード](/team/guide)`\n[id](synapstor://node/x)\n')

    const result = core.moveNode(human, root.id, { base_rev: root.rev, new_path: '/handbook/guide' })
    expect(result.applied).toBe(true)
    expect(result.plan.moves.map((m) => `${m.from}→${m.to}`)).toEqual([
      '/team/guide→/handbook/guide',
      '/team/guide/faq→/handbook/guide/faq',
      '/team/guide/setup→/handbook/guide/setup',
    ])
    expect(result.plan.rewrites.map((r) => r.path)).toEqual(['/notes/a'])

    // 木の中の相対リンクは同じだけ動いたので触らない。木の外への相対リンクは新しい位置から計算し直す
    const movedRoot = core.getNode(human, root.id)
    expect(movedRoot.node.path).toBe('/handbook/guide')
    expect(movedRoot.body).toBe('# ガイド\n\n[手順](./guide/setup) と [外](../team/other)\n')
    expect(core.getNode(human, child.id).body).toBe('# 手順\n\n[親へ](../guide) [兄弟](./faq)\n')
    // コードの中と synapstor:// は触らない
    expect(core.getNode(human, ref.id).body).toBe('# 参照\n\n[ガイド](/handbook/guide#節) [[handbook/guide/setup]] `[コード](/team/guide)`\n[id](synapstor://node/x)\n')
    // 被リンクは新しいパスのノードに付いたまま
    expect(core.getNode(human, root.id).backlinks.map((b) => b.path)).toContain('/notes/a')
    expect(result.rev).toBe(root.rev + 1)
  })

  it('古いパスで引くと、移動先を NOT_FOUND に添える', () => {
    const { core } = setup()
    const node = make(core, '/a/old')
    core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/b/new', confirm: true })
    const error = catchError(() => core.fetchNode(agent, { ref: '/a/old' }))
    expect(error.code).toBe('NOT_FOUND')
    expect(error.hint).toContain('/b/new')
    expect(error.extra.moved?.node_id).toBe(node.id)
    // もう一度移すと、今のパスを返す（A → B → C）
    core.moveNode(human, node.id, { base_rev: node.rev + 1, new_path: '/c/new', confirm: true })
    expect(catchError(() => core.fetchNode(agent, { ref: '/a/old' })).extra.moved?.path).toBe('/c/new')
  })

  it('dry_run は書かない', () => {
    const { core } = setup()
    const node = make(core, '/x/one')
    make(core, '/x/one/two')
    const result = core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/y/one', dry_run: true })
    expect(result.applied).toBe(false)
    expect(result.plan.moves).toHaveLength(2)
    expect(core.getNode(human, node.id).node.path).toBe('/x/one')
  })

  it('行き先が使われていれば、何も書かずに止める（下のノードの行き先でも）', () => {
    const { core } = setup()
    const node = make(core, '/x/one', '# one\n\n[two](/x/one/two)\n')
    make(core, '/x/one/two')
    const taken = make(core, '/y/one/two')
    const ref = make(core, '/r', '[one](/x/one)\n')
    const plan = core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/y/one', dry_run: true }).plan
    expect(plan.blocked).toEqual([{ from: '/x/one/two', to: '/y/one/two', existing_id: taken.id }])
    const error = catchError(() => core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/y/one' }))
    expect(error.code).toBe('VALIDATION_FAILED')
    // 1 トランザクションなので、先に動くはずだった親も参照元もそのまま
    expect(core.getNode(human, node.id).node.path).toBe('/x/one')
    expect(core.getNode(human, ref.id).node.rev).toBe(ref.rev)
  })

  it('古いパスと新しいパスが重なる移動（/p/q → /p）も一意制約に当たらない', () => {
    const { core } = setup()
    const q = make(core, '/p/q')
    make(core, '/p/q/q')
    make(core, '/p/q/z')
    make(core, '/p/q/q/z')
    const result = core.moveNode(human, q.id, { base_rev: q.rev, new_path: '/p', confirm: true })
    expect(result.applied).toBe(true)
    expect(core.listTree(human, { parent: '/p' }).children.map((i) => i.path).sort()).toEqual(['/p/q', '/p/z'])
  })

  it('子を残す移動では、残した子への相対リンクを計算し直し、残る数を返す', () => {
    const { core } = setup()
    const node = make(core, '/x/one', '[two](./one/two)\n')
    const child = make(core, '/x/one/two')
    const result = core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/y/one', with_children: false })
    expect(result.plan.children_left).toBe(1)
    expect(core.getNode(human, child.id).node.path).toBe('/x/one/two')
    expect(core.getNode(human, node.id).body).toBe('[two](../x/one/two)\n')
  })

  it('rewrite_links: false ならリンクは書き換えない', () => {
    const { core } = setup()
    const node = make(core, '/x/one')
    const ref = make(core, '/r', '[one](/x/one)\n')
    const result = core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/y/one', rewrite_links: false })
    expect(result.plan.rewrites).toEqual([])
    expect(core.getNode(human, ref.id).body).toBe('[one](/x/one)\n')
  })

  it('自分の下へは移せない。同じパスも拒む', () => {
    const { core } = setup()
    const node = make(core, '/x/one')
    expect(catchError(() => core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/x/one/two' })).code).toBe('VALIDATION_FAILED')
    expect(catchError(() => core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/x/one' })).code).toBe('VALIDATION_FAILED')
    // 子を残すなら自分の下へも移せる
    expect(core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/x/one/two', with_children: false }).applied).toBe(true)
  })

  it('下のノードのパスが上限を超えるなら拒む', () => {
    const { core } = setup()
    const node = make(core, '/a')
    make(core, `/a/${'b/'.repeat(13)}c`)
    const error = catchError(() => core.moveNode(human, node.id, { base_rev: node.rev, new_path: '/x/y/z/w', confirm: true }))
    expect(error.code).toBe('VALIDATION_FAILED')
  })

  it('入口のパスと担当中のタスクは confirm が要る', () => {
    const { core } = setup()
    const entry = make(core, '/projects/demo/knowledge/index')
    const plan = core.moveNode(human, entry.id, { base_rev: entry.rev, new_path: '/projects/demo/knowledge/top', dry_run: true }).plan
    expect(plan.warnings.map((w) => [w.code, w.confirm])).toEqual([['entry_path', true]])
    expect(catchError(() => core.moveNode(human, entry.id, { base_rev: entry.rev, new_path: '/projects/demo/knowledge/top' })).code).toBe('VALIDATION_FAILED')
    expect(core.moveNode(human, entry.id, { base_rev: entry.rev, new_path: '/projects/demo/knowledge/top', confirm: true }).applied).toBe(true)

    const session = core.reportStatus(agent, { target: 'session', action: 'start', title: 'w' }).session.id
    const task = core.createNode(agent, { path: '/projects/demo/tasks/t', kind: 'task', status: 'active', tldr: 't', body: '# t\n', claim: true }).node
    void session
    const taskPlan = core.moveNode(human, task.id, { base_rev: task.rev, new_path: '/projects/demo/tasks/u', dry_run: true }).plan
    expect(taskPlan.warnings.some((w) => w.code === 'live_lease' && w.confirm)).toBe(true)
  })

  it('承認待ちの変更提案があれば警告する（止めはしない）', () => {
    const { core } = setup()
    const spec = core.createNode(human, { path: '/specs/a', kind: 'spec', status: 'active', tldr: 'a', body: '# a\n' }).node
    core.proposeMutation(agent, { ref: spec.id, base_rev: spec.rev, reason: 'r', ops: [{ op: 'append', text: 'x' }], tldr_unchanged_ack: true })
    const result = core.moveNode(human, spec.id, { base_rev: spec.rev, new_path: '/specs/b' })
    expect(result.plan.warnings.map((w) => w.code)).toEqual(['pending_proposals'])
    expect(result.applied).toBe(true)
  })

  it('レート制限に数えない（書き込み 30 回/分を超える件数でも途中で止まらない）', () => {
    const { core } = setup({ writesPerMinute: 1000 })
    const node = make(core, '/big')
    for (let i = 0; i < 40; i++) make(core, `/big/n${i}`)
    const limited = new SynapstorCore({ repos: core.repos, clock: core.clock, rateLimit: { writesPerMinute: 3 } })
    expect(limited.moveNode(human, node.id, { base_rev: node.rev, new_path: '/huge', confirm: true }).plan.moves).toHaveLength(41)
  })

  it('エージェントは使えない', () => {
    const { core } = setup()
    const node = make(core, '/x/one', '#\n', agent)
    expect(catchError(() => core.moveNode(agent, node.id, { base_rev: node.rev, new_path: '/y' })).code).toBe('FORBIDDEN')
  })
})

describe('部品', () => {
  it('moveOrder: 浅くする移動は浅い順、深くする移動は深い順', () => {
    const items = [{ path: '/p/q' }, { path: '/p/q/q/z' }, { path: '/p/q/z' }]
    expect(moveOrder(items, '/p/q', '/p').map((i) => i.path)).toEqual(['/p/q', '/p/q/z', '/p/q/q/z'])
    expect(moveOrder(items, '/p/q', '/p/q2/r').map((i) => i.path)).toEqual(['/p/q/q/z', '/p/q/z', '/p/q'])
  })

  it('rewriteForMove: .md と #節を残し、届くままの相対リンクは触らない', () => {
    const moved = new Map([['/a/b', '/c/d/b'], ['/a/b/c', '/c/d/b/c']])
    const out = rewriteForMove('[x](../z.md#h) [y](./b/c) [w](https://e.x/a) [v](#top)', { from: '/a/b', to: '/c/d/b' }, moved)
    expect(out.body).toBe('[x](../../z.md#h) [y](./b/c) [w](https://e.x/a) [v](#top)')
    expect(out.links).toBe(1)
  })
})
