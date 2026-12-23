import type { GraphEdge, GraphNode, GraphResponse } from './api.js'
import { LIMITS } from './limits.js'
import { EDGE_TYPES, type EdgeType } from './node.js'
import type { GraphDirection } from './tools/schemas.js'

/**
 * =============================================================================
 * つながり（グラフ）の切り出し
 * =============================================================================
 * 生きているノードと辺の全体から、起点の周辺（または全体の概観）を切り出す。
 * core（本物）と Web の見本（mock）が同じ結果を返すよう、DB に依らない純粋な関数としてここに置く。
 *
 * 全体を受け取ってから絞るのは、辺の行が id 3 つだけと軽く、想定の規模（数千ノード）なら
 * 段ごとに SQL を投げるより速くて単純なため。規模が変わったら core 側で読み込みを絞る。
 */

export interface GraphSelection {
  /** 起点。全体の概観なら省く。保管済みでも起点には使える（周辺は生きているノードだけ）。 */
  root?: GraphNode
  depth?: number
  direction?: GraphDirection
  types?: readonly EdgeType[]
  kind?: string
  tags?: readonly string[]
  pathPrefix?: string
  /** このノードだけ（持ち主での絞り込み）。GraphNode は作者を持たないので、呼ぶ側が id に直して渡す。 */
  only?: ReadonlySet<string>
  limit: number
}

export function selectGraph(all: { nodes: readonly GraphNode[]; edges: readonly GraphEdge[] }, selection: GraphSelection): GraphResponse {
  const types = new Set<EdgeType>(selection.types && selection.types.length > 0 ? selection.types : EDGE_TYPES)
  const byId = new Map(all.nodes.map((node) => [node.id, node]))
  if (selection.root) byId.set(selection.root.id, selection.root)
  const edges = all.edges.filter((edge) => types.has(edge.type) && byId.has(edge.src) && byId.has(edge.dst) && edge.src !== edge.dst)
  const accepts = nodeFilter(selection)

  const picked = selection.root
    ? neighborhood(selection.root, byId, edges, accepts, selection)
    : overview(all.nodes.filter(accepts), edges)

  const kept = picked.slice(0, Math.max(1, selection.limit))
  const keptIds = new Set(kept.map((node) => node.id))
  const keptEdges = edges
    .filter((edge) => keptIds.has(edge.src) && keptIds.has(edge.dst))
    .sort((a, b) => compare(a.src, b.src) || compare(a.type, b.type) || compare(a.dst, b.dst))
  return {
    root: selection.root?.id ?? null,
    nodes: kept,
    edges: dedupe(keptEdges),
    total_nodes: picked.length,
    truncated: kept.length < picked.length,
  }
}

/**
 * 起点から幅優先で広げる。同じ段の中はパス順にして、何度呼んでも同じ順・同じ切りかたになるようにする
 * （limit で切るのは末尾 = 遠い段から。エージェントが limit を上げて呼び直したとき、前の結果が先頭に残る）。
 * 条件（kind・タグ・パス・持ち主）に合わないノードは含めず、その先へも広げない。
 */
function neighborhood(
  root: GraphNode,
  byId: Map<string, GraphNode>,
  edges: readonly GraphEdge[],
  accepts: (node: GraphNode) => boolean,
  selection: GraphSelection,
): GraphNode[] {
  const direction = selection.direction ?? 'both'
  const maxDepth = Math.min(Math.max(1, selection.depth ?? 1), LIMITS.graphDepthMax)
  const next = new Map<string, Set<string>>()
  const link = (from: string, to: string) => {
    let set = next.get(from)
    if (!set) next.set(from, (set = new Set()))
    set.add(to)
  }
  for (const edge of edges) {
    if (direction !== 'in') link(edge.src, edge.dst)
    if (direction !== 'out') link(edge.dst, edge.src)
  }

  const out: GraphNode[] = [{ ...root, depth: 0 }]
  const seen = new Set([root.id])
  let frontier = [root.id]
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const found: GraphNode[] = []
    for (const id of frontier) {
      for (const neighborId of next.get(id) ?? []) {
        if (seen.has(neighborId)) continue
        seen.add(neighborId)
        const neighbor = byId.get(neighborId)
        if (neighbor && accepts(neighbor)) found.push({ ...neighbor, depth })
      }
    }
    found.sort((a, b) => compare(a.path, b.path))
    out.push(...found)
    frontier = found.map((node) => node.id)
  }
  return out
}

/** 全体の概観。つながりの多いノードから並べ、limit で切ったときにハブが残るようにする。 */
function overview(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): GraphNode[] {
  const ids = new Set(nodes.map((node) => node.id))
  const degree = new Map<string, number>()
  for (const edge of edges) {
    if (!ids.has(edge.src) || !ids.has(edge.dst)) continue
    degree.set(edge.src, (degree.get(edge.src) ?? 0) + 1)
    degree.set(edge.dst, (degree.get(edge.dst) ?? 0) + 1)
  }
  return nodes.map(({ depth: _depth, ...node }) => node).sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || compare(a.path, b.path))
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return end === value.length ? value : value.slice(0, end)
}

function nodeFilter(selection: GraphSelection): (node: GraphNode) => boolean {
  const prefix = selection.pathPrefix ? trimTrailingSlashes(selection.pathPrefix) : ''
  return (node) => {
    if (node.status === 'archived') return false
    if (selection.only && !selection.only.has(node.id)) return false
    if (selection.kind && node.kind !== selection.kind) return false
    if (selection.tags && !selection.tags.every((tag) => node.tags.includes(tag))) return false
    if (prefix && node.path !== prefix && !node.path.startsWith(`${prefix}/`)) return false
    return true
  }
}

function dedupe(edges: GraphEdge[]): GraphEdge[] {
  const seen = new Set<string>()
  return edges.filter((edge) => {
    const key = `${edge.src} ${edge.dst} ${edge.type}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
