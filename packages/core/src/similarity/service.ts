import { createHash } from 'node:crypto'

import {
  SynapstorError,
  type MeasureStatus,
  type SimilarCluster,
  type SimilarItem,
  type SimilarityLevel,
  type SimilarityMeasure,
  type SimilarityStatus,
  type SimilarMapPoint,
  type SimilarMapResponse,
  type SimilarNode,
  type SimilarPair,
} from '@synapstor/shared'

import type { Repositories } from '../repositories.js'
import type { Clock } from '../util/clock.js'
import { LEXICAL_DIMS, LEXICAL_MODEL, lexicalFeatures, type SparseVector } from './lexical.js'
import type { EmbeddingProvider } from './provider.js'
import { extractText, joinedText, type ExtractedText } from './text.js'
import {
  allPairs,
  applyIdf,
  DenseVectorSet,
  embedLayout,
  nearestTo,
  pcaCoordinates,
  SparseVectorSet,
  sphericalKMeans,
  type AllPairs,
  type VectorSet,
} from './vectors.js'

/**
 * 内容の近さの索引（decisions §27、adr 0018）。serve のメモリに持つ派生データで、DB の正（nodes）から
 * いつでも作り直せる。
 *
 * - lexical（字面）: 本文から毎回作る。安いので保存しない
 * - semantic（埋め込み API）: node_embeddings に保存したものを読む。計算は syncSemantic（serve が listen の後に回す）
 *
 * 読み取りのたびに nodes の id・rev を見て、変わったノードだけを作り直す（書き込みの経路に手を入れず、
 * CLI の取り込みなど serve の外で書かれた分も拾えるように）。
 */

export interface SimilarityOptions {
  provider?: EmbeddingProvider | null
  /** semantic で送らないパス（前方一致）とタグ。既定 `sec:private`。 */
  excludePaths?: readonly string[]
  excludeTags?: readonly string[]
  /** semantic に送る 1 件の文字数の上限。 */
  maxChars?: number
}

interface Entry {
  meta: SimilarNode
  protected: boolean
  text: ExtractedText
  features: SparseVector
}

interface Thresholds {
  veryClose: number
  close: number
}

/** 分布から閾値を決められないとき（組が少ない）の下限。分位点で決めた値もこれより下にはしない。 */
const FLOORS: Record<SimilarityMeasure, Thresholds> = {
  lexical: { veryClose: 0.6, close: 0.38 },
  semantic: { veryClose: 0.86, close: 0.72 },
}
/**
 * 分位点で決めた閾値の上限。そっくりな組（コピー）が多い保管庫では上位 0.1% が 1.0 に張り付き、
 * コピーそのものが「とても近い」から漏れてしまうため。
 */
const CEILINGS: Record<SimilarityMeasure, Thresholds> = {
  lexical: { veryClose: 0.8, close: 0.6 },
  semantic: { veryClose: 0.95, close: 0.88 },
}
const NEIGHBORS_K = 10
const MUTUAL_RANK = 3
const BODY_CHARS = 6000
const IGNORED_TAG_PREFIXES = ['state:', 'agent:', 'prio:', 'assignee:', 'source:', 'decided-by:', 'project:']

class MeasureIndex {
  readonly pos = new Map<string, number>()
  private pairsCache: AllPairs | null = null
  private mapCache = new Map<2 | 3, Float64Array[]>()
  private pcaCache: Float64Array[] | null = null
  private clusterCache: { assign: Int32Array; clusters: SimilarCluster[] } | null = null
  thresholds: Thresholds

  constructor(
    readonly measure: SimilarityMeasure,
    readonly model: string,
    readonly ids: string[],
    readonly set: VectorSet,
    previous: Thresholds | null,
  ) {
    ids.forEach((id, i) => this.pos.set(id, i))
    this.thresholds = previous ?? FLOORS[measure]
  }

