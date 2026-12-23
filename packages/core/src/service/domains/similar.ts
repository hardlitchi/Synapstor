// 内容の近さ（decisions §27）: 近いノード・重複の候補・地図・ベクトル検索と、2 つのノードをまとめる操作。
import {
  LIMITS,
  SearchIndexInput,
  DismissPairRequest,
  MergeNodesRequest,
  SimilarMapQuery,
  SimilarPairsQuery,
  SimilarQuery,
  type SimilarityStatus,
  type SimilarMapResponse,
  type SimilarPairsResponse,
  type SimilarResponse,
  type Actor,
  type NodeStatus,
  type Principal,
  lifecycleOf,
  retirementTier,
} from '@synapstor/shared'
import { z } from 'zod'
import { forbidden, parseInput, validationFailed } from '../errors.js'
import type { MutationOutcome, SearchIndexResult } from '../types.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { resolveNode } from '../resolve.js'
import { assertPrincipal } from '../helpers.js'
import { normalizeSince, runSearch } from './read.js'
import { proposeMutation, archiveNode } from './write.js'
import { ownedNodeIds } from './status.js'

export function similarityStatus(k: CoreKernel, principal: Principal): SimilarityStatus {
  assertPrincipal(principal)
  return k.similarity.status()
}

/** GET /api/similar。そのノードに内容の近いノード（つながっているか・重複の候補か付き）。 */
export function similarNodes(k: CoreKernel, principal: Principal, query: z.input<typeof SimilarQuery>): SimilarResponse {
  assertPrincipal(principal)
  const parsed = parseInput(SimilarQuery, query, 'similar')
  return k.similarity.similar(parsed.node, { limit: parsed.limit ?? LIMITS.similarLimitDefault, ...(parsed.measure ? { measure: parsed.measure } : {}) })
}

/** GET /api/similar/pairs。重複の候補の組（相互に上位で、近い以上）。 */
export function similarPairs(k: CoreKernel, principal: Principal, query: z.input<typeof SimilarPairsQuery> = {}): SimilarPairsResponse {
  assertPrincipal(principal)
  const parsed = parseInput(SimilarPairsQuery, query, 'similar_pairs')
  return k.similarity.pairs({
    includeDismissed: parsed.include_dismissed === 'true',
    includeRetired: parsed.include_retired === 'true',
    limit: parsed.limit ?? 50,
    ...(parsed.measure ? { measure: parsed.measure } : {}),
  })
}

/** GET /api/similar/map。地図の座標（位置は目安）・まとまり・近さの線。 */
export function similarMap(k: CoreKernel, principal: Principal, query: z.input<typeof SimilarMapQuery> = {}): SimilarMapResponse {
  assertPrincipal(principal)
  const parsed = parseInput(SimilarMapQuery, query, 'similar_map')
  return k.similarity.map({
    dims: parsed.dims === '3' ? 3 : 2,
    ...(parsed.measure ? { measure: parsed.measure } : {}),
    ...(parsed.kind ? { kind: parsed.kind } : {}),
    ...(parsed.tags ? { tags: parsed.tags } : {}),
    ...(parsed.path_prefix ? { pathPrefix: parsed.path_prefix } : {}),
    ...(parsed.member ? { only: ownedNodeIds(k, parsed.member as Actor) } : {}),
  })
}

/** 「別物として扱う」。人の判断の記録なので人だけ（エージェントに候補を消させない）。 */
export function dismissSimilarPair(k: CoreKernel, principal: Principal, request: z.input<typeof DismissPairRequest>): { ok: true } {
  assertPrincipal(principal)
  if (principal.role !== 'human') throw forbidden('重複の候補の判断は人だけができます', 'Ask a human to review duplicate candidates in the web UI.')
  const parsed = parseInput(DismissPairRequest, request, 'similar_dismiss')
  k.similarity.dismiss(parsed.a, parsed.b, principal.actor, parsed.undo === true)
  return { ok: true }
}

/**
 * 人が 2 つのノードを 1 つにまとめる: 残す側の本文を差し替え（省けば末尾に相手の本文を足す）、supersedes に相手を入れ、
 * 相手を保管する。1 トランザクションで行い、片方だけ書けて重複が残る・内容が消える、という途中の状態を作らない。
 * 自動ではまとめない（誤検知で知識が失われるのが一番怖いので、必ず人が中身を見てから）。
 */
