// 版と提案: 版の一覧・差分・提案の一覧と、承認・却下（3 方向マージを含む）。
import {
  LIMITS,
  ListProposalsQuery,
  ListRevisionsInput,
  ReviewRequest,
  SynapstorError,
  truncateChars,
  type Actor,
  type ChangeKind,
  type DiffResponse,
  type GetRevisionResponse,
  type ListProposalsResponse,
  type ListRevisionsResponse,
  type MergeConflictView,
  type MergePreviewResponse,
  type NodeWithBody,
  type Principal,
  type ReviewResult,
  type Revision,
  type RevisionSnapshot,
  type RevisionState,
  REVISION_STATES,
  type RevisionSummary,
  type ValidationIssue,
} from '@synapstor/shared'
import { z } from 'zod'
import { forbidden, notFound, parseInput, validationFailed } from '../errors.js'
import { mergeSnapshots } from '../merge.js'
import { unifiedDiff } from '../ops.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { guardUnique, assertPathFree, conflict, validateSnapshot, reindex, log } from '../write-kernel.js'
import { resolveNode, revNotFound } from '../resolve.js'
import { checkDesignSnapshot } from './designs.js'
import { assertPrincipal, toMeta, toSummary, snapshotOf, sameSnapshot, metaChanges, pickDefined } from '../helpers.js'

export function listRevisions(
  k: CoreKernel,
  principal: Principal,
  input: Omit<z.input<typeof ListRevisionsInput>, 'diff_from' | 'diff_to' | 'state'> & { state?: RevisionState },
): ListRevisionsResponse {
  assertPrincipal(principal)
  // MCP のツールの enum は 4 値に固定（REVISION_FILTER_STATES）。REST からは merged でも絞れるよう、ここで広げる
  const parsed = parseInput(ListRevisionsInput.extend({ state: z.enum(REVISION_STATES).optional() }), input, 'list_revisions')
  const node = resolveNode(k, parsed.ref)
  return k.repos.revisions.list(node.id, { state: parsed.state, beforeRev: parsed.before_rev, limit: parsed.limit ?? 20 })
}

export function getRevision(k: CoreKernel, principal: Principal, revisionId: string): GetRevisionResponse {
  assertPrincipal(principal)
  const revision = k.repos.revisions.findById(revisionId)
  if (!revision) throw notFound('版', revisionId, [])
  return { revision }
}

/** 2 つの版の差分。to の既定は head。版の state は問わない（提案の中身を見るのにも使う）。 */
export function diffRevisions(k: CoreKernel, principal: Principal, input: { ref: string; from: number; to?: number }): DiffResponse {
  assertPrincipal(principal)
  const parsed = parseInput(
    z.object({ ref: z.string().min(1).max(LIMITS.pathMaxChars), from: z.number().int().min(1), to: z.number().int().min(1).optional() }),
    input,
    'diff',
  )
  const node = resolveNode(k, parsed.ref)
  const toRev = parsed.to ?? node.rev
  const from = k.repos.revisions.findByRev(node.id, parsed.from)
  if (!from) throw revNotFound(node, parsed.from)
  const to = k.repos.revisions.findByRev(node.id, toRev)
  if (!to) throw revNotFound(node, toRev)
  return {
    node_id: node.id,
    from_rev: from.rev,
    to_rev: to.rev,
    diff: unifiedDiff(`${from.path}@r${from.rev}`, `${to.path}@r${to.rev}`, from.body, to.body),
    meta_changes: metaChanges(from, to),
  }
}

export function listProposals(k: CoreKernel, principal: Principal, query: z.input<typeof ListProposalsQuery> = {}): ListProposalsResponse {
  assertPrincipal(principal)
  const parsed = parseInput(ListProposalsQuery, query, 'list_proposals')
  const page = k.repos.revisions.listProposals({
    state: parsed.state,
    nodeId: parsed.node_id,
    author: parsed.author as Actor | undefined,
    limit: parsed.limit ?? 50,
    cursor: parsed.cursor,
  })
  const nodes = new Map<string, NodeWithBody | null>()
  const items = page.items.map((revision) => {
    if (!nodes.has(revision.node_id)) nodes.set(revision.node_id, k.repos.nodes.findById(revision.node_id))
    const node = nodes.get(revision.node_id)!
    if (!node) throw new Error(`提案 ${revision.id} のノード ${revision.node_id} がありません`)
    const parent = revision.parent_revision_id ? k.repos.revisions.findById(revision.parent_revision_id) : null
    return {
      revision,
      node: pickDefined({
        id: node.id,
        path: node.path,
        kind: node.kind,
        title: node.title,
        rev: node.rev,
        status: node.status,
        created_by: node.created_by,
        author: node.author,
        sponsor: node.sponsor,
      }),
      base_rev: parent?.rev ?? 0,
      stale: revision.parent_revision_id !== node.head_revision_id,
      ...mergedRevOf(k, revision),
    }
  })
  const pending_total = k.repos.revisions.countPending({ nodeId: parsed.node_id, author: parsed.author as Actor | undefined })
  return { items, next_cursor: page.next_cursor, pending_total }
}