  pairs(): AllPairs {
    if (!this.pairsCache) {
      this.pairsCache = allPairs(this.set, NEIGHBORS_K)
      const floor = FLOORS[this.measure]
      const ceiling = CEILINGS[this.measure]
      const clamp = (value: number | null, key: keyof Thresholds) => Math.min(ceiling[key], Math.max(floor[key], value ?? floor[key]))
      this.thresholds = {
        veryClose: clamp(this.pairsCache.quantile(0.999), 'veryClose'),
        close: clamp(this.pairsCache.quantile(0.99), 'close'),
      }
    }
    return this.pairsCache
  }

  layout(dims: 2 | 3): Float64Array[] {
    let cached = this.mapCache.get(dims)
    if (!cached) {
      this.pcaCache ??= pcaCoordinates(this.set, 3)
      cached = embedLayout(this.pcaCache, this.pairs().neighbors, dims)
      this.mapCache.set(dims, cached)
    }
    return cached
  }

  clusters(entries: (id: string) => Entry): { assign: Int32Array; clusters: SimilarCluster[] } {
    if (!this.clusterCache) {
      const n = this.ids.length
      const k = n < 8 ? 1 : Math.max(2, Math.min(12, Math.round(Math.sqrt(n / 2))))
      const assign = k === 1 ? new Int32Array(n).fill(-1) : sphericalKMeans(this.set, k)
      this.clusterCache = { assign, clusters: k === 1 ? [] : labelClusters(assign, k, this.ids.map(entries)) }
    }
    return this.clusterCache
  }

  level(score: number): SimilarityLevel | null {
    if (score >= this.thresholds.veryClose) return 'very_close'
    if (score >= this.thresholds.close) return 'close'
    return score > 0.15 ? 'related' : null
  }

  isMutual(i: number, j: number): boolean {
    const neighbors = this.pairs().neighbors
    return rankOf(neighbors[i]!, j) < MUTUAL_RANK && rankOf(neighbors[j]!, i) < MUTUAL_RANK
  }
}

export class SimilarityService {
  private readonly entries = new Map<string, Entry>()
  private readonly revs = new Map<string, number>()
  private edges = new Set<string>()
  private lexical: MeasureIndex | null = null
  private semantic: MeasureIndex | null = null
  private idf: Float32Array = new Float32Array(LEXICAL_DIMS)
  private lexicalThresholds: Thresholds | null = null
  private semanticThresholds: Thresholds | null = null
  private semanticHashes = new Map<string, string>()
  private semanticVectors = new Map<string, Float32Array>()
  private semanticLoaded = false
  private semanticDirty = true
  private lastError: string | null = null
  private readonly provider: EmbeddingProvider | null
  private readonly excludePaths: readonly string[]
  private readonly excludeTags: readonly string[]
  private readonly maxChars: number

  constructor(
    private readonly repos: Repositories,
    private readonly clock: Clock,
    options: SimilarityOptions = {},
  ) {
    this.provider = options.provider ?? null
    this.excludePaths = options.excludePaths ?? []
    this.excludeTags = options.excludeTags ?? ['sec:private']
    this.maxChars = options.maxChars ?? 4000
  }

  // ===========================================================================
  // 読み取り
  // ===========================================================================

  status(): SimilarityStatus {
    this.refresh()
    const lexical: MeasureStatus = { measure: 'lexical', ready: this.entries.size > 0, model: LEXICAL_MODEL, total: this.entries.size, covered: this.entries.size }
    const measures: MeasureStatus[] = [lexical]
    if (this.provider) {
      const total = [...this.entries.values()].filter((entry) => this.semanticEligible(entry)).length
      const covered = this.semanticIndex()?.ids.length ?? 0
      measures.push({
        measure: 'semantic',
        ready: covered > 0,
        model: this.provider.model,
        total,
        covered,
        host: this.provider.host,
        last_error: this.lastError,
      })
    }
    return { default_measure: this.defaultMeasure(), measures }
  }

