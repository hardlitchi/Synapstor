// 読み取り: 検索・一覧・木・ノードの取得・つながり（get_graph）・describe_schema。
import {
  DescribeSchemaInput,
  FetchNodeInput,
  GetGraphInput,
  GraphQuery,
  isUlid,
  LIMITS,
  ListNodesQuery,
  LookupNodesQuery,
  ResolveNodeQuery,
  TreeQuery,
  NODE_STATUSES,
  RELATION_TYPES,
  SearchIndexInput,
  selectGraph,
  SynapstorError,
  validateNodePath,
  type Actor,
  type GetNodeResponse,
  type GraphResponse,
  type GraphSelection,
  type ListNodesResponse,
  type LookupNodesResponse,
  type NodeSummary,
  type ResolveNodeResponse,
  type TreeResponse,
  type NodeWithBody,
  type OutlineEntry,
  type Principal,
  type RevisionSummary,
} from '@synapstor/shared'
import { vocabularySummary } from '@synapstor/shared'
import { z } from 'zod'
import type { SearchQuery } from '../../repositories.js'
import { notFound, parseInput, validationFailed } from '../errors.js'
import type { DescribeSchemaResult, FetchNodeResult, SearchIndexResult } from '../types.js'
import type { CoreKernel } from '../kernel.js'
import { loadResolvedHealthSettings } from './health.js'
import { agreementNotice } from './agreements.js'
import { ownedNodeIds } from './status.js'
import { recordRead } from './usage.js'
import { leaseOf, resolveNode, archiveRecord, retireRecord, revNotFound, provenanceNotice } from '../resolve.js'
import { assertPrincipal, toMeta, toSummary, safeJsonSchema } from '../helpers.js'

const MUTATION_OP_HELP: Record<string, string> = {
  replace_body: 'text: replaces the whole body',
  replace_section:
    'section + text: replaces the content under the heading, including subsections (keeps the heading); if text starts with a heading of the same level, the heading is replaced too',
  append: 'text [+ section]: appends to the end of the body, or to the end of the section',
  patch: 'diff: unified diff against the base_rev body',
  move: 'new_path: moves the node to another path',
}

/**
 * updated_since（ISO の日付・日時）を、DB の updated_at（UTC の ISO）と文字列で比べられる形にそろえる。
 * 読めない値を黙って無視すると「全件」が返り、差分のつもりが全件になるので VALIDATION_FAILED にする。
 */
export function normalizeSince(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const time = Date.parse(value)
  if (Number.isNaN(time)) {
    throw validationFailed('updated_since が日時として読めません', [{ path: 'updated_since', message: 'not an ISO date/time' }], 'Use e.g. 2026-12-01 or 2026-12-01T09:00:00Z.')
  }
  return new Date(time).toISOString()
}

export function searchIndex(k: CoreKernel, principal: Principal, input: z.input<typeof SearchIndexInput>): SearchIndexResult {
  assertPrincipal(principal)
  const parsed = parseInput(SearchIndexInput, input, 'search_index')
  const updatedSince = normalizeSince(parsed.updated_since)
  return runSearch(k, {
    ...(updatedSince ? { updatedSince } : {}),
    ...(parsed.missing_tag ? { missingTag: parsed.missing_tag } : {}),
    query: parsed.query,
    kind: parsed.kind,
    tags: parsed.tags,
    status: parsed.status,
    pathPrefix: parsed.path_prefix,
    limit: parsed.limit ?? LIMITS.searchLimitDefault,
    cursor: parsed.cursor,
  })
}

/** GET /api/nodes。search_index と同じ検索で、件数の上限だけ画面向けに広い。 */
export function listNodes(k: CoreKernel, principal: Principal, query: z.input<typeof ListNodesQuery>): ListNodesResponse {
  assertPrincipal(principal)
  const parsed = parseInput(ListNodesQuery, query, 'list_nodes')
  return runSearch(k, {
    query: parsed.query,
    kind: parsed.kind,
    tags: parsed.tags,
    status: parsed.status,
    pathPrefix: parsed.path_prefix,
    limit: parsed.limit ?? 50,
    cursor: parsed.cursor,
  })
}