export function mergeNodes(k: CoreKernel, principal: Principal, request: z.input<typeof MergeNodesRequest>): { keep: MutationOutcome; drop: MutationOutcome } {
  assertPrincipal(principal)
  if (principal.role !== 'human') {
    throw forbidden('まとめる操作は人だけができます', 'Propose the merged body with propose_mutation (set supersedes) and name the node to archive in the reason.')
  }
  const parsed = parseInput(MergeNodesRequest, request, 'merge_nodes')
  return k.repos.transaction(() => {
    const keep = resolveNode(k, parsed.keep)
    const drop = resolveNode(k, parsed.drop)
    if (keep.id === drop.id) throw validationFailed('同じノードはまとめられません', [{ path: 'drop', message: 'same node as keep' }])
    const date = nowIso(k).slice(0, 10)
    const body =
      parsed.body ??
      `${keep.body.trimEnd()}\n\n## ${drop.title ?? drop.path} からまとめた内容\n\n> まとめ元: [${drop.path}](${drop.path})（${date}、${principal.actor}）\n\n${drop.body.trim()}\n`
    const supersedes = [...new Set([...(keep.relations.supersedes ?? []), drop.id])]
    const kept = proposeMutation(k, principal, {
      ref: keep.id,
      base_rev: parsed.keep_base_rev,
      ops: [{ op: 'replace_body', text: body }],
      supersedes,
      reason: parsed.reason ?? `merged ${drop.path} into this node`,
      ...(parsed.tldr ? { tldr: parsed.tldr } : { tldr_unchanged_ack: true }),
    })
    const dropped = archiveNode(k, principal, { ref: drop.id, base_rev: parsed.drop_base_rev, reason: `merged into ${keep.path}` })
    return { keep: kept, drop: dropped }
  })
}

/**
 * search_index の mode=vector / hybrid（MCP から）。埋め込み API で検索語をベクトルにすることがあるので非同期。
 * hybrid は全文検索とベクトルの順位を RRF（k=60）で混ぜる。表示する点数は全次元のコサイン（RRF の値は直感で読めないため）。
 * ページ送りは無い（上位だけで判断する用途なので next_cursor は常に none）。
 */