  /** describe_schema に出す 1 行（英語）。索引は作らない（安く答えるため）。 */
  describe(): string {
    const semantic = this.provider ? `semantic=${this.provider.model} (vectors computed in the background; check coverage in the web UI)` : 'semantic=off'
    return `search_index mode=vector|hybrid with query or similar_to. lexical=${LEXICAL_MODEL} (character n-grams: catches copies and shared wording, not paraphrases) always on; ${semantic}. Scores are cosine similarity; treat them as hints.`
  }

  defaultMeasure(): SimilarityMeasure {
    return this.provider && (this.semanticIndex()?.ids.length ?? 0) > 0 ? 'semantic' : 'lexical'
  }

  similar(ref: string, options: { measure?: SimilarityMeasure; limit: number }): { node: SimilarNode; measure: SimilarityMeasure; model: string; items: SimilarItem[] } {
    this.refresh()
    const node = this.resolve(ref)
    const nodeId = node.meta.id
    const index = this.indexFor(options.measure)
    const query = this.queryVectorOf(index, nodeId)
    // 閾値（とても近い・近い）は全組の分布から決める。数千件までなら数百 ms なので、初めて開いたときに作る
    index.pairs()
    const i = index.pos.get(nodeId)
    const hits = nearestTo(index.set, query, options.limit + 1, (j) => index.ids[j] === nodeId || this.hidden(index.ids[j]!))
    return {
      node: node.meta,
      measure: index.measure,
      model: index.model,
      items: hits.slice(0, options.limit).map(({ j, score }) => {
        const level = index.level(score)
        return {
          node: this.entries.get(index.ids[j]!)!.meta,
          score: round3(score),
          level,
          linked: this.linked(nodeId, index.ids[j]!),
          duplicate: level === 'very_close' && i !== undefined && index.isMutual(i, j),
        }
      }),
    }
  }

  pairs(options: { measure?: SimilarityMeasure; includeDismissed: boolean; includeRetired?: boolean; limit: number }): {
    measure: SimilarityMeasure
    model: string
    items: SimilarPair[]
    dismissed: number
    retired: number
  } {
    this.refresh()
    const index = this.indexFor(options.measure)
    const all = index.pairs()
    const dismissed = new Set(this.repos.embeddings.listDismissals().map((row) => `${row.a_id}|${row.b_id}`))
    const items: SimilarPair[] = []
    let dismissedCount = 0
    let retiredCount = 0
    all.neighbors.forEach((list, i) => {
      for (const { j, score } of list.slice(0, MUTUAL_RANK)) {
        const [aId, bId] = ordered(index.ids[i]!, index.ids[j]!)
        // 組は 1 回だけ数える（相互に上位なので、両側から 1 回ずつ現れる）
        if (index.ids[i] !== aId) continue
        if (this.hidden(aId) || this.hidden(bId)) continue
        const level = index.level(score)
        if (level !== 'very_close' && level !== 'close') continue
        if (!index.isMutual(i, j)) continue
        // 引退したものとの組は既定で外す（decisions §28）。「まとめる」は片方を保管する操作で、終わったものと
        // 現役をまとめるのは誤り。索引には残すので、言葉の稀さ（IDF）と閾値の分位点は動かない
        if (!options.includeRetired && (this.entries.get(aId)!.meta.status === 'deprecated' || this.entries.get(bId)!.meta.status === 'deprecated')) {
          retiredCount++
          continue
        }
        const isDismissed = dismissed.has(`${aId}|${bId}`)
        if (isDismissed) dismissedCount++
        if (isDismissed && !options.includeDismissed) continue
        items.push({
          a: this.entries.get(aId)!.meta,
          b: this.entries.get(bId)!.meta,
          score: round3(score),
          level,
          linked: this.linked(aId, bId),
          dismissed: isDismissed,
        })
      }
    })
    items.sort((x, y) => y.score - x.score)
    return { measure: index.measure, model: index.model, items: items.slice(0, options.limit), dismissed: dismissedCount, retired: retiredCount }
  }

