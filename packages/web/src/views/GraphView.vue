<script setup lang="ts">
import { EDGE_TYPES, LIMITS, type EdgeType, type GraphNode, type GraphResponse, type SimilarityMeasure } from '@synapstor/shared'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api } from '@/api'
import MemberFilter from '@/components/common/MemberFilter.vue'
import GraphCanvas from '@/components/graph/GraphCanvas.vue'
import PaneResizer from '@/components/layout/PaneResizer.vue'
import { EDGE_DIRECTION_LABELS, EDGE_LABELS, kindLabel, KIND_LABELS, STATUS_LABELS } from '@/composables/useFormat'
import { memberFromQuery } from '@/composables/useMemberQuery'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { usePaneWidth, widthVar } from '@/composables/usePaneWidth'
import { LEVEL_LABELS, measureNote, nameOfSimilar, useNearMap } from '@/composables/useSimilarity'

/**
 * つながり（/graph）。ノードどうしの依存・置き換え・関連・本文のリンクを図で見る。
 *
 * ?node= があればそのノードを中心に 1〜3 段の周辺、無ければ全体の概観（つながりの多い順）。
 * 条件はすべて URL に載せる。ナレッジのメタデータ欄から「図で見る」で飛んでくるのと、
 * 見ている図をそのまま人に渡せるようにするため。
 *
 * 2D / 3D は ?view=3d で切り替える。3D はドラッグで回し、触るまではゆっくり自転する。
 *
 * スマホでは図を上、選んだノードの詳しい情報を下に積む。概観で数百個を描いても指では選べないので、
 * 狭い画面では件数の既定を絞る。
 *
 * ?layout=near で「内容の近さ」の地図に切り替える（decisions §27）。リンクではなく本文の近さで点を置き、
 * 近いのにリンクの無い組を短い破線（つながりの候補）で出す。位置は目安で、判断は「比べる」画面で本文を見て行う。
 */

const route = useRoute()
const router = useRouter()
const narrow = useMediaQuery('(max-width: 720px)')

// 右の情報欄の幅（端末ごとに保存）。図を広く見たいときと、長い tldr を読みたいときで欲しい幅が違うため
const panelEl = ref<HTMLElement | null>(null)
const panelWidth = usePaneWidth('graph-panel', null, { min: 200, max: 560 })

const rootId = computed(() => (typeof route.query.node === 'string' && route.query.node !== '' ? route.query.node : null))
const depth = computed(() => {
  const value = Number(route.query.depth)
  return Number.isInteger(value) && value >= 1 && value <= LIMITS.graphDepthMax ? value : 1
})
const types = computed<EdgeType[]>(() => {
  const raw = typeof route.query.types === 'string' ? route.query.types.split(',') : []
  const picked = EDGE_TYPES.filter((type) => raw.includes(type))
  return picked.length > 0 ? picked : [...EDGE_TYPES]
})
const kind = computed(() => (typeof route.query.kind === 'string' && route.query.kind !== '' ? route.query.kind : null))
/** その人か、その人のエージェントが作ったものだけ（decisions §61）。 */
const member = computed(() => memberFromQuery(route.query.member))
const view = computed<'2d' | '3d'>(() => (route.query.view === '3d' ? '3d' : '2d'))
const layout = computed<'links' | 'near'>(() => (route.query.layout === 'near' ? 'near' : 'links'))
const measure = computed<SimilarityMeasure | null>(() => (route.query.measure === 'semantic' || route.query.measure === 'lexical' ? route.query.measure : null))

const near = useNearMap({
  dims: computed(() => (view.value === '3d' ? 3 : 2)),
  kind,
  member,
  measure,
  active: computed(() => layout.value === 'near'),
})
const nearSelectedId = near.selectedId

function setQuery(patch: Record<string, string | undefined>): void {
  void router.replace({ query: { ...route.query, ...patch } })
}

function toggleType(type: EdgeType): void {
  const current = new Set(types.value)
  if (current.has(type)) current.delete(type)
  else current.add(type)
  // 全部外したら何も描けないので、全部に戻す（URL からも消す）
  const next = EDGE_TYPES.filter((candidate) => current.has(candidate))
  setQuery({ types: next.length === 0 || next.length === EDGE_TYPES.length ? undefined : next.join(',') })
}

const graph = ref<GraphResponse | null>(null)
const error = ref<string | null>(null)
const loading = ref(false)
const selectedId = ref<string | null>(null)
const canvas = ref<InstanceType<typeof GraphCanvas> | null>(null)

