// タスクのリース（claim_task / release_task）。
import {
  ClaimTaskInput,
  LIMITS,
  ReleaseTaskInput,
  sponsorOf,
  normalizeHostName,
  type ClaimTaskResult,
  type NodeWithBody,
  type Principal,
  type ReleaseTaskResult,
  type Revision,
  type Session,
  lifecycleOf,
} from '@synapstor/shared'
import { z } from 'zod'
import { forbidden, notFound, parseInput, validationFailed } from '../errors.js'
import { nowIso, sourceOf, type CoreKernel } from '../kernel.js'
import { assertWritable, conflict, log } from '../write-kernel.js'
import { resolveNode } from '../resolve.js'
import { assertPrincipal, snapshotOf, taskClaimed, withReason, addMs } from '../helpers.js'

/**
 * task を自分のセッションの担当にする。空いていなければ TASK_CLAIMED。
 * 担当が替わったとき（初めての取得・引き継ぎ）は、内容を変えない版を 1 つ積んで履歴に残す。
 * 同じセッションの取り直しは延長だけで、版は作らない（数分おきの延長で版が膨らまないように）。
 */
export function claimTask(k: CoreKernel, principal: Principal, input: z.input<typeof ClaimTaskInput>, options: { host?: string | null } = {}): ClaimTaskResult {
  assertPrincipal(principal)
  const parsed = parseInput(ClaimTaskInput, input, 'claim_task')
  k.limiter?.take(principal.actor)
  return k.repos.transaction((repos) => {
    const node = resolveTask(k, parsed.ref)
    // 引退した task（取り下げ・廃止）を取ると、終わった仕事をやり直すことになる。戻すなら先に status を変える
    if (node.status === 'deprecated') {
      const lifecycle = lifecycleOf(node.tags)
      throw validationFailed(
        `${node.path} は引退しています${lifecycle ? `（${lifecycle}）` : ''}`,
        [{ path: 'ref', message: 'task is retired (status deprecated)' }],
        `This task is retired${lifecycle ? ` (lifecycle:${lifecycle})` : ''}. Read why with fetch_node; if the work is needed again, propose_mutation status=active (removing the lifecycle tag) first, or create a new task.`,
      )
    }
    const session = resolveLeaseSession(k, principal, parsed.session_id, options.host)
    const now = nowIso(k)
    const leaseMs = (parsed.lease_minutes ?? LIMITS.leaseMinutesDefault) * 60_000
    const before = repos.leases.find(node.id, now)
    // 判定と書き込みは claim の 1 文で行う。before は結果の説明（延長か・誰から引き継いだか）のためだけに読む
    if (!repos.leases.claim({ nodeId: node.id, sessionId: session.id, actor: principal.actor, leaseMs, now, expiresAt: addMs(now, leaseMs) })) {
      throw taskClaimed(node, repos.leases.find(node.id, now) ?? before)
    }
    const lease = repos.leases.find(node.id, now)!
    if (before && before.session_id === session.id && before.released_at === null) {
      return { outcome: 'renewed', node: { id: node.id, path: node.path, rev: node.rev }, lease, previous: null, revision_rev: null }
    }
    const previous =
      before && before.released_at === null && before.free_reason !== null
        ? { actor: before.actor, session_id: before.session_id, reason: before.free_reason }
        : null
    const message = previous
      ? `claim_task: taken over by ${principal.actor} (session ${session.id}) from ${previous.actor} (session ${previous.session_id}, ${previous.reason === 'expired' ? 'lease expired' : 'session ended'})`
      : `claim_task: claimed by ${principal.actor} (session ${session.id})`
    const head = recordLeaseChange(k, principal, node, withReason(message, parsed.reason), {
      lease: previous ? 'taken_over' : 'claimed',
      session_id: session.id,
      ...(previous ? { previous } : {}),
    })
    return {
      outcome: previous ? 'taken_over' : 'claimed',
      node: { id: head.id, path: head.path, rev: head.rev },
      lease,
      previous,
      revision_rev: head.rev,
    }
  })
}

/**
 * 担当を外す。エージェントは自分の担当だけ。人は誰の担当でも外せる（強制解放）。
 * もう空いている（解放済み・期限切れ・セッション終了）なら何も書かずに already_free を返す。
 */