  map(options: { measure?: SimilarityMeasure; dims: 2 | 3; kind?: string; tags?: readonly string[]; pathPrefix?: string; only?: ReadonlySet<string> }): SimilarMapResponse {
    this.refresh()
    const index = this.indexFor(options.measure)
    const coords = index.layout(options.dims)
    const { assign, clusters } = index.clusters((id) => this.entries.get(id)!)
    const accepts = (id: string) => {
      if (options.only && !options.only.has(id)) return false
      const meta = this.entries.get(id)!.meta
      if (options.kind ? meta.kind !== options.kind : isQuietKind(meta.kind)) return false
      if (options.tags && !options.tags.every((tag) => meta.tags.includes(tag))) return false
      if (options.pathPrefix) {
        const prefix = trimTrailingSlashes(options.pathPrefix)
        if (meta.path !== prefix && !meta.path.startsWith(`${prefix}/`)) return false
      }
      return true
    }
    const points: SimilarMapPoint[] = []
    index.ids.forEach((id, i) => {
      if (!accepts(id)) return
      const p = coords[i]!
      points.push({
        node: this.entries.get(id)!.meta,
        x: round3(p[0]!),
        y: round3(p[1]!),
        z: round3(p[2]!),
        cluster: assign[i]! >= 0 ? assign[i]! : null,
      })
    })
    // まとまりの件数は出している点で数える（絞り込んだのに全体の件数が並ぶと、押しても出てこない点があるように見える）
    const sizes = new Map<number, number>()
    for (const { cluster } of points) if (cluster !== null) sizes.set(cluster, (sizes.get(cluster) ?? 0) + 1)
    const shownClusters = clusters.flatMap((group) => (sizes.has(group.id) ? [{ ...group, size: sizes.get(group.id)! }] : []))
    const shown = new Set(points.map((point) => point.node.id))
    const seen = new Set<string>()
    const links: SimilarMapResponse['links'] = []
    index.pairs().neighbors.forEach((list, i) => {
      for (const { j, score } of list.slice(0, 3)) {
        if (score < index.thresholds.close) continue
        const [a, b] = ordered(index.ids[i]!, index.ids[j]!)
        const key = `${a}|${b}`
        if (seen.has(key) || !shown.has(a) || !shown.has(b)) continue
        seen.add(key)
        links.push({ a, b, score: round3(score), linked: this.linked(a, b) })
      }
    })
    return { measure: index.measure, model: index.model, dims: options.dims, points, clusters: shownClusters, links }
  }

  /**
   * 書いたばかりのノードに字面で近い既存ノード（create_node の warning）。全組は回さず 1 対 N だけ。
   * 閾値は直近に全組から決めた値（無ければ下限）。自分自身・supersedes でつながったノード・メモは除く。
   */
  nearDuplicates(nodeId: string, limit: number): Array<{ node: SimilarNode; score: number }> {
    this.refresh()
    const entry = this.entries.get(nodeId)
    if (!entry || isQuietKind(entry.meta.kind)) return []
    const index = this.lexicalIndex()
    const query = this.queryVectorOf(index, nodeId)
    const threshold = index.thresholds.veryClose
    return nearestTo(index.set, query, limit + 1, (j) => {
      const other = index.ids[j]!
      return other === nodeId || this.hidden(other) || this.edges.has(`${nodeId}|${other}|supersedes`) || this.edges.has(`${other}|${nodeId}|supersedes`)
    })
      .filter((hit) => hit.score >= threshold)
      .slice(0, limit)
      .map(({ j, score }) => ({ node: this.entries.get(index.ids[j]!)!.meta, score: round3(score) }))
  }

