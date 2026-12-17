// 作業の報告（report_status）とセッションの生存確認・自動終了。
import {
  LIMITS,
  ReportStatusInput,
  normalizeHostName,
  normalizeProjectSource,
  TagSchema,
  SynapstorError,
  type Actor,
  type NodeWithBody,
  type Principal,
  type Session,
  type SessionEvent,
} from '@synapstor/shared'
import { z } from 'zod'
import { closestMatches } from '../../util/text.js'
import { forbidden, notFound, parseInput, validationFailed } from '../errors.js'
import { worktreeUpsertFrom } from '../worktrees.js'
import type { ReportStatusResult } from '../types.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { resolveNode } from '../resolve.js'
import { assertPrincipal } from '../helpers.js'
import { sessionView } from './status.js'
import { createNode } from './write.js'

/**
 * 状況の報告（decisions §13）。sessions / session_events にだけ書き、ノードの版は作らない
 * （数分おきの報告を全文スナップショットで積むと revisions が無意味に膨らむため）。
 * target が project / app のときは、ref のノードに紐づくセッションとして扱う。
 */
export function reportStatus(
  k: CoreKernel,
  principal: Principal,
  input: z.input<typeof ReportStatusInput>,
  options: { vendor?: string | null; host?: string | null; source?: 'report' | 'hook' } = {},
): ReportStatusResult {
  assertPrincipal(principal)
  const parsed = parseInput(ReportStatusInput, input, 'report_status')
  k.limiter?.take(principal.actor)
  // 引数の host を先に見る。OAuth の接続や、1 本のトークンを複数の端末で使っている場合は
  // トークンからは端末が分からないため。どちらも無ければ「端末不明」のまま受ける
  const host = normalizeHostName(parsed.host) ?? normalizeHostName(options.host)
  // project（git の remote か名前）からのノードの作成は、報告とは別のトランザクションで先に済ませる。
  // 作れなくても報告は受ける（プロジェクトの紐付けは補助で、作業の記録のほうが大事なため）
  const autoProject =
    !parsed.ref && parsed.target === 'session' && parsed.action === 'start' && parsed.project
      ? ensureProject(k, principal, parsed.project, options.source ?? 'report')
      : null

  return k.repos.transaction((repos) => {
    let project: NodeWithBody | null = autoProject
    if (parsed.ref) {
      project = resolveNode(k, parsed.ref)
      if (project.kind !== 'project' && project.kind !== 'app') {
        throw validationFailed('ref は project か app のノードにしてください', [
          { path: 'ref', message: `${project.path} is a ${project.kind}` },
        ])
      }
      if (parsed.target !== 'session' && project.kind !== parsed.target) {
        throw validationFailed(`target ${parsed.target} と ref の kind が違います`, [
          { path: 'ref', message: `${project.path} is a ${project.kind}` },
        ])
      }
    } else if (parsed.target !== 'session') {
      throw validationFailed(`target ${parsed.target} には ref が必要です`, [{ path: 'ref', message: 'required' }], 'Pass the project/app node id or path as ref.')
    }

    const now = nowIso(k)
    // 作業コピーの git の状態（decisions §29）。セッションより先に書く（sessions.worktree_id が参照するため）。
    // 端末名は start ではこの報告から、それ以外ではセッションのものを使う（host を start にだけ渡すエージェントでも、
    // 同じ作業コピーが update のたびに別の行にならないように）
    const writeWorktree = (worktreeHost: string | null) => {
      const worktree = worktreeUpsertFrom(parsed, worktreeHost, principal.actor, now)
      if (worktree) repos.worktrees.upsert(worktree)
      return worktree
    }
    const event = (sessionId: string, kind: SessionEvent['kind'], message: string): SessionEvent => ({
      id: k.newId(),
      session_id: sessionId,
      at: now,
      kind,
      message,
    })

    if (parsed.action === 'start') {
      const worktree = writeWorktree(host)
      const title = (parsed.title ?? parsed.message ?? '(untitled)').slice(0, 200)
      // ツール呼び出しやフックで先に始まっているセッションがあれば、新しく作らずに引き継ぐ。
      // 作ると同じ作業が 2 行に分かれ、片方は誰も終わらせないまま残るため。
      // フック自身の start は引き継がない（同じ端末で別の窓を開いたら、それは別の作業）
      const since = new Date(k.clock.now().getTime() - LIMITS.sessionAdoptWindowMs).toISOString()
      // クラウドのセッション（remote_session_id 付き）は、同じ id の作業中の行だけを引き継ぐ。端末名と主体で拾うと、
      // 同じコネクタで並行する別のセッションの行を取ってしまうため（0016_remote_sessions.sql）
      const remote = parsed.remote_session_id ?? null
      const adoptable = remote
        ? repos.sessions.findActiveByRemote(principal.actor, remote)
        : options.source === 'hook'
          ? null
          : repos.sessions.findAdoptable(principal.actor, host, since)
      if (adoptable) {
        repos.sessions.adopt(adoptable.id, { title, projectRef: project?.id ?? null, host }, event(adoptable.id, 'update', parsed.message ?? title))
        if (worktree) repos.sessions.setWorktree(adoptable.id, worktree.id)
        return reportResult(k, parsed.target, adoptable.id, project)
      }
      const session: Session = {
        id: k.newId(),
        actor: principal.actor,
        vendor: options.vendor ?? null,
        host,
        project_ref: project?.id ?? null,
        title,
        state: 'active',
        source: options.source ?? 'report',
        started_at: now,
        last_seen_at: now,
        ended_at: null,
        summary: null,
        worktree_id: worktree?.id ?? null,
        remote_session_id: remote,
      }
      repos.sessions.start(session, event(session.id, 'start', parsed.message ?? session.title))
      return reportResult(k, parsed.target, session.id, project)
    }

    const session = findReportSession(k, parsed.session_id, principal.actor, project, host, parsed.remote_session_id)
    const worktree = writeWorktree(session.host ?? host)
    if (worktree) repos.sessions.setWorktree(session.id, worktree.id)
    if (parsed.action === 'update') {
      repos.sessions.touch(session.id, event(session.id, 'update', parsed.message ?? ''))
      // 報告が来ているあいだは担当のタスクを手放さない（claim_task を呼び直さなくても延長される）
      const renewed = repos.leases.renewBySession(session.id, now)
      if (renewed > 0) return { ...reportResult(k, parsed.target, session.id, project), leases_renewed: renewed }
    } else if (parsed.action === 'pause') {
      const pauseReason = parsed.pause_reason ?? 'rate_limit'
      const resumesAt = parsed.resumes_at ?? new Date(k.clock.now().getTime() + 3600_000).toISOString()
      const msg = parsed.message ?? `Rate limit pause until ${resumesAt}`
      repos.sessions.pause(session.id, resumesAt, pauseReason, event(session.id, 'update', msg))
      const renewed = repos.leases.renewBySession(session.id, now, resumesAt)
      if (renewed > 0) return { ...reportResult(k, parsed.target, session.id, project), leases_renewed: renewed }
    } else {
      repos.sessions.end(session.id, now, parsed.summary ?? null, event(session.id, 'end', parsed.summary ?? parsed.message ?? ''))
      // クラウドのコンテナは終われば捨てられ、同じ作業コピーにまた報告が来ることは無い。push 済みで変更も無ければ
      // 片付け済みにする（一覧に終わったセッションの数だけ行が積もらないように）。未 push・未コミットが残るものは
      // そのまま残す（コンテナが回収される前にセッションを開き直せば救えるので、警告として見せる価値がある）
      const worktreeId = worktree?.id ?? session.worktree_id ?? null
      if (session.remote_session_id && worktreeId) {
        const current = repos.worktrees.findById(worktreeId)
        if (current && current.ahead === 0 && current.dirty === 0) repos.worktrees.markGone(worktreeId, now)
      }
    }
    return reportResult(k, parsed.target, session.id, project)
  })
}