export function mergedRevOf(k: CoreKernel, revision: RevisionSummary): { merged_rev?: number } {
  if (revision.state !== 'merged') return {}
  const id = k.repos.revisions.mergedResultOf(revision.id)
  const result = id ? k.repos.revisions.findById(id) : null
  return result ? { merged_rev: result.rev } : {}
}

/**
 * 提案の承認・却下（人だけ、Web のみ。decisions §7）。
 *
 * 土台が今の head でない提案は、head と重ならなければ 3 方向マージして新しい版 M を積み、提案は merged にする
 * （decisions §33）。提案を applied にしないのは「applied の版はどれも一度は head だった」を保つため
 * （提案を applied にすると、履歴の上で間の head が提案を消したように見える）。重なれば今までどおり conflicted。
 * head_rev が送られていれば、承認の前に見たマージ結果と今の head が同じかを確かめる。
 */
export function reviewProposal(
  k: CoreKernel,
  principal: Principal,
  revisionId: string,
  decision: 'approve' | 'reject',
  request: z.input<typeof ReviewRequest> = {},
): ReviewResult {
  assertPrincipal(principal)
  if (principal.role !== 'human') {
    throw forbidden('提案の承認・却下は人だけができます', 'Ask a human to review this proposal in the web UI.')
  }
  const parsed = parseInput(ReviewRequest, request, 'review')
  k.limiter?.take(principal.actor)

  return k.repos.transaction((repos) => {
    const proposal = repos.revisions.findById(revisionId)
    if (!proposal) throw notFound('提案', revisionId, [])
    if (proposal.state !== 'proposed') {
      throw validationFailed(`この版は既に ${proposal.state} です`, [{ path: 'revision', message: `state is ${proposal.state}` }], 'Reload the proposals list.')
    }
    const node = repos.nodes.findById(proposal.node_id)
    if (!node) throw new Error(`提案 ${proposal.id} のノードがありません`)
    if (decision === 'approve' && parsed.head_rev !== undefined && parsed.head_rev !== node.rev) {
      // 提案は proposed のまま。見たマージ結果と違うものを反映しないため（承認は人が中身を見て決めること §7）
      throw new SynapstorError(
        'REVISION_CONFLICT',
        `確認したあとに ${node.path} が r${parsed.head_rev} から r${node.rev} に進みました。マージの結果を見直してください`,
        'Reload the merge preview and review the merged result again before approving.',
        { conflict: { base_rev: parsed.head_rev, head_rev: node.rev, head_revision_id: node.head_revision_id } },
      )
    }
    const now = nowIso(k)

    let outcome: ReviewResult['outcome']
    let head: NodeWithBody = node
    let merged: { revision: Revision | null; base: Revision } | null = null
    let fastSnapshot: RevisionSnapshot | null = null
    if (decision === 'reject') {
      outcome = 'rejected'
    } else {
      const plan = planMerge(k, proposal, node)
      if (plan.kind === 'fast') {
        outcome = 'applied'
        fastSnapshot = plan.snapshot
      } else if (plan.kind === 'merge') {
        outcome = 'merged'
        merged = { revision: null, base: plan.base }
        if (!plan.unchanged) {
          const message = truncateChars(
            `auto-merge r${proposal.rev} onto r${node.rev} (base r${plan.base.rev})${proposal.message ? `: ${proposal.message}` : ''}`,
            LIMITS.reasonMaxChars,
          )
          merged.revision = {
            ...plan.snapshot,
            id: k.newId(),
            node_id: node.id,
            rev: repos.revisions.nextRev(node.id),
            parent_revision_id: node.head_revision_id,
            state: 'applied',
            // 中身を書いたのは提案者（承認者は reviews に残る）。既存の承認で提案の版がそのまま head になるのと揃える
            author: proposal.author,
            sponsor: proposal.sponsor ?? null,
            source: proposal.source,
            message,
            idempotency_key: null,
            created_at: now,
          }
          repos.revisions.insert(merged.revision)
        }
      } else {
        outcome = 'conflicted'
      }
    }

    if (!repos.revisions.transitionFromProposed(proposal.id, outcome)) {
      throw validationFailed('この提案は既に処理されています', [{ path: 'revision', message: 'already decided' }])
    }
    repos.revisions.recordReview({
      id: k.newId(),
      revision_id: proposal.id,
      decision,
      outcome,
      reviewer: principal.actor,
      comment: parsed.comment ?? null,
      created_at: now,
      // 版を積まなかったときは NULL。当時の head を指すと、未審査の head が出所の注意書きの上でレビュー済みに化ける（§30）
      result_revision_id: merged?.revision?.id ?? null,
    })

    if (outcome === 'applied' && fastSnapshot) {
      head = {
        ...fastSnapshot,
        id: node.id,
        rev: proposal.rev,
        head_revision_id: proposal.id,
        // 中身を書いたのは提案者。承認者は reviews に残る
        author: proposal.author,
        created_by: node.created_by,
        sponsor: node.sponsor ?? proposal.sponsor ?? null,
        created_at: node.created_at,
        updated_at: now,
      }
      const approved = head
      if (!guardUnique(k, approved, 'ops.new_path', () => repos.nodes.updateHead(approved, node.rev))) throw conflict(k, node, node.rev)
      reindex(k, head)
    } else if (merged?.revision) {
      const m = merged.revision
      head = {
        ...snapshotOf(m),
        id: node.id,
        rev: m.rev,
        head_revision_id: m.id,
        author: proposal.author,
        created_by: node.created_by,
        sponsor: node.sponsor ?? proposal.sponsor ?? null,
        created_at: node.created_at,
        updated_at: now,
      }
      const next = head
      if (!repos.nodes.updateHead(next, node.rev)) throw conflict(k, repos.nodes.findById(node.id) ?? node, node.rev)
      reindex(k, head)
    }

    if (merged) {
      const result = merged.revision ?? repos.revisions.findById(node.head_revision_id)
      if (!result) throw new Error(`ノード ${node.id} の head の版 ${node.head_revision_id} がありません`)
      log(k, 'approved', head, result.id, principal.actor, {
        decision,
        merged: true,
        proposal_revision_id: proposal.id,
        proposal_rev: proposal.rev,
        base_rev: merged.base.rev,
        head_rev: node.rev,
        ...(merged.revision ? { rev: merged.revision.rev } : { unchanged: true }),
        ...(head.status !== node.status ? { status: head.status } : {}),
      })
      return { outcome, revision: { ...toSummary(proposal), state: outcome }, node: toMeta(head), merged_revision: toSummary(result) }
    }
    const kind: ChangeKind = outcome === 'applied' ? 'approved' : (outcome as 'rejected' | 'conflicted')
    log(k, kind, head, proposal.id, principal.actor, {
      decision,
      ...(outcome === 'applied' && proposal.path !== node.path ? { from_path: node.path, to_path: proposal.path } : {}),
      ...(outcome === 'applied' && proposal.status !== node.status ? { status: proposal.status } : {}),
    })
    return { outcome, revision: { ...toSummary(proposal), state: outcome }, node: toMeta(head) }
  })
}