  /**
   * ベクトルでの検索（search_index mode=vector / hybrid）。similar_to（ノード）か text（検索語）のどちらか。
   * prefilter は総当たりの最中に掛ける（kind / tags / path など）。以前は全体の上位 max(limit*4, 50) 件を取ってから
   * 絞っていたため、path_prefix などが狭いと全体の上位に入らない該当ノードが落ち、0 件になることがあった。
   * 総当たり自体は数千件で数 ms なので、走査中に飛ばしても費用は変わらない。
   * accepts は候補に後から掛ける（引退の数え上げなど、候補の範囲で数えたいもの用）。
   */
  async vectorSearch(options: {
    similarTo?: string
    text?: string
    measure?: SimilarityMeasure
    limit: number
    prefilter?: (node: SimilarNode) => boolean
    accepts: (node: SimilarNode) => boolean
  }): Promise<{ measure: SimilarityMeasure; model: string; items: Array<{ node: SimilarNode; score: number }> }> {
    this.refresh()
    const index = this.indexFor(options.measure)
    let query: Float32Array
    let self: string | null = null
    if (options.similarTo) {
      const node = this.resolve(options.similarTo)
      self = node.meta.id
      query = this.queryVectorOf(index, node.meta.id)
    } else if (options.text && options.text.trim() !== '') {
      query = await this.textVector(index, options.text)
    } else {
      throw new SynapstorError('VALIDATION_FAILED', 'query か similar_to を指定してください', 'mode=vector needs query (text) or similar_to (a node id or path).', {
        issues: [{ path: 'query', message: 'query or similar_to is required for mode=vector' }],
      })
    }
    const prefilter = options.prefilter
    const hits = nearestTo(index.set, query, Math.max(options.limit * 4, 50), (j) => {
      const id = index.ids[j]!
      if (id === self) return true
      return prefilter ? !prefilter(this.entries.get(id)!.meta) : false
    })
    const items = hits
      .map(({ j, score }) => ({ node: this.entries.get(index.ids[j]!)!.meta, score: round3(score) }))
      .filter((hit) => hit.score > 0 && options.accepts(hit.node))
      .slice(0, options.limit)
    return { measure: index.measure, model: index.model, items }
  }

  /**
   * 重い計算（全組・地図）を先に済ませておく。serve が listen の後と書き込みの後に間を置いて呼び、
   * 人が地図を開いたときに待たせないようにする。数百件で 1 秒弱、2000 件で数秒かかる（同期の計算）。
   */
  warm(): void {
    this.refresh()
    const index = this.indexFor(undefined)
    index.pairs()
    index.layout(2)
  }

  // ===========================================================================
  // 書き込み（人の判断の記録・semantic の計算）
  // ===========================================================================

  dismiss(aRef: string, bRef: string, actor: string, undo: boolean): void {
    this.refresh()
    const a = this.resolve(aRef)
    const b = this.resolve(bRef)
    if (a.meta.id === b.meta.id) throw new SynapstorError('VALIDATION_FAILED', '同じノードどうしは比べられません', 'Pass two different nodes.')
    const [aId, bId] = ordered(a.meta.id, b.meta.id)
    if (undo) this.repos.embeddings.removeDismissal(aId, bId)
    else this.repos.embeddings.addDismissal(aId, bId, actor, this.clock.now().toISOString())
  }

  /**
   * semantic のベクトルを、足りない・古い分だけ API で計算して保存する。1 回に batch 件まで。
   * 戻り値の remaining が 0 になるまで呼び手（serve のスケジューラ）が間を置いて繰り返す。
   * 失敗しても書き込みは止めない（索引が古いままになり、画面に件数が出るだけ）。
   */
  async syncSemantic(batch = 16): Promise<{ embedded: number; remaining: number; error: string | null }> {
    const provider = this.provider
    if (!provider) return { embedded: 0, remaining: 0, error: null }
    this.refresh()
    this.loadSemantic()
    const pending: Array<{ id: string; text: string; hash: string }> = []
    for (const entry of this.entries.values()) {
      const id = entry.meta.id
      if (!this.semanticEligible(entry)) {
        if (this.semanticHashes.has(id)) {
          this.repos.embeddings.deleteVector(id)
          this.semanticHashes.delete(id)
          this.semanticVectors.delete(id)
          this.semanticDirty = true
        }
        continue
      }
      const text = joinedText(entry.text, this.maxChars)
      const hash = createHash('sha256').update(`${provider.model}\n${text}`).digest('hex')
      if (this.semanticHashes.get(id) !== hash) pending.push({ id, text, hash })
    }
    const work = pending.slice(0, batch)
    if (work.length === 0) return { embedded: 0, remaining: 0, error: null }
    let vectors: Float32Array[]
    try {
      vectors = await provider.embed(
        work.map((item) => item.text),
        'document',
      )
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      return { embedded: 0, remaining: pending.length, error: this.lastError }
    }
    this.lastError = null
    const now = this.clock.now().toISOString()
    this.repos.transaction((repos) => {
      work.forEach((item, i) => {
        const vector = vectors[i]!
        // 待っている間に保管されたノードには書かない（外部キーは通るが、残すと保管済みのベクトルが残る）
        if (!this.entries.has(item.id)) return
        repos.embeddings.upsertVector({ node_id: item.id, model: provider.model, dims: vector.length, content_hash: item.hash, vector, updated_at: now })
        this.semanticHashes.set(item.id, item.hash)
        this.semanticVectors.set(item.id, vector)
      })
    })
    this.semanticDirty = true
    return { embedded: work.length, remaining: pending.length - work.length, error: null }
  }