/**
 * report_status 以外のツールが呼ばれたことを、作業中のセッションの生存確認として記録する。
 * エージェントが report_status を呼び忘れても、つながって動いている限りダッシュボードに出るように。
 * その作業者のその端末に作業中のセッションが無ければ auto で始める。あれば last_seen_at を進めるが、
 * sessionSeenThrottleMs より新しければ何も書かない（読むだけのツールを毎回書き込みにしない）。
 * 人の接続は対象にしない（人は Web で見ているので、ダッシュボードに「作業」として出す意味がない）。
 */
export function noteToolCall(k: CoreKernel, principal: Principal, options: { vendor?: string | null; host?: string | null } = {}): void {
  assertPrincipal(principal)
  if (principal.role !== 'agent') return
  const host = normalizeHostName(options.host)
  const nowMs = k.clock.now().getTime()
  // トークンに端末名が無い（OAuth・手で出したトークン）ときは、report_status の host 引数で始めたセッションを
  // ツール呼び出しからは見分けられない。端末を問わず自分の作業中のセッションに付ける（別に auto を作ると 2 行になる）
  const lookup = host ?? undefined
  const active = k.repos.sessions.findActive(principal.actor, lookup)
  if (active) {
    if (nowMs - Date.parse(active.last_seen_at) >= LIMITS.sessionSeenThrottleMs) k.repos.sessions.seen(active.id, nowIso(k))
    return
  }
  k.repos.transaction((repos) => {
    // 同時に来た呼び出しで 2 つ作らないよう、トランザクションの中でもう一度見る
    if (repos.sessions.findActive(principal.actor, lookup)) return
    const now = nowIso(k)
    const id = k.newId()
    const name = options.vendor ?? principal.actor.slice('agent:'.length).split('.')[0] ?? 'agent'
    repos.sessions.start(
      {
        id,
        actor: principal.actor,
        vendor: options.vendor ?? null,
        host,
        project_ref: null,
        title: `${name} の作業（自動）`.slice(0, 200),
        state: 'active',
        source: 'auto',
        started_at: now,
        last_seen_at: now,
        ended_at: null,
        summary: null,
      },
      { id: k.newId(), session_id: id, at: now, kind: 'start', message: '（自動）ツールの呼び出しから記録を始めました' },
    )
  })
}