/** 画面の木の 1 段（GET /api/tree）。段（子を持つもの）を先、葉を後に、それぞれ名前順で返す。 */
export function listTree(k: CoreKernel, principal: Principal, query: z.input<typeof TreeQuery>): TreeResponse {
  assertPrincipal(principal)
  const parsed = parseInput(TreeQuery, query, 'list_tree')
  // `/a/` も `/a` と同じ段として扱う。'' と '/' は最上段
  const rawParent = parsed.parent ?? ''
  let parentEnd = rawParent.length
  while (parentEnd > 0 && rawParent.charCodeAt(parentEnd - 1) === 47) parentEnd--
  const parent = rawParent.slice(0, parentEnd)
  const problem = parent === '' ? null : validateNodePath(parent)
  if (problem) {
    throw validationFailed('list_tree の入力が不正です', [{ path: 'parent', message: problem }], 'Pass a node path like /architecture, or omit parent for the top level.')
  }
  // 同じ status を 2 回渡す: 段の子と総数は別の SQL なので、片方だけ絞ると見出しの件数と木が食い違う
  const statuses = parsed.status ? [...new Set(parsed.status)] : undefined
  const children = k.repos.search
    .treeChildren(parent, statuses)
    .map((row) => ({ name: row.name, path: row.path, node: row.node, descendants: row.descendants }))
  // ファイラーと同じ並び
  children.sort((a, b) => {
    const folderA = a.descendants > 0 ? 0 : 1
    const folderB = b.descendants > 0 ? 0 : 1
    return folderA - folderB || a.name.localeCompare(b.name, 'ja')
  })
  return { parent, children, total: k.repos.search.countLive(statuses) }
}

/** パス・id からノードの 1 行を引く（GET /api/nodes/lookup）。本文のリンクと関係の表示用。 */
export function lookupNodes(k: CoreKernel, principal: Principal, query: z.input<typeof LookupNodesQuery>): LookupNodesResponse {
  assertPrincipal(principal)
  const parsed = parseInput(LookupNodesQuery, query, 'lookup_nodes')
  return { items: k.repos.search.lookup(parsed.paths ?? [], parsed.ids ?? []) }
}

/**
 * パスで開くリンク（画面の `/p/<パス>`）の解決（GET /api/nodes/resolve、decisions §35）。
 * resolveNode と同じ順（生きたノード → 保管済み → 移動の行き先）で引くが、保管済み・移動も成功として返す。
 * 画面はそれぞれ「削除されています」の帯・新しいパスへの置き換えで見せるので、エラーにして文面を解かせないため。
 * 移動の行き先が保管済みなら追わない（resolveNode と同じ。消えた先へ黙って連れて行かない）。
 */
export function resolveNodePath(k: CoreKernel, principal: Principal, query: Record<string, string | undefined>): ResolveNodeResponse {
  assertPrincipal(principal)
  const { path } = parseInput(ResolveNodeQuery, query, 'resolve_node')
  const summary = (node: NodeWithBody): NodeSummary => ({
    id: node.id,
    kind: node.kind,
    path: node.path,
    status: node.status,
    rev: node.rev,
    tags: node.tags,
    tldr: node.tldr,
    ...(node.title !== undefined ? { title: node.title } : {}),
    author: node.author,
    updated_at: node.updated_at,
  })
  if (!isUlid(path)) {
    const live = k.repos.nodes.findByRef(path)
    if (live) return { node: summary(live) }
    const archived = k.repos.nodes.findArchivedByPath(path)
    if (archived) return { node: summary(archived) }
    const move = k.repos.changeLog.findLastMoveFrom(path)
    const target = move ? k.repos.nodes.findById(move.node_id) : null
    if (move && target && target.status !== 'archived' && target.path !== path) {
      return { node: summary(target), moved: { from: path, at: move.at, by: move.actor } }
    }
  }
  const purged = isUlid(path) ? null : k.repos.purges.findLastByPath(path)
  if (purged) {
    throw new SynapstorError(
      'NOT_FOUND',
      `${path} は ${purged.purged_at} に ${purged.purged_by} が完全に消しました（理由: ${purged.reason}）`,
      'It was purged and cannot be restored.',
      { did_you_mean: k.repos.nodes.suggestPaths(path, 5) },
    )
  }
  throw notFound('ノード', path, k.repos.nodes.suggestPaths(path, 5))
}

export function runSearch(k: CoreKernel, query: SearchQuery): SearchIndexResult {
  const result = k.repos.search.search(query)
  return {
    items: result.items,
    next_cursor: result.next_cursor,
    total_est: result.total_est,
    ...(result.retired_hidden > 0 ? { retired_hidden: result.retired_hidden } : {}),
    ...(result.term_hits ? { term_hits: result.term_hits } : {}),
  }
}