  // ===========================================================================
  // 内部
  // ===========================================================================

  /** DB の id・rev と見比べて、変わったノードだけ読み直す。変わったら各測り方の索引を捨てる。 */
  private refresh(): void {
    const graph = this.repos.nodes.loadLiveGraph()
    let changed = false
    const live = new Set<string>()
    for (const node of graph.nodes) {
      live.add(node.id)
      if (this.revs.get(node.id) === node.rev) continue
      const full = this.repos.nodes.findById(node.id)
      if (!full) continue
      const text = extractText(full, BODY_CHARS)
      this.entries.set(node.id, {
        meta: pickMeta(full),
        protected: full.protected === true,
        text,
        features: lexicalFeatures(text),
      })
      this.revs.set(node.id, node.rev)
      changed = true
    }
    for (const id of [...this.entries.keys()]) {
      if (live.has(id)) continue
      this.entries.delete(id)
      this.revs.delete(id)
      if (this.semanticVectors.delete(id)) this.semanticDirty = true
      this.semanticHashes.delete(id)
      changed = true
    }
    // 辺は rev が進まなくても増える（後から作られたノードへのリンクの解決）ので、毎回読み直す
    this.edges = new Set(graph.edges.map((edge) => `${edge.src}|${edge.dst}|${edge.type}`))
    if (changed) {
      if (this.lexical) this.lexicalThresholds = this.lexical.thresholds
      this.lexical = null
      this.semanticDirty = true
    }
  }

  private lexicalIndex(): MeasureIndex {
    if (!this.lexical) {
      const ids = [...this.entries.keys()].sort()
      const raw = ids.map((id) => this.entries.get(id)!.features)
      const weighted = applyIdf(raw, LEXICAL_DIMS)
      this.idf = idfOf(raw, LEXICAL_DIMS)
      this.lexical = new MeasureIndex('lexical', LEXICAL_MODEL, ids, new SparseVectorSet(weighted, LEXICAL_DIMS), this.lexicalThresholds)
    }
    return this.lexical
  }

  private loadSemantic(): void {
    if (this.semanticLoaded || !this.provider) return
    this.repos.embeddings.purgeStale(this.provider.model)
    for (const row of this.repos.embeddings.loadVectors(this.provider.model)) {
      this.semanticHashes.set(row.node_id, row.content_hash)
      this.semanticVectors.set(row.node_id, row.vector)
    }
    this.semanticLoaded = true
    this.semanticDirty = true
  }

  private semanticIndex(): MeasureIndex | null {
    if (!this.provider) return null
    this.loadSemantic()
    if (this.semanticDirty || !this.semantic) {
      if (this.semantic) this.semanticThresholds = this.semantic.thresholds
      const ids = [...this.semanticVectors.keys()].filter((id) => this.entries.has(id)).sort()
      const vectors = ids.map((id) => this.semanticVectors.get(id)!)
      const dims = vectors[0]?.length ?? 1
      // 次元の違う行（モデルの差し替え途中）は混ぜない
      const keep = ids.filter((_, i) => vectors[i]!.length === dims)
      this.semantic = new MeasureIndex('semantic', this.provider.model, keep, new DenseVectorSet(keep.map((id) => this.semanticVectors.get(id)!), dims), this.semanticThresholds)
      this.semanticDirty = false
    }
    return this.semantic
  }