export async function searchByContent(
  k: CoreKernel,
  principal: Principal,
  input: z.input<typeof SearchIndexInput>,
): Promise<SearchIndexResult & { scores: Map<string, number>; measure: string; model: string; mode: 'vector' | 'hybrid' }> {
  assertPrincipal(principal)
  const parsed = parseInput(SearchIndexInput, input, 'search_index')
  const mode = parsed.mode === 'hybrid' ? 'hybrid' : 'vector'
  if (parsed.query && parsed.similar_to) {
    throw validationFailed('query と similar_to は同時に使えません', [{ path: 'similar_to', message: 'use either query or similar_to' }], 'Pass query (text) or similar_to (a node), not both.')
  }
  if (parsed.cursor) {
    throw validationFailed('mode=vector / hybrid にはページ送りがありません', [{ path: 'cursor', message: 'not supported for vector/hybrid' }], 'Raise limit instead (max 25).')
  }
  const limit = parsed.limit ?? LIMITS.searchLimitDefault
  const statuses = new Set<NodeStatus>(parsed.status && parsed.status.length > 0 ? parsed.status : ['draft', 'active'])
  const prefix = parsed.path_prefix ? trimTrailingSlashes(parsed.path_prefix) : undefined
  const since = normalizeSince(parsed.updated_since)
  const missing = parsed.missing_tag
  const matchesRest = (node: { kind: string; tags: string[]; status: NodeStatus; path: string; updated_at?: string }) =>
    (!since || (node.updated_at ?? '') >= since) &&
    (!missing || !node.tags.some((tag) => (missing.endsWith(':') ? tag.startsWith(missing) : tag === missing))) &&
    (parsed.kind ? node.kind === parsed.kind : node.kind !== 'scratchpad') &&
    (parsed.tags ?? []).every((tag) => node.tags.includes(tag)) &&
    (!prefix || node.path === prefix || node.path.startsWith(`${prefix}/`))
  // status だけを理由に外した引退を数える（フッターで「引退が N 件隠れている」と伝えるため。decisions §28）
  const retiredSeen = new Set<string>()
  const accepts = (node: { id?: string; kind: string; tags: string[]; status: NodeStatus; path: string }) => {
    if (!matchesRest(node)) return false
    if (statuses.has(node.status)) return true
    if (node.status === 'deprecated' && node.id) retiredSeen.add(node.id)
    return false
  }
  const vector = await k.similarity.vectorSearch({
    limit: mode === 'hybrid' ? 50 : limit,
    // 走査中に kind / tags / path と「表示する status か引退」で絞る。引退を残すのは retired_hidden を数えるため
    prefilter: (node) => matchesRest(node) && (statuses.has(node.status) || node.status === 'deprecated'),
    accepts,
    ...(parsed.similar_to ? { similarTo: parsed.similar_to } : {}),
    ...(parsed.query ? { text: parsed.query } : {}),
  })
  const scores = new Map(vector.items.map((hit) => [hit.node.id, hit.score]))
  let items = vector.items.map((hit) => hit.node)
  if (mode === 'hybrid') {
    const keyword = parsed.query
      ? runSearch(k, { query: parsed.query, kind: parsed.kind, tags: parsed.tags, status: parsed.status, pathPrefix: parsed.path_prefix, ...(since ? { updatedSince: since } : {}), ...(missing ? { missingTag: missing } : {}), limit: 50 }).items
      : []
    const rank = new Map<string, number>()
    const byId = new Map<string, (typeof items)[number] | (typeof keyword)[number]>()
    const RRF_K = 60
    keyword.forEach((hit, i) => {
      rank.set(hit.id, (rank.get(hit.id) ?? 0) + 1 / (RRF_K + i + 1))
      byId.set(hit.id, hit)
    })
    items.forEach((hit, i) => {
      rank.set(hit.id, (rank.get(hit.id) ?? 0) + 1 / (RRF_K + i + 1))
      if (!byId.has(hit.id)) byId.set(hit.id, hit)
    })
    items = [...rank]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([id]) => byId.get(id)!)
      .filter((hit) => accepts(hit)) as typeof items
  }
  // 段（現役 → 完了した task → 引退）で分け、段の中はベクトル / RRF の順のまま。sort は安定なので順は崩れない
  items = [...items].sort((a, b) => retirementTier(a) - retirementTier(b))
  const shown = items.slice(0, limit)
  const retiredHidden = statuses.has('deprecated') ? 0 : retiredSeen.size
  return {
    ...(retiredHidden > 0 ? { retired_hidden: retiredHidden, retired_hidden_partial: true } : {}),
    items: shown.map((hit) => ({
      id: hit.id,
      kind: hit.kind,
      path: hit.path,
      status: hit.status,
      rev: hit.rev,
      tags: hit.tags,
      tldr: hit.tldr,
      author: hit.author as Actor,
      updated_at: hit.updated_at,
      ...(hit.title ? { title: hit.title } : {}),
    })),
    next_cursor: null,
    total_est: shown.length,
    scores,
    measure: vector.measure,
    model: vector.model,
    mode,
  }
}

/**
 * エージェントが作ったノードに、字面のとても近い既存ノードがあれば warning を添える（書き込みは止めない）。
 * 近さの計算で何が起きても書き込みの結果は変えない（索引は派生データで、正は書けたノードのほう）。
 */
export function withNearDuplicates(k: CoreKernel, principal: Principal, outcome: MutationOutcome): MutationOutcome {
  if (principal.role === 'human' || outcome.replayed || outcome.outcome !== 'applied' || k.bulkDepth > 0) return outcome
  try {
    const near = k.similarity.nearDuplicates(outcome.node.id, LIMITS.nearDuplicateWarnings)
    if (near.length === 0) return outcome
    const warnings = near.map((hit) => ({
      severity: 'warning' as const,
      // 引退したものも警告に残す（decisions §28）。外すと、取り下げた task や廃止した制約が黙って作り直される。
      // 「そちらを直せ」ではなく「なぜ終わったかを読め」と伝える
      message:
        hit.node.status === 'deprecated'
          ? `near-duplicate s${hit.score.toFixed(2)} ${hit.node.path} (${hit.node.id}) r${hit.node.rev} is RETIRED (deprecated${lifecycleOf(hit.node.tags) ? `, lifecycle:${lifecycleOf(hit.node.tags)}` : ''}): fetch_node it to read why before redoing it; if the new node is still needed, say why in its body`
          : `near-duplicate s${hit.score.toFixed(2)} ${hit.node.path} (${hit.node.id}) r${hit.node.rev}: if it is the same topic, update that node instead and archive this one`,
    }))
    return { ...outcome, warnings: [...outcome.warnings, ...warnings] }
  } catch {
    return outcome
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return end === value.length ? value : value.slice(0, end)
}