/**
 * sessionIdleEndMs のあいだ報告の無い作業中のセッションを終える。サーバーが定期的に呼ぶ。
 * 終わった時刻は最後の報告の時刻にする（自動で終えた時刻にすると、作業時間が実際より長く見えるため）。
 */
export function endIdleSessions(k: CoreKernel): number {
  const before = new Date(k.clock.now().getTime() - LIMITS.sessionIdleEndMs).toISOString()
  let ended = 0
  for (;;) {
    const idle = k.repos.sessions.listIdle(before, 200)
    if (idle.length === 0) return ended
    k.repos.transaction((repos) => {
      const now = nowIso(k)
      for (const session of idle) {
        repos.sessions.end(session.id, session.last_seen_at, null, {
          id: k.newId(),
          session_id: session.id,
          at: now,
          kind: 'end',
          message: `（自動）${LIMITS.sessionIdleEndMs / 3_600_000} 時間報告が無かったので終了しました`,
        })
      }
    })
    ended += idle.length
    if (idle.length < 200) return ended
  }
}

/**
 * project（git の remote か名前を正規化したもの）に当たる project / app を引くだけ。作らない。
 * report_status の ensureProject と、読むだけの GET /api/brief（decisions §53）が同じ引き方をする。
 */
export function findProjectBySource(k: CoreKernel, normalized: { key: string | null; slug: string }): NodeWithBody | null {
  const candidateTag = normalized.key ? `repo:${normalized.key}` : null
  const tag = candidateTag && TagSchema.safeParse(candidateTag).success ? candidateTag : null
  if (normalized.key) {
    const byRepo = k.repos.nodes.findByRepoKey(normalized.key)
    if (byRepo && (byRepo.kind === 'project' || byRepo.kind === 'app')) return byRepo
  }
  const projects = k.repos.nodes.listByKind('project', ['draft', 'active', 'deprecated'])
  const byTag = tag ? projects.find((p) => p.tags.includes(tag)) : undefined
  const byPath = projects.find(
    (p) =>
      p.path === `/projects/${normalized.slug}` &&
      (p.repos ?? []).length === 0 &&
      (!tag || !p.tags.some((t) => t.startsWith('repo:') && t !== tag)),
  )
  const hit = byTag ?? byPath
  return hit ? k.repos.nodes.findById(hit.id) : null
}

/**
 * report_status の project（git の remote か名前）から project ノードを引く。
 * 引く順: repos に同じリポジトリを持つ project / app → `repo:<host>/<owner>/<repo>` タグを持つもの（0007 より前の
 * 書きかた）→ `/projects/<slug>`（repos を持たず、別のリポジトリのタグも付いていないものだけ）。
 *
 * 当たらないとき:
 *   - projectAutoCreate なら下書きで作る（repos にそのリポジトリを入れて）
 *   - フック（synapstor hook）からの start なら null（紐付けずに始める。フックはエラーに応じて直せないため）
 *   - それ以外は VALIDATION_FAILED で候補を返す。エージェントは ref を渡し直すか、人に repos へ足してもらう
 */
export function ensureProject(k: CoreKernel, principal: Principal, source: string, origin: 'report' | 'hook'): NodeWithBody | null {
  const normalized = normalizeProjectSource(source)
  if (!normalized) return null
  const find = (): NodeWithBody | null => findProjectBySource(k, normalized)
  const existing = find()
  if (existing) return existing
  if (!k.projectAutoCreate) {
    if (origin === 'hook') return null
    throw projectNotFound(k, normalized)
  }
  const paths = [`/projects/${normalized.slug}`, ...[2, 3, 4, 5].map((n) => `/projects/${normalized.slug}-${n}`)]
  for (const path of paths) {
    if (k.repos.nodes.findByPath(path)) continue
    try {
      const outcome = createNode(k, principal, {
        path,
        kind: 'project',
        title: normalized.slug,
        tldr: `${normalized.key ?? normalized.slug} の作業。report_status から自動で作成`.slice(0, LIMITS.tldrMaxChars),
        ...(normalized.key ? { repos: [normalized.key] } : {}),
        status: 'draft',
        body: `# ${normalized.slug}\n\nエージェントの作業報告（report_status の project）から自動で作成したプロジェクトです。${normalized.key ? `\n\nリポジトリ: ${normalized.key}` : ''}\n`,
      }, { allowAgentRepos: true })
      return k.repos.nodes.findById(outcome.node.id)
    } catch {
      // 同時に作られた・書き込みの上限に当たった等。もう一度引いて、無ければ紐付けを諦める
      return find()
    }
  }
  return null
}