let loadSeq = 0
async function load(): Promise<void> {
  if (layout.value === 'near') return void near.load()
  const seq = ++loadSeq
  loading.value = true
  try {
    const next = await api().graph({
      ref: rootId.value ?? undefined,
      depth: rootId.value ? depth.value : undefined,
      types: types.value.length === EDGE_TYPES.length ? undefined : types.value,
      kind: kind.value ?? undefined,
      member: member.value ?? undefined,
      limit: narrow.value && !rootId.value ? 80 : LIMITS.graphNodesWebDefault,
    })
    // 絞り込みを続けて変えたとき、遅れて届いた前の条件の返事で上書きしない
    if (seq !== loadSeq) return
    graph.value = next
    error.value = null
    if (selectedId.value && !graph.value.nodes.some((node) => node.id === selectedId.value)) selectedId.value = null
  } catch (e) {
    if (seq === loadSeq) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch([rootId, depth, types, kind, member], () => {
  selectedId.value = rootId.value
  if (layout.value === 'links') void load()
})
// 地図へ切り替えたら、リンクの図で選んでいたノードをそのまま選んでおく（同じものの近さを見たいことが多いため）
watch(layout, (next) => {
  if (next === 'near') nearSelectedId.value = selectedId.value
  else void load()
})

let unsubscribe: (() => void) | null = null
onMounted(() => {
  selectedId.value = rootId.value
  if (layout.value === 'near') nearSelectedId.value = rootId.value
  void load()
  // ノードやつながりが書き換わったら読み直す（配置は入力が同じなら同じになるので、図は飛ばない）
  unsubscribe = api().subscribe(
    (signal) => {
      if (signal.kind !== 'session' && document.visibilityState === 'visible') void load()
    },
    { pollMs: 60_000 },
  )
})
onBeforeUnmount(() => unsubscribe?.())

const root = computed(() => graph.value?.nodes.find((node) => node.id === graph.value?.root) ?? null)
const selected = computed(() => graph.value?.nodes.find((node) => node.id === selectedId.value) ?? null)

/** 選んだノードのつながりを、そのノードから見た呼びかたで並べる。 */
const connections = computed(() => {
  const current = selected.value
  if (!current || !graph.value) return []
  const byId = new Map(graph.value.nodes.map((node) => [node.id, node]))
  return graph.value.edges.flatMap((edge) => {
    const out = edge.src === current.id
    if (!out && edge.dst !== current.id) return []
    const other = byId.get(out ? edge.dst : edge.src)
    if (!other) return []
    return [{ key: `${edge.src}-${edge.dst}-${edge.type}`, label: EDGE_DIRECTION_LABELS[edge.type][out ? 'out' : 'in'], node: other }]
  })
})

/** 何も選んでいないときに出す、つながりの多いノード。図で見つけにくいときの入口。 */
const hubs = computed(() => {
  if (!graph.value) return []
  const degree = new Map<string, number>()
  for (const edge of graph.value.edges) {
    degree.set(edge.src, (degree.get(edge.src) ?? 0) + 1)
    degree.set(edge.dst, (degree.get(edge.dst) ?? 0) + 1)
  }
  return graph.value.nodes
    .filter((node) => (degree.get(node.id) ?? 0) > 0)
    .map((node) => ({ node, degree: degree.get(node.id) ?? 0 }))
    .sort((a, b) => b.degree - a.degree)
    .slice(0, 8)
})

const kinds = computed(() => {
  // 図に出ているノードと、いま絞り込んでいる種類から足す（全ノードの一覧は持たないので、プラグインの kind はここで拾う）
  const present = new Set([...Object.keys(KIND_LABELS), ...(graph.value?.nodes ?? []).map((node) => node.kind), ...(kind.value ? [kind.value] : [])])
  return [...present]
})

const nameOf = (node: GraphNode) => node.title ?? node.path

function center(id: string): void {
  setQuery({ node: id })
}

/** 地図で点を 2 回押したら、そのノードのリンクの図へ移る（地図には「中心」が無いため）。 */
function centerFromNear(id: string): void {
  setQuery({ layout: undefined, node: id })
}

const nearMeasureNote = computed(() => (near.map.value ? measureNote(near.map.value.measure, near.map.value.model) : ''))
const nearClusters = computed(() => (near.map.value?.clusters ?? []).filter((group) => group.size >= 2))
const nearDuplicates = computed(() => (near.similar.value?.items ?? []).filter((item) => item.duplicate).length)
</script>

<template>
  <div class="graph-view">
    <header class="toolbar">
      <div class="heading">
        <h1 class="title">つながり</h1>
        <div class="seg" role="group" aria-label="並べかた">
          <button type="button" class="seg-opt" :class="{ on: layout === 'links' }" :aria-pressed="layout === 'links'" @click="setQuery({ layout: undefined })">リンク</button>
          <button type="button" class="seg-opt" :class="{ on: layout === 'near' }" :aria-pressed="layout === 'near'" @click="setQuery({ layout: 'near' })">内容の近さ</button>
        </div>
        <p v-if="layout === 'near'" class="scope muted">{{ nearMeasureNote }}</p>
        <p v-else-if="root" class="scope">
          <span class="muted">中心</span>
          <RouterLink :to="`/n/${root.id}`" class="link">{{ nameOf(root) }}</RouterLink>
          <button type="button" class="btn btn-ghost" @click="setQuery({ node: undefined, depth: undefined })">全体を見る</button>
        </p>
        <p v-else class="scope muted">全体（つながりの多い順）</p>
      </div>

      <div class="controls">
        <div class="seg" role="group" aria-label="図の見せかた">
          <button type="button" class="seg-opt" :class="{ on: view === '2d' }" :aria-pressed="view === '2d'" @click="setQuery({ view: undefined })">2D</button>
          <button type="button" class="seg-opt" :class="{ on: view === '3d' }" :aria-pressed="view === '3d'" @click="setQuery({ view: '3d' })">3D</button>
        </div>
        <div v-if="layout === 'near' && near.semanticReady.value" class="seg" role="group" aria-label="近さの測りかた">
          <button type="button" class="seg-opt" :class="{ on: near.map.value?.measure === 'lexical' }" @click="setQuery({ measure: 'lexical' })">文字</button>
          <button type="button" class="seg-opt" :class="{ on: near.map.value?.measure === 'semantic' }" @click="setQuery({ measure: 'semantic' })">意味</button>
        </div>
        <div v-if="rootId && layout === 'links'" class="seg" role="group" aria-label="たどる段数">
          <button
            v-for="n in LIMITS.graphDepthMax"
            :key="n"
            type="button"
            class="seg-opt tnum"
            :class="{ on: depth === n }"
            :aria-pressed="depth === n"
            @click="setQuery({ depth: n === 1 ? undefined : String(n) })"
          >
            {{ n }} 段
          </button>
        </div>
        <MemberFilter :model-value="member" label="作った人で絞る" @update:model-value="setQuery({ member: $event ?? undefined })" />
        <label class="kind">
          <span class="sr-only">種類で絞る</span>
          <select class="input" :value="kind ?? ''" @change="setQuery({ kind: ($event.target as HTMLSelectElement).value || undefined })">
            <option value="">すべての種類</option>
            <option v-for="k in kinds" :key="k" :value="k">{{ kindLabel(k) }}</option>
          </select>
        </label>
      </div>

      <!-- 凡例を兼ねた絞り込み。線の形で種類を見分ける -->
      <div v-if="layout === 'links'" class="legend" role="group" aria-label="つながりの種類">
        <button
          v-for="type in EDGE_TYPES"
          :key="type"
          type="button"
          class="legend-item"
          :class="{ off: !types.includes(type) }"
          :aria-pressed="types.includes(type)"
          @click="toggleType(type)"
        >
          <svg viewBox="0 0 28 8" aria-hidden="true" class="sample" :class="`sample-${type}`"><line x1="1" y1="4" x2="27" y2="4" /></svg>
          {{ EDGE_LABELS[type] }}
        </button>
      </div>
      <!-- 地図の凡例。形で種類、線で「リンク済み」と「つながりの候補」を見分ける -->
      <div v-else class="legend legend-static" aria-label="地図の見かた">
        <span class="legend-item"><span class="shape" aria-hidden="true">■</span>仕様・決定</span>
        <span class="legend-item"><span class="shape" aria-hidden="true">◆</span>作業・プロジェクト</span>
        <span class="legend-item"><span class="shape" aria-hidden="true">●</span>そのほか</span>
        <span class="legend-item"><svg viewBox="0 0 28 8" aria-hidden="true" class="sample sample-link"><line x1="1" y1="4" x2="27" y2="4" /></svg>リンク済み</span>
        <span class="legend-item"><svg viewBox="0 0 28 8" aria-hidden="true" class="sample sample-hint"><line x1="1" y1="4" x2="27" y2="4" /></svg>つながりの候補</span>
      </div>
    </header>

    <p v-if="layout === 'links' && error" class="error" role="alert">{{ error }}</p>
    <p v-if="layout === 'near' && near.error.value" class="error" role="alert">{{ near.error.value }}</p>

    <div class="body" :style="widthVar('--panel-w', panelWidth)">
      <div class="canvas-wrap" :aria-busy="layout === 'near' ? near.loading.value : loading">
        <template v-if="layout === 'near'">
          <GraphCanvas
            v-if="near.nodes.value.length > 0"
            ref="canvas"
            :nodes="near.nodes.value"
            :edges="near.edges.value"
            :root-id="null"
            :selected-id="nearSelectedId"
            :mode="view"
            :positions="near.positions.value"
            :hints="near.hints.value"
            :groups="near.groups.value"
            kind-shapes
            @select="nearSelectedId = $event"
            @center="centerFromNear"
          />
          <p v-else-if="near.map.value" class="empty">地図に置けるナレッジがありません。人や種類の絞り込みを外してみてください。</p>
        </template>
        <GraphCanvas
          v-else-if="graph && graph.nodes.length > 0"
          ref="canvas"
          :nodes="graph.nodes"
          :edges="graph.edges"
          :root-id="graph.root"
          :selected-id="selectedId"
          :mode="view"
          @select="selectedId = $event"
          @center="center"
        />
        <p v-else-if="graph" class="empty">条件に合うノードがありません。人や種類の絞り込みを外してみてください。</p>
        <div v-if="layout === 'near' ? near.nodes.value.length > 0 : graph && graph.nodes.length > 0" class="zoom">
          <button
            v-if="view === '3d'"
            type="button"
            class="btn btn-secondary"
            @click="canvas?.spinning ? canvas?.stopSpin() : canvas?.startSpin()"
          >
            {{ canvas?.spinning ? '回転を止める' : '回す' }}
          </button>
          <button type="button" class="btn btn-secondary btn-icon" aria-label="拡大" @click="canvas?.zoomIn()">＋</button>
          <button type="button" class="btn btn-secondary btn-icon" aria-label="縮小" @click="canvas?.zoomOut()">−</button>
          <button type="button" class="btn btn-secondary" @click="canvas?.resetView()">全体</button>
        </div>
      </div>

      <PaneResizer
        v-if="!narrow"
        v-model="panelWidth"
        class="resize-panel"
        :min="200"
        :max="560"
        :direction="-1"
        :measure="() => panelEl?.offsetWidth ?? 0"
        label="情報欄の幅"
      />
      <aside ref="panelEl" class="panel" aria-label="選んだノード">
        <template v-if="layout === 'near'">
          <template v-if="near.selected.value">
            <p class="kicker">{{ kindLabel(near.selected.value.kind) }} · {{ STATUS_LABELS[near.selected.value.status] }} · <span class="tnum no-caps">r{{ near.selected.value.rev }}</span></p>
            <h2 class="node-title">{{ nameOfSimilar(near.selected.value) }}</h2>
            <p v-if="near.selected.value.title" class="path mono">{{ near.selected.value.path }}</p>
            <p class="tldr">{{ near.selected.value.tldr }}</p>
            <div class="actions">
              <RouterLink :to="`/n/${near.selected.value.id}`" class="btn btn-primary">開く</RouterLink>
              <button type="button" class="btn btn-secondary" @click="centerFromNear(near.selected.value.id)">リンクの図で見る</button>
            </div>
            <section class="block">
              <h3 class="kicker">近いナレッジ</h3>
              <ul v-if="near.similar.value && near.similar.value.items.length" class="near-list">
                <li v-for="item in near.similar.value.items" :key="item.node.id">
                  <button type="button" class="link-button" @click="nearSelectedId = item.node.id">{{ nameOfSimilar(item.node) }}</button>
                  <span class="badges">
                    <span v-if="item.level" class="level" :class="`level-${item.level}`">{{ LEVEL_LABELS[item.level] }}</span>
                    <span v-if="item.duplicate" class="badge badge-dup">重複の候補</span>
                    <span v-else-if="!item.linked && item.level && item.level !== 'related'" class="badge">リンクなし</span>
                    <RouterLink :to="{ path: '/similar', query: { a: near.selected.value.id, b: item.node.id } }" class="compare">比べる</RouterLink>
                  </span>
                </li>
              </ul>
              <p v-else-if="near.similar.value" class="hint">近いナレッジは見つかりませんでした。</p>
            </section>
            <p v-if="nearDuplicates" class="note">重複の候補は、本文を並べて「まとめる」か「別物として扱う」かを決められます。</p>
          </template>
          <template v-else-if="near.map.value">
            <p class="summary tnum">ナレッジ {{ near.map.value.points.length }} 件</p>
            <p class="hint">近い内容のナレッジほど近くに置いています。<strong>位置は目安です</strong>（多次元を平面に写すので、離れて見えても近いことがあります）。点を押すと近いものが並びます。</p>
            <p class="hint">{{ nearMeasureNote }}</p>
            <p v-if="near.semanticStatus.value && !near.semanticStatus.value.ready" class="note tnum">
              意味での近さを準備しています（{{ near.semanticStatus.value.covered }} / {{ near.semanticStatus.value.total }} 件）。
            </p>
            <RouterLink to="/similar" class="btn btn-secondary">重複の候補を見る</RouterLink>
            <section v-if="nearClusters.length" class="block">
              <h3 class="kicker">まとまり</h3>
              <ul class="links">
                <li>
                  <button type="button" class="link-button" :class="{ on: near.cluster.value === null }" @click="near.cluster.value = null">すべて</button>
                </li>
                <li v-for="group in nearClusters" :key="group.id">
                  <button type="button" class="link-button" :class="{ on: near.cluster.value === group.id }" @click="near.cluster.value = near.cluster.value === group.id ? null : group.id">{{ group.label }}</button>
                  <span class="degree tnum">{{ group.size }}</span>
                </li>
              </ul>
            </section>
          </template>
        </template>
        <template v-else-if="selected">
          <p class="kicker">{{ kindLabel(selected.kind) }} · {{ STATUS_LABELS[selected.status] }} · <span class="tnum no-caps">r{{ selected.rev }}</span></p>
          <h2 class="node-title">{{ nameOf(selected) }}</h2>
          <p v-if="selected.title" class="path mono">{{ selected.path }}</p>
          <p class="tldr">{{ selected.tldr }}</p>
          <div class="actions">
            <RouterLink :to="`/n/${selected.id}`" class="btn btn-primary">開く</RouterLink>
            <button v-if="selected.id !== graph?.root" type="button" class="btn btn-secondary" @click="center(selected.id)">ここを中心にする</button>
          </div>
          <section v-if="connections.length" class="block">
            <h3 class="kicker">この図でのつながり</h3>
            <ul class="links">
              <li v-for="item in connections" :key="item.key">
                <span class="rel">{{ item.label }}</span>
                <button type="button" class="link-button" @click="selectedId = item.node.id">{{ nameOf(item.node) }}</button>
              </li>
            </ul>
          </section>
        </template>
        <template v-else-if="graph">
          <p class="summary tnum">
            ノード {{ graph.nodes.length }} 個 · つながり {{ graph.edges.length }} 本
          </p>
          <p v-if="graph.truncated" class="note tnum">
            条件に合う {{ graph.total_nodes }} 個のうち、{{ rootId ? '近い' : 'つながりの多い' }}ものから {{ graph.nodes.length }} 個を出しています。
          </p>
          <p class="hint">
            丸を押すと詳しく出ます。2 回押すと、そこを中心にします。<template v-if="view === '3d'">ドラッグで回し、ホイールやつまむ操作で拡大します。</template>
          </p>
          <section v-if="hubs.length" class="block">
            <h3 class="kicker">つながりの多いノード</h3>
            <ul class="links">
              <li v-for="item in hubs" :key="item.node.id">
                <button type="button" class="link-button" @click="selectedId = item.node.id">{{ nameOf(item.node) }}</button>
                <span class="degree tnum">{{ item.degree }}</span>
              </li>
            </ul>
          </section>
        </template>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.graph-view {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--color-desk);
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-4);
  padding: var(--space-3) var(--space-6);
  border-bottom: var(--border-hairline) solid var(--color-rule-2);
}
.heading {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  flex-wrap: wrap;
  min-width: 0;
}
.title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
}
.scope {
  margin: 0;
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  font-size: var(--text-sm);
  min-width: 0;
}
.muted {
  color: var(--color-muted);
}
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin-left: auto;
}
.kind .input {
  width: auto;
  min-width: var(--size-menu);
}

.legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  width: 100%;
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-height: var(--size-control-sm);
  padding: 0 var(--space-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-desk-2);
  color: var(--color-ink);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  cursor: pointer;
}
.legend-item.off {
  color: var(--color-muted);
  background: transparent;
  border-style: dashed;
}
.legend-item.off .sample {
  opacity: 0.35;
}
.sample {
  width: var(--size-icon-lg);
  height: var(--size-icon-sm);
}
/* GraphCanvas の線と同じ形 */
.sample line {
  stroke: var(--color-ink-2);
  stroke-width: 1.5px;
}
.sample-supersedes line {
  stroke-dasharray: 8 4;
}
.sample-refs line {
  stroke-dasharray: 2 4;
  stroke-linecap: round;
}
.sample-link line {
  stroke: var(--color-muted);
  stroke-width: 1px;
}
/* GraphCanvas の .hint と同じ形（矢印なしの短い破線） */
.sample-hint line {
  stroke: var(--color-muted);
  stroke-width: 1px;
  stroke-dasharray: 4 3;
}
.legend-static .legend-item {
  cursor: default;
}
.shape {
  color: var(--color-ink-2);
  font-size: var(--text-xs);
}

.near-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.near-list li {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}
.badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
}
.level {
  color: var(--color-ink-2);
}
.level-very_close {
  color: var(--color-accent);
  font-weight: var(--weight-ui-strong);
}
.badge {
  padding: 0 var(--space-1);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  color: var(--color-ink-2);
}
.badge-dup {
  border-color: var(--color-rubric);
  color: var(--color-rubric);
}
.compare {
  margin-left: auto;
  color: var(--color-ink-2);
}
.link-button.on {
  text-decoration-color: var(--color-accent);
  font-weight: var(--weight-ui-strong);
}

