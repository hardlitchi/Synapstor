import type { GraphNode, SimilarityLevel, SimilarityMeasure, SimilarityStatus, SimilarMapResponse, SimilarNode, SimilarResponse } from '@synapstor/shared'
import { computed, ref, watch, type Ref } from 'vue'

import { api } from '@/api'
import type { Point3 } from '@/composables/useGraphLayout'

/**
 * 内容の近さ（decisions §27、adr 0018）の画面の言葉と、地図のデータ。
 *
 * 軸の呼び名は「内容の近さ」に統一する。字面（既定）でも意味（埋め込み API）でも嘘にならないため。
 * 何で測ったかは必ず副文で添える（字面の近さを「意味が近い」と読ませないため、デビルズアドボケイトの条件）。
 * 「ベクトル」「埋め込み」は画面の操作文言に出さない。
 */

export const LEVEL_LABELS: Record<SimilarityLevel, string> = {
  very_close: 'とても近い',
  close: '近い',
  related: '少し近い',
}

export function measureNote(measure: SimilarityMeasure, model: string | null): string {
  return measure === 'lexical' ? '文字の重なりで測っています（言い換えは拾えません）' : `言葉の意味で測っています（${model ?? '埋め込み API'}）`
}

export const nameOfSimilar = (node: Pick<SimilarNode, 'title' | 'path'>) => node.title ?? node.path

/** 地図の座標（-1〜1 ほど）を、つながりの図の座標系（±500）に広げる。丸や文字の大きさは画素で決まるので、広さだけ合わせる。 */
const SPREAD = 420

export function useNearMap(options: { dims: Ref<2 | 3>; kind: Ref<string | null>; member: Ref<string | null>; measure: Ref<SimilarityMeasure | null>; active: Ref<boolean> }) {
  const map = ref<SimilarMapResponse | null>(null)
  const status = ref<SimilarityStatus | null>(null)
  const error = ref<string | null>(null)
  const loading = ref(false)
  const selectedId = ref<string | null>(null)
  const similar = ref<SimilarResponse | null>(null)
  const cluster = ref<number | null>(null)

  let loadSeq = 0
  async function load(): Promise<void> {
    if (!options.active.value) return
    // 絞り込みを続けて変えたとき、遅れて届いた前の条件の返事で上書きしない
    const seq = ++loadSeq
    loading.value = true
    try {
      const [nextStatus, nextMap] = await Promise.all([
        api().similarStatus(),
        api().similarMap({ dims: options.dims.value, ...(options.kind.value ? { kind: options.kind.value } : {}), ...(options.member.value ? { member: options.member.value } : {}), ...(options.measure.value ? { measure: options.measure.value } : {}) }),
      ])
      if (seq !== loadSeq) return
      status.value = nextStatus
      map.value = nextMap
      error.value = null
      if (cluster.value !== null && !nextMap.clusters.some((group) => group.id === cluster.value)) cluster.value = null
      if (selectedId.value && !nextMap.points.some((point) => point.node.id === selectedId.value)) selectedId.value = null
      await loadSimilar()
    } catch (e) {
      if (seq === loadSeq) error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  }

  async function loadSimilar(): Promise<void> {
    const id = selectedId.value
    if (!id) {
      similar.value = null
      return
    }
    try {
      const result = await api().similar(id, { limit: 8, ...(options.measure.value ? { measure: options.measure.value } : {}) })
      if (selectedId.value === id) similar.value = result
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    }
  }

  watch([options.dims, options.kind, options.member, options.measure, options.active], () => void load())
  watch(selectedId, () => void loadSimilar())

  const visible = computed(() => (map.value?.points ?? []).filter((point) => cluster.value === null || point.cluster === cluster.value))

  const nodes = computed<GraphNode[]>(() =>
    visible.value.map(({ node }) => ({ id: node.id, kind: node.kind, path: node.path, status: node.status, rev: node.rev, tags: node.tags, tldr: node.tldr, ...(node.title ? { title: node.title } : {}) })),
  )

  const positions = computed(() => {
    const out = new Map<string, Point3>()
    for (const point of visible.value) out.set(point.node.id, { x: point.x * SPREAD, y: point.y * SPREAD, z: point.z * SPREAD })
    return out
  })

  /** 線は選んだ点のぶんだけ描く（数百本を重ねると毛玉になり、位置で読む図の利点が消えるため）。 */
  const shown = computed(() => new Set(visible.value.map((point) => point.node.id)))
  const edges = computed(() =>
    (similar.value?.items ?? [])
      .filter((item) => item.linked && shown.value.has(item.node.id))
      .map((item) => ({ src: selectedId.value!, dst: item.node.id, type: 'link' as const })),
  )
  const hints = computed(() =>
    (similar.value?.items ?? [])
      .filter((item) => !item.linked && (item.level === 'very_close' || item.level === 'close') && shown.value.has(item.node.id))
      .map((item) => ({ src: selectedId.value!, dst: item.node.id })),
  )

  /** まとまりの名前は、まとまりに入る点の重心に置く。 */
  const groups = computed(() => {
    if (!map.value) return []
    return map.value.clusters.flatMap((group) => {
      const members = visible.value.filter((point) => point.cluster === group.id)
      if (members.length < 2) return []
      const mean = (pick: (p: (typeof members)[number]) => number) => (members.reduce((sum, p) => sum + pick(p), 0) / members.length) * SPREAD
      return [{ key: `c${group.id}`, label: group.label, x: mean((p) => p.x), y: mean((p) => p.y) - 24, z: mean((p) => p.z) }]
    })
  })

  const selected = computed(() => map.value?.points.find((point) => point.node.id === selectedId.value)?.node ?? null)
  const semanticReady = computed(() => status.value?.measures.some((m) => m.measure === 'semantic' && m.ready) ?? false)
  const semanticStatus = computed(() => status.value?.measures.find((m) => m.measure === 'semantic') ?? null)

  return { map, status, error, loading, selectedId, selected, similar, cluster, nodes, positions, edges, hints, groups, semanticReady, semanticStatus, load }
}