  private indexFor(measure: SimilarityMeasure | undefined): MeasureIndex {
    const wanted = measure ?? this.defaultMeasure()
    if (wanted === 'semantic') {
      const index = this.semanticIndex()
      if (!index || index.ids.length === 0) {
        throw new SynapstorError(
          'VALIDATION_FAILED',
          this.provider ? '意味の近さの索引はまだ作られていません' : '意味の近さ（埋め込み API）は設定されていません',
          this.provider
            ? 'Semantic vectors are still being computed on this server. Omit measure to use lexical similarity.'
            : 'Semantic similarity is off on this server (a human sets SYNAPSTOR_EMBED_URL). Omit measure to use lexical similarity.',
          { issues: [{ path: 'measure', message: 'semantic is not ready' }] },
        )
      }
      return index
    }
    return this.lexicalIndex()
  }

  private resolve(ref: string): Entry {
    const node = this.repos.nodes.findByRef(ref)
    const entry = node ? this.entries.get(node.id) : undefined
    if (!node || !entry) {
      throw new SynapstorError('NOT_FOUND', `ノードが見つかりません: ${ref}`, 'Check the id or path with search_index (archived nodes have no similarity).', {
        did_you_mean: this.repos.nodes.suggestPaths(ref, 3),
      })
    }
    return entry
  }

  /** そのノードのベクトル（密）。semantic でまだ計算していないノードは問い合わせられない。 */
  private queryVectorOf(index: MeasureIndex, nodeId: string): Float32Array {
    const out = new Float32Array(index.set.dims)
    const i = index.pos.get(nodeId)
    if (i !== undefined) {
      index.set.denseOf(i, out)
      return out
    }
    if (index.measure === 'lexical') return this.weightLexical(this.entries.get(nodeId)!.features)
    throw new SynapstorError('VALIDATION_FAILED', 'このノードの意味のベクトルはまだありません', 'This node has no semantic vector yet (excluded or still computing). Retry with measure=lexical.', {
      issues: [{ path: 'measure', message: 'node not embedded' }],
    })
  }

  private async textVector(index: MeasureIndex, text: string): Promise<Float32Array> {
    if (index.measure === 'lexical') return this.weightLexical(lexicalFeatures({ title: '', tldr: text.normalize('NFKC'), tags: [], body: '' }))
    const [vector] = await this.provider!.embed([text], 'query')
    if (!vector || vector.length !== index.set.dims) throw new SynapstorError('INTERNAL', '埋め込み API の次元が索引と合いません', 'Retry with mode=keyword.')
    return vector
  }

  private weightLexical(features: SparseVector): Float32Array {
    this.lexicalIndex()
    const out = new Float32Array(LEXICAL_DIMS)
    let sum = 0
    for (let k = 0; k < features.index.length; k++) {
      const value = features.value[k]! * this.idf[features.index[k]!]!
      out[features.index[k]!] = value
      sum += value * value
    }
    const norm = Math.sqrt(sum) || 1
    for (let k = 0; k < out.length; k++) out[k]! /= norm
    return out
  }

  private semanticEligible(entry: Entry): boolean {
    const meta = entry.meta
    if (isQuietKind(meta.kind)) return false
    if (this.excludeTags.some((tag) => meta.tags.includes(tag))) return false
    if (
      this.excludePaths.some((prefix) => {
        const normalized = trimTrailingSlashes(prefix)
        return meta.path === normalized || meta.path.startsWith(`${normalized}/`)
      })
    )
      return false
    // 公開のホストへ送るときは、公開済み（active）で protected でないものだけ（送る範囲は許可の側で決める）
    if (this.provider && !this.provider.local) return meta.status === 'active' && !entry.protected
    return true
  }

