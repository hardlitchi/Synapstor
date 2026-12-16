import { isSynapstorError, LIMITS, parseActor, type Principal, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import type { Repositories } from '../repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * 複数のエージェントで作業を分けるための仕組み（decisions §21）:
 *   1. project の repos と、report_status の project（git の remote）の照合
 *   2. タスクのリース（claim_task / release_task）と、agent_owned の編集権の例外
 *   3. path の一意（アプリの確認をすり抜けた一意制約違反の扱い）
 * 別プロセスからの同時書き込みは db/concurrency.test.ts。
 */

const human = parseActor('human:synaps')
const agentA = parseActor('agent:claude-code.laptop')
const agentB = parseActor('agent:gemini-cli.server')

function setup(options: { projectAutoCreate?: boolean; repos?: Repositories } = {}) {
  const clock = new ManualClock()
  const repos = options.repos ?? openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: false, projectAutoCreate: options.projectAutoCreate })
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

function startSession(core: SynapstorCore, principal: Principal, title = 'work'): string {
  return core.reportStatus(principal, { target: 'session', action: 'start', title }).session.id
}

const MINUTE = 60_000

// =============================================================================
// 1. プロジェクトの解決
// =============================================================================

describe('project の repos', () => {
  it('どんな書きかたの URL でも正規化して持ち、report_status の project はそれに寄る', () => {
    const { core } = setup()
    const project = core.createNode(human, {
      path: '/projects/widget',
      kind: 'project',
      tldr: '作業ログ',
      repos: ['git@github.com:example/Widget.git', 'https://github.com/example/widget-mcp'],
      body: '# widget\n',
    })
    expect(project.node.repos).toEqual(['github.com/example/widget', 'github.com/example/widget-mcp'])

    for (const remote of ['https://synaps:ghp_x@github.com/example/widget.git', 'ssh://git@GitHub.com:22/example/Widget', 'github.com/example/widget-mcp']) {
      const started = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', project: remote })
      expect(started.node?.id).toBe(project.node.id)
      core.reportStatus(agentA, { target: 'session', action: 'end', session_id: started.session.id })
    }
    // 照合に使った URL の資格情報は、どこにも残らない
    expect(JSON.stringify(core.repos.nodes.findById(project.node.id))).not.toContain('ghp_x')
  })

  it('repos と slug が違っても repos で寄る（重複した project を作らない）', () => {
    const { core } = setup({ projectAutoCreate: true })
    const project = core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', repos: ['https://github.com/example/worklog'], body: '# x\n' })
    const started = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', project: 'git@github.com:example/worklog.git' })
    expect(started.node?.id).toBe(project.node.id)
    expect(core.repos.nodes.listByKind('project', ['draft', 'active'])).toHaveLength(1)
  })

  it('既定では当たらない project を作らず、候補を返す。フックからは紐付けずに始める', () => {
    const { core } = setup()
    const widget = core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', repos: ['github.com/example/widget'], body: '# x\n' })
    core.createNode(human, { path: '/projects/sandbox', kind: 'project', tldr: 'x', body: '# x\n' })

    const error = catchError(() =>
      core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', project: 'https://user:secret@github.com/example/widgett.git' }),
    )
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.extra.did_you_mean?.[0]).toBe('/projects/widget')
    expect(error.extra.issues?.some((issue) => issue.message.includes(widget.node.id) && issue.message.includes('github.com/example/widget'))).toBe(true)
    // 受け取った URL の資格情報はエラーにも出さない
    expect(JSON.stringify(error.toJSON())).not.toContain('secret')
    expect(core.repos.nodes.listByKind('project', ['draft', 'active'])).toHaveLength(2)
    expect(core.repos.sessions.list({ limit: 10 })).toHaveLength(0)

    const viaHook = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', project: 'https://github.com/example/widgett' }, { source: 'hook' })
    expect(viaHook.node).toBeNull()
    expect(viaHook.session.project_ref).toBeNull()
  })

  it('repos を持たない project は、これまでどおりタグとパスで引ける（移行前のデータ）', () => {
    const { core } = setup()
    const byTag = core.createNode(human, { path: '/work/vellum', kind: 'project', tldr: 'x', tags: ['repo:github.com/hardlitchi/vellum'], body: '# x\n' })
    const byPath = core.createNode(human, { path: '/projects/notes', kind: 'project', tldr: 'x', body: '# x\n' })
    expect(core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', project: 'https://github.com/hardlitchi/vellum.git' }).node?.id).toBe(byTag.node.id)
    expect(core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', project: 'git@github.com:someone/notes.git' }).node?.id).toBe(byPath.node.id)
  })

  it('repos を持つ project には、パスの一致だけでは寄せない（別のリポジトリを取り違えない）', () => {
    const { core } = setup()
    core.createNode(human, { path: '/projects/tool', kind: 'project', tldr: 'x', repos: ['github.com/a/tool'], body: '# x\n' })
    expect(catchError(() => core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', project: 'https://github.com/b/tool' })).code).toBe(
      'VALIDATION_FAILED',
    )
  })

  it('1 つのリポジトリは生きている 1 つのノードにだけ属する。保管すれば手放す', () => {
    const { core } = setup()
    const first = core.createNode(human, { path: '/projects/a', kind: 'project', tldr: 'x', repos: ['github.com/o/r'], body: '# x\n' })
    const error = catchError(() => core.createNode(human, { path: '/projects/b', kind: 'project', tldr: 'x', repos: ['git@github.com:o/R.git'], body: '# x\n' }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.extra.issues?.[0]?.message).toContain(first.node.id)

    core.archiveNode(human, { ref: first.node.id, base_rev: first.node.rev, reason: '移す' })
    const second = core.createNode(human, { path: '/projects/b', kind: 'project', tldr: 'x', repos: ['git@github.com:o/R.git'], body: '# x\n' })
    expect(core.repos.nodes.findByRepoKey('github.com/o/r')?.id).toBe(second.node.id)
  })

  it('repos は project / app だけ。読めない URL は断る', () => {
    const { core } = setup()
    expect(catchError(() => core.createNode(human, { path: '/t', kind: 'task', tldr: 'x', repos: ['github.com/o/r'], body: 'x' })).extra.issues?.[0]?.path).toBe('repos')
    expect(catchError(() => core.createNode(human, { path: '/p', kind: 'project', tldr: 'x', repos: ['not a url'], body: 'x' })).extra.issues?.[0]?.path).toBe('repos.0')
  })

  it('エージェントの repos の追加は提案になり、承認で効く（版の履歴と差分に残る）', () => {
    const { core } = setup()
    const project = core.createNode(human, { path: '/projects/widget', kind: 'project', tldr: 'x', body: '# x\n' })
    const proposal = core.proposeMutation(agentA, { ref: project.node.id, base_rev: 1, reason: 'remote を結び付ける', repos: ['https://github.com/example/worklog.git'] })
    expect(proposal.outcome).toBe('proposed')
    expect(core.repos.nodes.findByRepoKey('github.com/example/worklog')).toBeNull()

    core.reviewProposal(human, proposal.revision.id, 'approve')
    expect(core.repos.nodes.findByRepoKey('github.com/example/worklog')?.id).toBe(project.node.id)
    const diff = core.diffRevisions(human, { ref: project.node.id, from: 1 })
    expect(diff.meta_changes).toEqual([{ field: 'repos', before: null, after: ['github.com/example/worklog'] }])
  })

  it('エージェントは repos を直接付けられない（作成時は断り、変更は自分の下書きでも提案になる）', () => {
    const { core } = setup()
    // 先に付けたもの勝ちで、人の project に来るはずの報告を横取りできないように
    expect(catchError(() => core.createNode(agentA, { path: '/projects/squat', kind: 'project', tldr: 'x', repos: ['github.com/example/widget'], body: 'x' })).code).toBe('FORBIDDEN')
    const own = core.createNode(agentA, { path: '/projects/squat', kind: 'project', tldr: 'x', body: 'x' })
    expect(core.proposeMutation(agentA, { ref: own.node.id, base_rev: 1, reason: 'x', tldr: 'y' }).outcome).toBe('applied')
    const proposal = core.proposeMutation(agentA, { ref: own.node.id, base_rev: 2, reason: 'x', repos: ['github.com/example/widget'] })
    expect(proposal.outcome).toBe('proposed')
    expect(proposal.governance.reason).toContain('repos')
    // 照合に使う従来の `repo:` タグも同じ扱い
    expect(catchError(() => core.createNode(agentA, { path: '/projects/squat2', kind: 'project', tldr: 'x', tags: ['repo:github.com/a/b'], body: 'x' })).code).toBe('FORBIDDEN')
    expect(core.proposeMutation(agentA, { ref: own.node.id, base_rev: 2, reason: 'x', tags: ['repo:github.com/example/widget'] }).outcome).toBe('proposed')
  })

  it('自動作成を有効にすると、作る project に repos を入れる', () => {
    const { core } = setup({ projectAutoCreate: true })
    const started = core.reportStatus(agentA, { target: 'session', action: 'start', title: 'x', project: 'git@github.com:o/New-Repo.git' })
    const node = core.repos.nodes.findById(started.node!.id)!
    expect(node).toMatchObject({ path: '/projects/new-repo', repos: ['github.com/o/new-repo'], tags: [] })
    expect(core.describeSchema(agentA).coordination.project_auto_create).toBe(true)
  })
})

// =============================================================================
// 2. タスクのリース
// =============================================================================

function taskSetup() {
  const ctx = setup()
  const task = ctx.core.createNode(agentA, { path: '/projects/x/tasks/login', kind: 'task', tldr: 'ログイン', status: 'active', body: '# login\n' })
  const sessionA = startSession(ctx.core, agentA)
  const sessionB = startSession(ctx.core, agentB)
  return { ...ctx, taskId: task.node.id, sessionA, sessionB }
}

describe('claim_task / release_task', () => {
  it('取得すると担当とリース期限が付き、版の履歴に残る。期限内は他のセッションの取得を断る', () => {
    const { core, clock, taskId, sessionA, sessionB } = taskSetup()
    const claimed = core.claimTask(agentA, { ref: taskId, session_id: sessionA, lease_minutes: 30 })
    expect(claimed).toMatchObject({ outcome: 'claimed', previous: null, revision_rev: 2 })
    expect(claimed.lease).toMatchObject({ session_id: sessionA, actor: agentA.actor, live: true, expires_at: '2026-10-29T10:30:00.000Z' })
    expect(core.listRevisions(human, { ref: taskId }).items[0]?.message).toContain(`claimed by ${agentA.actor} (session ${sessionA})`)

    clock.advance(29 * MINUTE)
    const error = catchError(() => core.claimTask(agentB, { ref: taskId, session_id: sessionB }))
    expect(error.code).toBe('TASK_CLAIMED')
    expect(error.extra.lease).toEqual({ session_id: sessionA, actor: agentA.actor, expires_at: '2026-10-29T10:30:00.000Z' })
    expect(core.fetchNode(agentB, { ref: taskId, outline_only: true }).lease?.live).toBe(true)
  })

  it('リースが切れたら別のエージェントが引き継げる（引き継ぎは版に残る）', () => {
    const { core, clock, taskId, sessionA, sessionB } = taskSetup()
    core.claimTask(agentA, { ref: taskId, session_id: sessionA, lease_minutes: 10 })
    clock.advance(10 * MINUTE)
    expect(core.fetchNode(agentB, { ref: taskId, outline_only: true }).lease).toMatchObject({ live: false, free_reason: 'expired' })

    const taken = core.claimTask(agentB, { ref: taskId, session_id: sessionB, reason: 'A が止まっているので引き継ぐ' })
    expect(taken.outcome).toBe('taken_over')
    expect(taken.previous).toEqual({ actor: agentA.actor, session_id: sessionA, reason: 'expired' })
    const message = core.listRevisions(human, { ref: taskId }).items[0]?.message ?? ''
    expect(message).toContain(`taken over by ${agentB.actor} (session ${sessionB}) from ${agentA.actor} (session ${sessionA}, lease expired)`)
    expect(message).toContain('A が止まっているので引き継ぐ')
  })

  it('担当セッションが終われば（end）、期限内でも別のエージェントが引き継げる', () => {
    const { core, taskId, sessionA, sessionB } = taskSetup()
    core.claimTask(agentA, { ref: taskId, session_id: sessionA })
    core.reportStatus(agentA, { target: 'session', action: 'end', session_id: sessionA })
    const taken = core.claimTask(agentB, { ref: taskId, session_id: sessionB })
    expect(taken.previous?.reason).toBe('session_ended')
  })

  it('報告の無いセッションが自動で終わった（idle 終了）あとも引き継げる', () => {
    const { core, clock, taskId, sessionA } = taskSetup()
    core.claimTask(agentA, { ref: taskId, session_id: sessionA, lease_minutes: LIMITS.leaseMinutesMax })
    // A は 2 時間報告しない。B は報告を続ける
    clock.advance(LIMITS.sessionIdleEndMs - MINUTE)
    const sessionB = startSession(core, agentB)
    clock.advance(2 * MINUTE)
    // A と、taskSetup が始めた B の最初のセッションが終わる
    expect(core.endIdleSessions()).toBe(2)
    expect(core.claimTask(agentB, { ref: taskId, session_id: sessionB }).previous?.reason).toBe('session_ended')
  })

  it('report_status の update と、同じセッションの取り直しで延長される（延長では版を作らない）', () => {
    const { core, clock, taskId, sessionA, sessionB } = taskSetup()
    core.claimTask(agentA, { ref: taskId, session_id: sessionA, lease_minutes: 10 })
    const rev = core.fetchNode(agentA, { ref: taskId, outline_only: true }).node.rev
    clock.advance(9 * MINUTE)
    const update = core.reportStatus(agentA, { target: 'session', action: 'update', session_id: sessionA, message: '進捗' })
    expect(update.leases_renewed).toBe(1)
    clock.advance(9 * MINUTE)
    // 最初の期限（10 分）は過ぎているが、延長されているので取れない
    expect(catchError(() => core.claimTask(agentB, { ref: taskId, session_id: sessionB })).code).toBe('TASK_CLAIMED')

    const renewed = core.claimTask(agentA, { ref: taskId, session_id: sessionA, lease_minutes: 10 })
    expect(renewed).toMatchObject({ outcome: 'renewed', revision_rev: null })
    expect(renewed.lease.expires_at).toBe('2026-10-29T10:28:00.000Z')
    expect(core.fetchNode(agentA, { ref: taskId, outline_only: true }).node.rev).toBe(rev)
  })

  it('担当が外せば、すぐ別のエージェントが取れる。担当でないエージェントは外せない', () => {
    const { core, taskId, sessionA, sessionB } = taskSetup()
    core.claimTask(agentA, { ref: taskId, session_id: sessionA })
    expect(catchError(() => core.releaseTask(agentB, { ref: taskId })).code).toBe('FORBIDDEN')
    const released = core.releaseTask(agentA, { ref: taskId, reason: '完了' })
    expect(released).toMatchObject({ outcome: 'released', forced: false })
    expect(core.releaseTask(agentA, { ref: taskId }).outcome).toBe('already_free')
    const claimed = core.claimTask(agentB, { ref: taskId, session_id: sessionB })
    // 解放されたものを取るのは引き継ぎではない
    expect(claimed).toMatchObject({ outcome: 'claimed', previous: null })
  })

  it('人はいつでも強制的に外せる（版に残る）', () => {
    const { core, taskId, sessionA, sessionB } = taskSetup()
    core.claimTask(agentA, { ref: taskId, session_id: sessionA })
    const released = core.releaseTask(human, { ref: taskId })
    expect(released).toMatchObject({ outcome: 'released', forced: true })
    expect(released.lease).toMatchObject({ released_by: human.actor, live: false, free_reason: 'released' })
    expect(core.listRevisions(human, { ref: taskId }).items[0]?.message).toContain(`lease of ${agentA.actor} (session ${sessionA}) released by ${human.actor}`)
    expect(core.claimTask(agentB, { ref: taskId, session_id: sessionB }).outcome).toBe('claimed')
  })

  it('リースの担当は、作成者でなくても task を直接書ける。担当がいるあいだは作成者の変更も提案になる', () => {
    const { core, clock, taskId, sessionA, sessionB } = taskSetup()
    // 作成者 A が落ちた想定。A の期限切れ後に B が引き継ぐ
    core.claimTask(agentA, { ref: taskId, session_id: sessionA, lease_minutes: 5 })
    clock.advance(5 * MINUTE)
    const taken = core.claimTask(agentB, { ref: taskId, session_id: sessionB })
    const byHolder = core.proposeMutation(agentB, { ref: taskId, base_rev: taken.node.rev, reason: '進捗', ops: [{ op: 'append', text: '- B が続きをやる' }], tldr_unchanged_ack: true })
    expect(byHolder.outcome).toBe('applied')
    expect(byHolder.governance.reason).toContain('lease')

    const byCreator = core.proposeMutation(agentA, { ref: taskId, base_rev: byHolder.node.rev, reason: '戻ってきた', ops: [{ op: 'append', text: '- A' }], tldr_unchanged_ack: true })
    expect(byCreator.outcome).toBe('proposed')
    expect(byCreator.governance.reason).toContain(`claimed by ${agentB.actor}`)

    // 担当がいなくなれば、これまでどおり作成者だけが直接書ける
    core.releaseTask(agentB, { ref: taskId })
    const node = core.fetchNode(agentA, { ref: taskId, outline_only: true }).node
    expect(core.proposeMutation(agentA, { ref: taskId, base_rev: node.rev, reason: 'x', tags: ['state:done'] }).outcome).toBe('applied')
    expect(core.proposeMutation(agentB, { ref: taskId, base_rev: node.rev + 1, reason: 'x', tags: ['state:doing'] }).outcome).toBe('proposed')
  })

  it('人が作った task は、担当になっても直接は書けない（取るだけで人の承認を飛ばせないように）', () => {
    const { core, sessionB } = taskSetup()
    const byHuman = core.createNode(human, { path: '/projects/x/backlog/a', kind: 'task', tldr: 'x', body: 'x' })
    const claimed = core.claimTask(agentB, { ref: byHuman.node.id, session_id: sessionB })
    expect(claimed.outcome).toBe('claimed')
    const change = core.proposeMutation(agentB, { ref: byHuman.node.id, base_rev: claimed.node.rev, reason: 'x', tags: ['state:doing'] })
    expect(change.outcome).toBe('proposed')
  })

  it('担当は自分の task を保管（archive）できる。保管した task は取れない', () => {
    const { core, clock, taskId, sessionA, sessionB } = taskSetup()
    core.claimTask(agentA, { ref: taskId, session_id: sessionA, lease_minutes: 5 })
    clock.advance(5 * MINUTE)
    const taken = core.claimTask(agentB, { ref: taskId, session_id: sessionB })
    expect(core.archiveNode(agentB, { ref: taskId, base_rev: taken.node.rev, reason: '完了' }).outcome).toBe('applied')
    expect(catchError(() => core.claimTask(agentA, { ref: taskId, session_id: sessionA })).code).toBe('VALIDATION_FAILED')
  })

  it('create_node の claim で、作成と取得を 1 回で済ませる', () => {
    const { core, sessionB } = taskSetup()
    const created = core.createNode(agentB, { path: '/projects/x/tasks/new', kind: 'task', tldr: 'x', body: 'x', claim: true, lease_minutes: 15 })
    expect(created.lease).toMatchObject({ session_id: sessionB, live: true, expires_at: '2026-10-29T10:15:00.000Z' })
    expect(created.revision.message).toContain('created and claimed')
    expect(catchError(() => core.claimTask(agentA, { ref: created.node.id })).code).toBe('TASK_CLAIMED')
    expect(catchError(() => core.createNode(agentB, { path: '/m', kind: 'memory', tldr: 'x', body: 'x', claim: true })).code).toBe('VALIDATION_FAILED')
  })

  it('session_id を省くと自分の作業中のセッションを使う。無ければ・他人のなら断る。task 以外は取れない', () => {
    const { core, taskId, sessionA, sessionB } = taskSetup()
    expect(catchError(() => core.claimTask(agentA, { ref: taskId, session_id: sessionB })).code).toBe('FORBIDDEN')
    expect(core.claimTask(agentA, { ref: taskId }).lease.session_id).toBe(sessionA)

    const lonely = parseActor('agent:codex.box')
    expect(catchError(() => core.claimTask(lonely, { ref: taskId })).extra.issues?.[0]?.path).toBe('session_id')

    const spec = core.createNode(human, { path: '/s', kind: 'spec', tldr: 'x', body: 'x' })
    expect(catchError(() => core.claimTask(agentA, { ref: spec.node.id })).code).toBe('VALIDATION_FAILED')
  })
})

// =============================================================================
// 3. path の一意（ロックとしての create_node / archive_node）
// =============================================================================

describe('path の一意', () => {
  it('create_node の二重作成は既存ノードの id 付きで断り、archive でパスが空く（従来のロックの使いかた）', () => {
    const { core } = setup()
    const first = core.createNode(agentA, { path: '/projects/x/tasks/lock', kind: 'task', tldr: 'x', body: 'x' })
    const error = catchError(() => core.createNode(agentB, { path: '/projects/x/tasks/lock', kind: 'task', tldr: 'x', body: 'x' }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.extra.issues).toEqual([{ path: 'path', message: `already used by ${first.node.id} (r1)` }])
    core.archiveNode(agentA, { ref: first.node.id, base_rev: 1, reason: '解放' })
    expect(core.createNode(agentB, { path: '/projects/x/tasks/lock', kind: 'task', tldr: 'x', body: 'x' }).outcome).toBe('applied')
  })

  it('アプリの確認をすり抜けても、DB の一意制約違反を同じ形のエラーにする', () => {
    const real = openSqliteRepositories(':memory:')
    // 確認してから書くまでに別の接続が書いた状況を作るため、createNode の確認だけ「無い」と答えさせる
    let blind = false
    const nodes = new Proxy(real.nodes, {
      get(target, key, receiver) {
        // 1 回だけ「無い」と答える（エラーを組み立てるときの引き直しには、本当の値を返す）
        if (key === 'findByPath') {
          return (path: string) => {
            if (!blind) return target.findByPath(path)
            blind = false
            return null
          }
        }
        return Reflect.get(target, key, receiver) as unknown
      },
    })
    const repos: Repositories = { ...real, nodes, transaction: (work) => real.transaction(() => work(repos)) }
    const { core } = setup({ repos })
    const first = core.createNode(agentA, { path: '/race', kind: 'task', tldr: 'x', body: 'x' })
    blind = true
    const error = catchError(() => core.createNode(agentB, { path: '/race', kind: 'task', tldr: 'x', body: 'x' }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.extra.issues).toEqual([{ path: 'path', message: `already used by ${first.node.id} (r1)` }])
    // 失敗した書き込みは何も残さない
    expect(real.search.search({ pathPrefix: '/race', limit: 10 }).items).toHaveLength(1)
  })
})