/**
 * project が当たらないときのエラー。近い project（パスの近さ順）を id・パス・repos 付きで返す。
 * 受け取った文字列はそのまま出さない（URL に利用者名やトークンが入っていることがあるため）。正規化したキーだけを出す。
 */
export function projectNotFound(k: CoreKernel, normalized: { key: string | null; slug: string }): SynapstorError {
  const projects = [
    ...k.repos.nodes.listByKind('project', ['draft', 'active', 'deprecated']),
    ...k.repos.nodes.listByKind('app', ['draft', 'active', 'deprecated']),
  ]
  const nearest = closestMatches(`/projects/${normalized.slug}`, projects.map((p) => p.path), 5)
  const ordered = [...nearest.map((path) => projects.find((p) => p.path === path)!), ...projects.filter((p) => !nearest.includes(p.path))].slice(0, 5)
  const what = normalized.key ?? normalized.slug
  return new SynapstorError(
    'VALIDATION_FAILED',
    `project「${what}」に当たる project ノードがありません`,
    `No project lists ${normalized.key ? `repo ${normalized.key}` : `name ${normalized.slug}`}. Retry report_status with ref=<project id or path> (candidates in did_you_mean), or ask a human to add the repo to the project's repos (propose_mutation repos=[...]).`,
    {
      issues: [
        { path: 'project', message: `no project has ${normalized.key ? `repos ${normalized.key}` : `path /projects/${normalized.slug}`}` },
        ...ordered.map((p) => ({
          path: 'project.candidates',
          message: `${p.path} (${p.id})${p.repos && p.repos.length > 0 ? ` repos: ${p.repos.join(', ')}` : ''}`,
        })),
      ],
      did_you_mean: ordered.map((p) => p.path),
    },
  )
}

export function findReportSession(
  k: CoreKernel,
  sessionId: string | undefined,
  actor: Actor,
  project: NodeWithBody | null,
  host: string | null,
  remoteSessionId?: string,
): Session {
  let session: Session | null = null
  if (sessionId) {
    session = k.repos.sessions.findById(sessionId)
    if (!session) throw notFound('セッション', sessionId, [])
    if (remoteSessionId && session.remote_session_id && session.remote_session_id !== remoteSessionId) {
      throw validationFailed('session_id と remote_session_id が別のセッションを指しています', [{ path: 'remote_session_id', message: 'does not match session_id' }], 'Send the session_id returned by your own start.')
    }
  } else if (remoteSessionId) {
    // クラウドのセッションは同じ主体・同じ端末名で並ぶので、端末名では拾わない（別の作業の行に書かないため）
    session = k.repos.sessions.findActiveByRemote(actor, remoteSessionId)
    if (!session) {
      throw validationFailed('このクラウドのセッションの作業中の記録がありません', [{ path: 'remote_session_id', message: 'no active session' }], 'Call report_status action=start again with the same remote_session_id (sessions silent for 2 hours end automatically).')
    }
  } else if (project) {
    // project / app の報告で session_id を省いたら、その人のそのプロジェクトでの最新の作業中セッションに付ける
    session = k.repos.sessions.list({ state: 'active', projectRef: project.id, limit: 50 }).find((s) => s.actor === actor) ?? null
  } else {
    // session_id を忘れても、この端末で動いている自分のセッション（自動で始まったものを含む）に付ける
    session = k.repos.sessions.findActive(actor, host)
  }
  if (!session) {
    throw validationFailed('session_id が必要です', [{ path: 'session_id', message: 'required for update / end' }], 'Call report_status with action start first and reuse the returned session_id.')
  }
  if (session.actor !== actor) {
    throw forbidden('他の作業者のセッションには報告できません', 'Start your own session with action start.')
  }
  if (session.state === 'ended') {
    throw validationFailed('このセッションは終了しています', [{ path: 'session_id', message: 'session already ended' }], 'Start a new session with action start.')
  }
  return session
}

export function reportResult(k: CoreKernel, target: ReportStatusResult['target'], sessionId: string, project: NodeWithBody | null): ReportStatusResult {
  const session = k.repos.sessions.findById(sessionId)!
  return {
    session: sessionView(k, session),
    target,
    node: project ? { id: project.id, path: project.path, kind: project.kind } : null,
  }
}