export function fetchNode(k: CoreKernel, principal: Principal, input: z.input<typeof FetchNodeInput>): FetchNodeResult {
  assertPrincipal(principal)
  const parsed = parseInput(FetchNodeInput, input, 'fetch_node')
  const node = resolveNode(k, parsed.ref)
  // 読まれ方（§57）。見つかったノードだけを数える（30 分以内の読み直し・続きのページは数えない）
  recordRead(k, principal, node.id)

  let source = node.body
  let revision: RevisionSummary | null = null
  if (parsed.rev !== undefined && parsed.rev !== node.rev) {
    const found = k.repos.revisions.findByRev(node.id, parsed.rev)
    if (!found) throw revNotFound(node, parsed.rev)
    source = found.body
    revision = toSummary(found)
  }

  const outline = k.analyzer.outline(source)
  const result: FetchNodeResult = {
    node: toMeta(node),
    revision,
    outline,
    body: null,
    sections: [],
    missing_sections: [],
    offset: 0,
    next_offset: null,
    total_chars: Array.from(source).length,
    pending_proposals: k.repos.revisions.countPending({ nodeId: node.id }),
    lease: leaseOf(k, node),
  }
  const archived = archiveRecord(k, node)
  if (archived) result.archived = archived
  const deprecated = retireRecord(k, node)
  if (deprecated) result.deprecated = deprecated
  if (k.repos.importOrigins.isImported(node.id)) result.imported = true
  const provenance = provenanceNotice(k, principal, node, revision)
  if (provenance) result.provenance_notice = provenance
  const agreement = agreementNotice(k, node)
  if (agreement) result.agreement_notice = agreement
  const include = new Set(parsed.include ?? [])
  if (include.has('relations')) result.relations = node.relations
  if (include.has('backlinks')) result.backlinks = k.repos.nodes.listBacklinks(node.id)

  if (parsed.outline_only) return result

  let text = source
  if (parsed.sections && parsed.sections.length > 0) {
    const ranges: Array<{ start: number; end: number; entry: OutlineEntry }> = []
    for (const wanted of parsed.sections) {
      const range = k.analyzer.section(source, wanted)
      if (!range) result.missing_sections.push(wanted)
      else ranges.push({ start: range.start, end: range.end, entry: { depth: range.depth, text: range.text, anchor: range.anchor } })
    }
    if (ranges.length === 0) {
      throw new SynapstorError(
        'NOT_FOUND',
        `指定した節が見つかりません: ${parsed.sections.join(', ')}`,
        'Use one of did_you_mean (anchors from the outline), or fetch with outline_only: true first.',
        { did_you_mean: outline.map((entry) => entry.anchor).slice(0, 20) },
      )
    }
    // 親と子の節を両方頼まれたとき、子の中身を二重に返さないよう、包まれる範囲は捨てる
    ranges.sort((a, b) => a.start - b.start || b.end - a.end)
    const kept: typeof ranges = []
    for (const range of ranges) {
      const last = kept[kept.length - 1]
      if (last && range.start >= last.start && range.end <= last.end) continue
      kept.push(range)
    }
    result.sections = kept.map((range) => range.entry)
    text = kept.map((range) => source.slice(range.start, range.end).replace(/\n+$/, '')).join('\n\n')
  }

  if (parsed.collapse_blocks) {
    // 畳むのは節を選んだ後。先に畳むと節の位置（文字の範囲）がずれるため。
    // offset / next_offset は畳んだ後の文字列で数える（同じ引数で呼び直せば同じ文字列になる）
    const collapsed = k.analyzer.collapseBlocks(text, { summarize: (lang, code) => k.plugins.getNotation(lang)?.summarize?.(code) })
    // 畳むものが無かったときは立てない。立てると「原文ではない」と読んだエージェントが、
    // 編集の前に同じ本文を読み直してトークンを無駄にするため（M4 の dogfood で気付いた）
    if (collapsed !== text) {
      text = collapsed
      result.collapsed = true
    }
  }

  // 文字数（コードポイント）で切る。UTF-16 で切ると絵文字や一部の漢字が割れるため
  const chars = Array.from(text)
  const offset = Math.min(parsed.offset ?? 0, chars.length)
  const max = parsed.max_chars ?? LIMITS.fetchMaxCharsDefault
  const end = Math.min(offset + max, chars.length)
  result.body = chars.slice(offset, end).join('')
  result.offset = offset
  result.total_chars = chars.length
  result.next_offset = end < chars.length ? end : null
  return result
}