export function releaseTask(k: CoreKernel, principal: Principal, input: z.input<typeof ReleaseTaskInput>): ReleaseTaskResult {
  assertPrincipal(principal)
  const parsed = parseInput(ReleaseTaskInput, input, 'release_task')
  k.limiter?.take(principal.actor)
  return k.repos.transaction((repos) => {
    const node = resolveTask(k, parsed.ref)
    const now = nowIso(k)
    const lease = repos.leases.find(node.id, now)
    if (!lease || !lease.live) {
      return { outcome: 'already_free', node: { id: node.id, path: node.path, rev: node.rev }, lease, forced: false, revision_rev: null }
    }
    const isHuman = principal.role === 'human'
    if (!isHuman && (lease.actor !== principal.actor || (parsed.session_id !== undefined && parsed.session_id !== lease.session_id))) {
      throw forbidden(
        `${node.path} の担当は ${lease.actor}（セッション ${lease.session_id}）です`,
        'Only the holder or a human can release a live lease. Wait until it expires or the holder session ends, then claim_task takes it over.',
      )
    }
    const forced = lease.actor !== principal.actor
    repos.leases.release(node.id, isHuman ? null : lease.session_id, now, principal.actor)
    const message = forced
      ? `release_task: lease of ${lease.actor} (session ${lease.session_id}) released by ${principal.actor}`
      : `release_task: released by ${principal.actor} (session ${lease.session_id})`
    const head = recordLeaseChange(k, principal, node, withReason(message, parsed.reason), { lease: 'released', session_id: lease.session_id, forced })
    return {
      outcome: 'released',
      node: { id: head.id, path: head.path, rev: head.rev },
      lease: repos.leases.find(node.id, now),
      forced,
      revision_rev: head.rev,
      still_open: (head.status === 'draft' || head.status === 'active') && !head.tags.includes('state:done'),
    }
  })
}

export function resolveTask(k: CoreKernel, ref: string): NodeWithBody {
  const node = resolveNode(k, ref)
  assertWritable(node)
  if (node.kind !== 'task') {
    throw validationFailed(`${node.path} は task ではありません（${node.kind}）`, [{ path: 'ref', message: `kind is ${node.kind}` }], 'claim_task / release_task work on nodes of kind task.')
  }
  return node
}

/**
 * 担当の交代を版として残す。中身（スナップショット）は head のままで、誰がどのセッションで取った・外したかを message に書く。
 * ガバナンスを通さないのは、これが agent_owned の編集権の明示的な例外だから（中身は変えない）。
 */
export function recordLeaseChange(k: CoreKernel, principal: Principal, node: NodeWithBody, message: string, payload: Record<string, unknown>): NodeWithBody {
  const now = nowIso(k)
  const sponsor = sponsorOf(principal)
  const revision: Revision = {
    ...snapshotOf(node),
    id: k.newId(),
    node_id: node.id,
    rev: k.repos.revisions.nextRev(node.id),
    parent_revision_id: node.head_revision_id,
    state: 'applied',
    author: principal.actor,
    sponsor,
    source: sourceOf(principal, {}),
    message: message.slice(0, LIMITS.reasonMaxChars),
    idempotency_key: null,
    created_at: now,
  }
  k.repos.revisions.insert(revision)
  const head: NodeWithBody = { ...node, rev: revision.rev, head_revision_id: revision.id, author: principal.actor, sponsor: node.sponsor ?? null, updated_at: now }
  if (!k.repos.nodes.updateHead(head, node.rev)) throw conflict(k, k.repos.nodes.findById(node.id) ?? node, node.rev)
  log(k, 'updated', head, revision.id, principal.actor, payload)
  return head
}

/**
 * claim_task / create_node(claim) で使うセッション。session_id があればそれ（自分の作業中のもの）、
 * 無ければこの作業者のこの端末の作業中のセッション（ツール呼び出しで自動で始まったものを含む）。
 */
export function resolveLeaseSession(k: CoreKernel, principal: Principal, sessionId: string | undefined, host: string | null | undefined): Session {
  if (sessionId) {
    const session = k.repos.sessions.findById(sessionId)
    if (!session) throw notFound('セッション', sessionId, [])
    if (session.actor !== principal.actor) {
      throw forbidden('他の作業者のセッションでは担当になれません', 'Pass your own session_id (from report_status start), or omit it.')
    }
    if (session.state !== 'active') {
      throw validationFailed('このセッションは終了しています', [{ path: 'session_id', message: 'session already ended' }], 'Start a new session with report_status action start.')
    }
    return session
  }
  const normalized = normalizeHostName(host)
  const session =
    (normalized ? k.repos.sessions.findActive(principal.actor, normalized) : null) ?? k.repos.sessions.findActive(principal.actor, undefined)
  if (!session) {
    throw validationFailed(
      '担当にするセッションがありません',
      [{ path: 'session_id', message: 'no active session' }],
      'Call report_status target=session action=start first, then pass its session_id.',
    )
  }
  return session
}