.error {
  margin: var(--space-2) var(--space-6) 0;
  color: var(--color-rubric);
  font-size: var(--text-sm);
}

.body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--panel-w, var(--size-pane-info));
  position: relative;
}
.resize-panel {
  left: calc(100% - var(--panel-w, var(--size-pane-info)));
}
.canvas-wrap {
  position: relative;
  min-height: 0;
  min-width: 0;
}
.empty {
  margin: var(--space-8) auto;
  max-width: var(--size-col);
  padding: 0 var(--space-4);
  color: var(--color-muted);
  font-size: var(--text-sm);
}
.zoom {
  position: absolute;
  right: var(--space-3);
  bottom: var(--space-3);
  display: flex;
  gap: var(--space-1);
}

.panel {
  overflow-y: auto;
  padding: var(--space-4);
  border-left: var(--border-hairline) solid var(--color-rule-2);
  background: var(--color-desk-2);
  font-size: var(--text-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.panel .kicker {
  margin: 0;
}
.node-title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-ui-strong);
  overflow-wrap: anywhere;
}
.path {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.tldr {
  margin: 0;
  line-height: var(--leading-ui);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.block .kicker {
  margin-bottom: var(--space-2);
}
.links {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.links li {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  min-width: 0;
}
.rel {
  flex: none;
  min-width: 5em;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.link-button {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  color: var(--color-ink);
  text-align: left;
  text-decoration: underline;
  text-decoration-color: var(--color-rule-2);
  text-underline-offset: 3px;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.link-button:hover {
  text-decoration-color: var(--color-accent);
}
.degree {
  margin-left: auto;
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.summary,
.note,
.hint {
  margin: 0;
}
.note,
.hint {
  font-size: var(--text-xs);
  color: var(--color-ink-2);
}

.link {
  color: var(--color-ink-2);
  text-decoration: none;
}
.link:hover {
  color: var(--color-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.mono {
  font-family: var(--font-mono);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

/* スマホ: 図を上、詳しい情報を下に積み、画面ごとスクロールする */
@media (max-width: 720px) {
  .graph-view {
    overflow-y: auto;
  }
  .toolbar {
    padding: var(--space-2) var(--space-4);
  }
  .controls {
    margin-left: 0;
  }
  /* 地図の凡例は狭い画面では図の場所を食うので隠す（形の意味は情報欄の説明で足りる） */
  .legend-static {
    display: none;
  }
  .body {
    flex: none;
    display: flex;
    flex-direction: column;
  }
  .canvas-wrap {
    height: 60dvh;
    border-bottom: var(--border-hairline) solid var(--color-rule-2);
  }
  .panel {
    overflow: visible;
    border-left: 0;
  }
  .zoom .btn {
    min-width: var(--size-tap);
    min-height: var(--size-tap);
  }
}
</style>