/**
 * GET /api/proposals/:revisionId/merge-preview。承認したら head がどうなるかを、承認と同じ判定で返す。
 * 承認は head_rev（ここで返す値）を添えて送り、その間に head が進んでいれば 409 で止める（decisions §33）。
 */
export function mergePreview(k: CoreKernel, principal: Principal, revisionId: string): MergePreviewResponse {
  assertPrincipal(principal)
  const proposal = k.repos.revisions.findById(revisionId)
  if (!proposal) throw notFound('提案', revisionId, [])
  const node = k.repos.nodes.findById(proposal.node_id)
  if (!node) throw new Error(`提案 ${proposal.id} のノードがありません`)
  const parent = proposal.parent_revision_id ? k.repos.revisions.findById(proposal.parent_revision_id) : null
  const response: MergePreviewResponse = {
    revision_id: proposal.id,
    state: proposal.state,
    base_rev: parent?.rev ?? 0,
    head_rev: node.rev,
    stale: proposal.parent_revision_id !== node.head_revision_id,
    mergeable: false,
    unchanged: false,
    merged_diff: '',
    meta_changes: [],
    conflicts: [],
    warnings: [],
  }
  if (proposal.state !== 'proposed') {
    response.warnings.push(`この提案は既に処理されています（${proposal.state}）`)
    return response
  }
  const plan = planMerge(k, proposal, node)
  if (plan.kind === 'conflict') {
    response.conflicts = plan.conflicts
    return response
  }
  response.mergeable = true
  response.unchanged = plan.kind === 'merge' && plan.unchanged
  response.merged_diff = unifiedDiff(`${node.path}@r${node.rev}`, `${plan.snapshot.path}@merged`, node.body, plan.snapshot.body)
  response.meta_changes = metaChanges(node, plan.snapshot)
  response.warnings = plan.warnings
  return response
}