  /** 結果に出さないノード（メモは使い捨て、構成図は部品の行の並びなので、近いもの・重複の候補・地図に混ぜない）。 */
  private hidden(id: string): boolean {
    const kind = this.entries.get(id)?.meta.kind
    return kind !== undefined && isQuietKind(kind)
  }

  private linked(a: string, b: string): boolean {
    for (const type of ['depends_on', 'supersedes', 'refs', 'link']) {
      if (this.edges.has(`${a}|${b}|${type}`) || this.edges.has(`${b}|${a}|${type}`)) return true
    }
    return false
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return end === value.length ? value : value.slice(0, end)
}

function pickMeta(node: SimilarNode): SimilarNode {
  return {
    id: node.id,
    kind: node.kind,
    path: node.path,
    status: node.status,
    rev: node.rev,
    tags: node.tags,
    tldr: node.tldr,
    ...(node.title ? { title: node.title } : {}),
    author: node.author,
    updated_at: node.updated_at,
  }
}

function idfOf(vectors: readonly SparseVector[], dims: number): Float32Array {
  const df = new Uint32Array(dims)
  for (const v of vectors) for (const index of v.index) df[index]!++
  const idf = new Float32Array(dims)
  for (let k = 0; k < dims; k++) idf[k] = Math.log((vectors.length + 1) / (df[k]! + 1)) + 1
  return idf
}

/**
 * まとまりの名前: タグの c-TF-IDF（そのまとまりでの割合 × 全体での珍しさ）の上位 2 つ。
 * 状態・担当のような運用のタグは話題を表さないので外す。タグで決まらなければ、いちばん多い親のパス。
 */
function labelClusters(assign: Int32Array, k: number, entries: readonly Entry[]): SimilarCluster[] {
  const total = new Map<string, number>()
  const perCluster = Array.from({ length: k }, () => new Map<string, number>())
  const sizes = new Array<number>(k).fill(0)
  const paths = Array.from({ length: k }, () => new Map<string, number>())
  entries.forEach((entry, i) => {
    const c = assign[i]!
    if (c < 0) return
    sizes[c]!++
    for (const tag of entry.meta.tags) {
      if (IGNORED_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix))) continue
      total.set(tag, (total.get(tag) ?? 0) + 1)
      perCluster[c]!.set(tag, (perCluster[c]!.get(tag) ?? 0) + 1)
    }
    const parent = entry.meta.path.split('/').slice(0, -1).join('/') || '/'
    paths[c]!.set(parent, (paths[c]!.get(parent) ?? 0) + 1)
  })
  const n = entries.length
  return perCluster.map((counts, c) => {
    const size = sizes[c]!
    const scored = [...counts]
      .filter(([, count]) => count >= Math.max(2, Math.ceil(size * 0.25)))
      .map(([tag, count]) => ({ tag, score: (count / size) * Math.log(1 + n / total.get(tag)!) }))
      .sort((a, b) => b.score - a.score || a.tag.localeCompare(b.tag))
    const label =
      scored.length > 0
        ? scored
            .slice(0, 2)
            .map((item) => item.tag)
            .join('・')
        : ([...paths[c]!].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? '—')
    return { id: c, label, size }
  }).map((cluster, _, all) => {
    // 同じ名前のまとまりが並ぶと見分けられないので、2 つ目からは件数を添える
    const same = all.filter((other) => other.label === cluster.label)
    return same.length > 1 && same[0] !== cluster ? { ...cluster, label: `${cluster.label}（${cluster.size}）` } : cluster
  })
}

function rankOf(list: readonly { j: number }[], j: number): number {
  const index = list.findIndex((item) => item.j === j)
  return index < 0 ? Number.POSITIVE_INFINITY : index
}

function ordered(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a]
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** 意味の近さ・類似度の地図・重複の候補から外す kind。scratchpad は使い捨てのため。 */
function isQuietKind(kind: string): boolean {
  return kind === 'scratchpad'
}