/** GET /api/nodes/:id（画面用。本文は丸ごと返す）。 */
export function getNode(k: CoreKernel, principal: Principal, id: string, rev?: number): GetNodeResponse {
  assertPrincipal(principal)
  const node = k.repos.nodes.findById(id)
  if (!node) throw notFound('ノード', id, [])
  let body = node.body
  if (rev !== undefined && rev !== node.rev) {
    const found = k.repos.revisions.findByRev(node.id, rev)
    if (!found) throw revNotFound(node, rev)
    body = found.body
  }
  const archived = archiveRecord(k, node)
  const deprecated = retireRecord(k, node)
  return {
    node: toMeta(node),
    body,
    outline: k.analyzer.outline(body),
    backlinks: k.repos.nodes.listBacklinks(node.id),
    pending_proposals: k.repos.revisions.countPending({ nodeId: node.id }),
    lease: leaseOf(k, node),
    ...(archived ? { archived } : {}),
    ...(deprecated ? { deprecated } : {}),
  }
}

/** get_graph。起点の周辺（ref を省けば全体の概観）のノードと辺。 */
export function getGraph(k: CoreKernel, principal: Principal, input: z.input<typeof GetGraphInput>): GraphResponse {
  assertPrincipal(principal)
  const parsed = parseInput(GetGraphInput, input, 'get_graph')
  return runGraph(k, parsed.ref, { ...parsed, pathPrefix: parsed.path_prefix, limit: parsed.limit ?? LIMITS.graphNodesDefault })
}

/** GET /api/graph。get_graph と同じ切り出しで、件数の上限だけ画面向けに広い。 */
export function graphForWeb(k: CoreKernel, principal: Principal, query: z.input<typeof GraphQuery>): GraphResponse {
  assertPrincipal(principal)
  const parsed = parseInput(GraphQuery, query, 'graph')
  return runGraph(k, parsed.ref, { ...parsed, pathPrefix: parsed.path_prefix, ...(parsed.member ? { only: ownedNodeIds(k, parsed.member as Actor) } : {}), limit: parsed.limit ?? LIMITS.graphNodesWebDefault })
}

export function runGraph(k: CoreKernel, ref: string | undefined, selection: Omit<GraphSelection, 'root'>): GraphResponse {
  // 起点は先に引く。無ければ NOT_FOUND（did_you_mean 付き）にして、全体を読む前に止める
  const root = ref === undefined ? undefined : resolveNode(k, ref)
  const graph = k.repos.nodes.loadLiveGraph()
  return selectGraph(graph, {
    ...selection,
    ...(root
      ? { root: { id: root.id, kind: root.kind, path: root.path, status: root.status, rev: root.rev, tags: root.tags, tldr: root.tldr, ...(root.title !== undefined ? { title: root.title } : {}) } }
      : {}),
  })
}

export function describeSchema(k: CoreKernel, principal: Principal, input: z.input<typeof DescribeSchemaInput> = {}): DescribeSchemaResult {
  assertPrincipal(principal)
  const parsed = parseInput(DescribeSchemaInput, input, 'describe_schema')
  let kinds = k.plugins.listKinds()
  if (parsed.kind) {
    const kind = k.plugins.getKind(parsed.kind)
    if (!kind) {
      throw notFound('kind', parsed.kind, kinds.map((k) => k.name))
    }
    kinds = [kind]
  }
  const vocabulary = vocabularySummary(loadResolvedHealthSettings(k))
  return {
    kinds: kinds.map((kind) => ({
      name: kind.name,
      description: kind.description,
      governance: kind.governanceDefault,
      plugin: kind.plugin,
      frontmatter_schema: kind.frontmatterSchema ? safeJsonSchema(kind.frontmatterSchema) : null,
    })),
    notations: k.plugins.listNotations().map((n) => ({
      fence: n.fence,
      plugin: n.plugin,
      validates: typeof n.validate === 'function',
      summarizes: typeof n.summarize === 'function',
      ...(n.hint ? { hint: n.hint } : {}),
    })),
    plugin_tools: k.plugins.listTools().map((tool) => ({ name: tool.name, description: tool.description })),
    statuses: NODE_STATUSES,
    relation_types: RELATION_TYPES,
    mutation_ops: MUTATION_OP_HELP,
    limits: { ...LIMITS },
    ...(vocabulary ? { vocabulary } : {}),
    similarity: k.similarity.describe(),
    coordination: {
      repos:
        'project / app nodes may list git remotes in repos (create_node / propose_mutation; any URL form, stored normalized as host/owner/repo). report_status project=<git remote> matches them first, then legacy repo: tags, then /projects/<slug> for projects without repos. One repo belongs to at most one live node.',
      task_leases:
        'claim_task takes a task for your session for lease_minutes (renewed by report_status update or another claim_task). While the lease is live only its holder edits the task directly (others, even the creator, propose). It frees on release_task, expiry, or when the holder session ends; then anyone may claim it (a takeover revision is recorded). Humans can always release.',
      project_auto_create: k.projectAutoCreate,
    },
  }
}