/**
 * 承認したときの結果を決める（書かない）。reviewProposal と mergePreview が同じ判定を使うためにここ 1 か所に置く。
 * fast = 土台が head（提案をそのまま head に）、merge = 3 方向マージ、conflict = 承認しても conflicted。
 */
export function planMerge(
  k: CoreKernel,
  proposal: Revision,
  node: NodeWithBody,
):
  | { kind: 'fast'; snapshot: RevisionSnapshot; warnings: string[] }
  | { kind: 'merge'; snapshot: RevisionSnapshot; base: Revision; unchanged: boolean; warnings: string[] }
  | { kind: 'conflict'; conflicts: MergeConflictView[] } {
  if (proposal.parent_revision_id === node.head_revision_id) {
    const pathTaken = proposal.path !== node.path && (k.repos.nodes.findByPath(proposal.path)?.id ?? node.id) !== node.id
    if (pathTaken) return { kind: 'conflict', conflicts: [{ field: 'path', reason: 'invalid', message: `${proposal.path} は別のノードが使っています` }] }
    // 提案は作った時点で検査を通っているが、デザインの件数の上限はその後に埋まりうるので、承認の時点でも見直す（decisions §42）
    const design = checkDesignSnapshot(k, snapshotOf(proposal), node.id)
    if (design.issues.length > 0) {
      const detail = design.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')
      return { kind: 'conflict', conflicts: [{ field: 'validation', reason: 'invalid', message: `デザインの設定が規則に合いません: ${detail}` }] }
    }
    return { kind: 'fast', snapshot: snapshotOf(proposal), warnings: [] }
  }
  const base = proposal.parent_revision_id ? k.repos.revisions.findById(proposal.parent_revision_id) : null
  if (!base) return { kind: 'conflict', conflicts: [{ field: 'validation', reason: 'invalid', message: '提案の土台の版が見つかりません' }] }
  const result = mergeSnapshots(snapshotOf(base), snapshotOf(node), snapshotOf(proposal))
  if (!result.ok) return { kind: 'conflict', conflicts: result.conflicts }
  const warnings: string[] = []
  if (sameSnapshot(result.snapshot, node)) {
    return { kind: 'merge', snapshot: snapshotOf(node), base, unchanged: true, warnings: ['提案の中身はすでに今の版に入っています。承認しても版は増えません'] }
  }
  // マージの結果も、書き込みと同じ検査を通す（片方ずつは通っても、合わせると上限や記法に引っかかることがある）。
  // 秘密らしい文字列は head と比べて新しく入るものだけを見る（§32 より前から head にあるものでマージが止まらないように）
  try {
    for (const diagnostic of validateSnapshot(k, result.snapshot, node.id, node)) warnings.push(`注意: ${diagnostic.code ? `[${diagnostic.code}] ` : ''}${diagnostic.message}${diagnostic.fix ? ` -- fix: ${diagnostic.fix}` : ''}`)
    if (result.snapshot.path !== node.path) assertPathFree(k, result.snapshot.path, node.id)
  } catch (error) {
    if (!(error instanceof SynapstorError)) throw error
    const issues = (error.extra as { issues?: ValidationIssue[] } | undefined)?.issues ?? []
    const detail = issues.length > 0 ? `: ${issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}` : ''
    return { kind: 'conflict', conflicts: [{ field: 'validation', reason: 'invalid', message: `マージの結果が規則に合いません${detail}` }] }
  }
  if (result.bodyMergedBothSides) warnings.push('本文を両側が変えています。離れた箇所を合わせましたが、意味が噛み合うか確かめてください')
  if (result.tldrMayBeStale) warnings.push('要約（tldr）は片側のものです。もう片側の本文の変更を言い表しているか確かめてください')
  return { kind: 'merge', snapshot: result.snapshot, base, unchanged: false, warnings }
}
