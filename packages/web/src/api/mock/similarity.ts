import type {
  GraphEdge,
  GraphNode,
  NodeMeta,
  SimilarCluster,
  SimilarItem,
  SimilarityLevel,
  SimilarityStatus,
  SimilarMapResponse,
  SimilarNode,
  SimilarPair,
} from '@synapstor/shared'

import { layoutGraph } from '@/composables/useGraphLayout'

/**
 * 見本（モック）の内容の近さ。本物（core/src/similarity）は文字 n-gram の特徴ハッシュ + IDF + PCA だが、
 * 見本のデータは十数件なので、文字 2-gram の集合の重なり（Dice 係数）で十分に「それらしい」結果になる。
 * 画面の作りを確かめるためのもので、数値の目盛りは本物と同じではない。
 */

export interface MockSimilarInput {
  meta: NodeMeta
  body: string
  linked: (a: string, b: string) => boolean
}

const MODEL = 'ngram-hash-v1 (mock)'

function bigrams(text: string): Set<string> {
  const chars = Array.from(text.normalize('NFKC').toLowerCase().replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' '))
  const out = new Set<string>()
  for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i]! + chars[i + 1]!)
  return out
}

function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let common = 0
  for (const gram of a) if (b.has(gram)) common++
  return (2 * common) / (a.size + b.size)
}

function level(score: number): SimilarityLevel | null {
  if (score >= 0.6) return 'very_close'
  if (score >= 0.35) return 'close'
  return score > 0.12 ? 'related' : null
}

export function similarNode(meta: NodeMeta): SimilarNode {
  return { id: meta.id, kind: meta.kind, path: meta.path, status: meta.status, rev: meta.rev, tags: meta.tags, tldr: meta.tldr, title: meta.title, author: meta.author, updated_at: meta.updated_at }
}

export function createMockSimilarity(nodes: () => MockSimilarInput[]) {
  const scored = () => {
    const live = nodes().filter((node) => node.meta.kind !== 'scratchpad')
    const grams = live.map((node) => bigrams(`${node.meta.title ?? ''} ${node.meta.tldr} ${node.meta.tldr} ${node.body}`))
    const top = live.map((_, i) =>
      live
        .map((__, j) => ({ j, score: i === j ? -1 : dice(grams[i]!, grams[j]!) }))
        .filter((item) => item.j !== i)
        .sort((a, b) => b.score - a.score),
    )
    return { live, top }
  }
  const mutual = (top: Array<Array<{ j: number }>>, i: number, j: number) =>
    top[i]!.slice(0, 3).some((item) => item.j === j) && top[j]!.slice(0, 3).some((item) => item.j === i)

  return {
    status(): SimilarityStatus {
      const count = nodes().filter((node) => node.meta.kind !== 'scratchpad').length
      return { default_measure: 'lexical', measures: [{ measure: 'lexical', ready: true, model: MODEL, total: count, covered: count }] }
    },

    similar(ref: string, limit: number): { node: SimilarNode; items: SimilarItem[] } | null {
      const { live, top } = scored()
      const i = live.findIndex((node) => node.meta.id === ref || node.meta.path === ref)
      if (i < 0) return null
      const self = live[i]!
      return {
        node: similarNode(self.meta),
        items: top[i]!.slice(0, limit).map(({ j, score }) => {
          const lv = level(score)
          return {
            node: similarNode(live[j]!.meta),
            score: Math.round(score * 1000) / 1000,
            level: lv,
            linked: self.linked(self.meta.id, live[j]!.meta.id),
            duplicate: lv === 'very_close' && mutual(top, i, j),
          }
        }),
      }
    },

    pairs(dismissed: Set<string>, includeDismissed: boolean): { items: SimilarPair[]; dismissed: number } {
      const { live, top } = scored()
      const items: SimilarPair[] = []
      let dismissedCount = 0
      top.forEach((list, i) => {
        for (const { j, score } of list.slice(0, 3)) {
          const a = live[i]!.meta
          const b = live[j]!.meta
          if (a.id > b.id || !mutual(top, i, j)) continue
          const lv = level(score)
          if (lv !== 'very_close' && lv !== 'close') continue
          const isDismissed = dismissed.has(`${a.id}|${b.id}`)
          if (isDismissed) dismissedCount++
          if (isDismissed && !includeDismissed) continue
          items.push({ a: similarNode(a), b: similarNode(b), score: Math.round(score * 1000) / 1000, level: lv, linked: live[i]!.linked(a.id, b.id), dismissed: isDismissed })
        }
      })
      return { items: items.sort((x, y) => y.score - x.score), dismissed: dismissedCount }
    },

    map(dims: 2 | 3, kind?: string, member?: string): SimilarMapResponse {
      const { live, top } = scored()
      // 近い組を辺にして、つながりの図と同じ力学で並べる（本物は PCA から始めて近傍のばねで整える）
      const edges: GraphEdge[] = []
      top.forEach((list, i) => {
        for (const { j, score } of list.slice(0, 3)) if (score >= 0.2) edges.push({ src: live[i]!.meta.id, dst: live[j]!.meta.id, type: 'link' })
      })
      const graphNodes: GraphNode[] = live.map(({ meta }) => ({ id: meta.id, kind: meta.kind, path: meta.path, status: meta.status, rev: meta.rev, tags: meta.tags, tldr: meta.tldr }))
      const positions = layoutGraph(graphNodes, edges, null, dims)
      const radius = Math.max(...[...positions.values()].map((p) => Math.hypot(p.x, p.y, p.z)), 1)
      const groups = new Map<string, number>()
      const clusterOf = (path: string) => {
        const key = path.split('/').filter(Boolean).slice(0, 2).join('/') || '/'
        if (!groups.has(key)) groups.set(key, groups.size)
        return groups.get(key)!
      }
      const points = live
        .filter(({ meta }) => (kind ? meta.kind === kind : true) && (member ? (meta.sponsor ?? meta.created_by) === member : true))
        .map(({ meta }) => {
          const p = positions.get(meta.id) ?? { x: 0, y: 0, z: 0 }
          return { node: similarNode(meta), x: p.x / radius, y: p.y / radius, z: dims === 3 ? p.z / radius : 0, cluster: clusterOf(meta.path) }
        })
      const clusters: SimilarCluster[] = [...groups].map(([label, id]) => ({ id, label: `/${label}`, size: points.filter((p) => p.cluster === id).length }))
      const shown = new Set(points.map((p) => p.node.id))
      const links = edges
        .filter((edge) => shown.has(edge.src) && shown.has(edge.dst) && edge.src < edge.dst)
        .map((edge) => {
          const i = live.findIndex((node) => node.meta.id === edge.src)
          const score = top[i]!.find((item) => live[item.j]!.meta.id === edge.dst)?.score ?? 0
          return { a: edge.src, b: edge.dst, score: Math.round(score * 1000) / 1000, linked: live[i]!.linked(edge.src, edge.dst) }
        })
      return { measure: 'lexical', model: MODEL, dims, points, clusters, links }
    },
  }
}
