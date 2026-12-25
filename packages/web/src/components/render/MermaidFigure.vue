<script setup lang="ts">
import { computed, ref, toRef } from 'vue'

import ZoomViewer from '@/components/common/ZoomViewer.vue'
import { useMermaid } from '@/composables/useMermaid'
import { sanitizeSvg } from '@/composables/useSanitize'
import { suffixSvgIds, svgIntrinsicSize } from '@/render/panZoom'

/**
 * mermaid の図を描く部品。
 * vellum frontend/src/components/editor/MermaidFigure.vue からコピー（VELLUM.md）。
 * SVG は useMermaid の中で securityLevel 'strict' と DOMPurify を通してから届く。
 *
 * ソース（`flowchart LR …`）を受け取り、SVG に描き直して表示します。
 * 色はデザインシステムの CSS 変数に合わせているので、
 * テーマの色を変えれば図の色も一緒に変わります。
 *
 * 本文・プレビューでは図の全体が見えるまで縮め（利用者の指定）、押すと ZoomViewer の全画面で
 * 拡大・移動して細部を読む。本文の図はホイールも指も奪わない（スマホでページのスクロールが止まらないように）。
 * ZoomViewer はこの部品の template の中に置く。スロットの中身はこの部品の scoped 属性を持つので、
 * 下の :deep() の配色が全画面の図にも効く。
 */

const props = withDefaults(
  defineProps<{
    /** mermaid のソース */
    code: string
    /** キャプションを出すか */
    withCaption?: boolean
  }>(),
  { withCaption: true },
)

const { svg, error, id } = useMermaid(toRef(props, 'code'))

/** キャプションに出す図の種類（ソースの 1 語目）。 */
const kind = computed(() => props.code.trim().split(/[\s\n]/)[0] || '図')

/** 図の本来の大きさ（viewBox）。全画面の全体表示・等倍の基準。 */
const intrinsic = computed(() => (svg.value ? svgIntrinsicSize(svg.value) : null))

// --- 全画面 ------------------------------------------------------------------------

const viewer = ref<InstanceType<typeof ZoomViewer> | null>(null)
const viewing = ref(false)

/**
 * 全画面に出す図。本文の図と同じ文書に並ぶので id を付け替える（重なると矢印や配色が本文側を指す）。
 * 付け替えは id の文字列を置き換えるだけだが、念のため sanitizeSvg にもう一度通す（v-html に渡すものは必ず通す）。
 * 開いている間だけ作る（閉じている図の分まで SVG を二重に持たない）。
 */
const viewerSvg = computed(() => (viewing.value && svg.value ? sanitizeSvg(suffixSvgIds(svg.value, id.value, '-viewer')) : ''))

function openViewer(): void {
  if (!svg.value || !intrinsic.value) return
  viewing.value = true
  void viewer.value?.open()
}

/** 本文の図を Enter・Space でも開けるように（押せる見た目のものはキーでも押せる）。 */
function onFigureKey(event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  openViewer()
}
</script>

<template>
  <figure class="figure" :class="{ bare: !withCaption }">
    <div class="canvas">
      <!-- 描画に成功したら SVG を、失敗したらその旨を出します -->
      <!-- svg は useMermaid が sanitizeSvg を通したもの -->
      <div
        v-if="svg"
        class="svg inline"
        title="押すと全画面で拡大して見られます"
        role="button"
        tabindex="0"
        :aria-label="`${kind} の図を全画面で拡大して見る`"
        @click="openViewer"
        @keydown="onFigureKey"
      >
        <div class="contained" v-html="svg" />
      </div>
      <div v-else-if="error" class="placeholder error">
        {{ error }}
        <pre class="source">{{ code }}</pre>
      </div>
      <div v-else class="placeholder">図を描いています…</div>
    </div>

    <figcaption v-if="withCaption" class="caption">
      <span>mermaid ／ {{ kind }}</span>
      <!-- 縮めて全体を見せているので、押せば細部が見られることを知らせる（図の上に重ねると図形を隠すので下に置く） -->
      <span v-if="svg" class="zoom-hint" aria-hidden="true">図を押すと拡大</span>
    </figcaption>

    <ZoomViewer ref="viewer" :label="`mermaid ／ ${kind}`" :size="intrinsic" @close="viewing = false">
      <!-- viewerSvg は useMermaid が sanitizeSvg を通したものの id を付け替え、もう一度 sanitizeSvg を通したもの -->
      <div class="svg zoomed">
        <div class="contained" v-html="viewerSvg" />
      </div>
    </ZoomViewer>
  </figure>
</template>

<style scoped>
.figure {
  margin: var(--space-4) 0;
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  padding: var(--space-4);
}
/* 埋め込みの中で使うときは、枠を二重にしないよう外枠を外します */
.figure.bare {
  margin: 0;
  border: 0;
  padding: 0;
}

.canvas {
  display: flex;
  justify-content: center;
  overflow: auto;
  min-height: var(--size-block-min);
}

.placeholder {
  font-size: var(--text-sm);
  color: var(--color-muted);
  align-self: center;
}

.placeholder.error {
  color: var(--color-rubric);
  align-self: stretch;
}
.source {
  margin: var(--space-2) 0 0;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-ink-2);
  white-space: pre-wrap;
}

.caption {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding-top: var(--space-2);
  border-top: var(--border-hairline) solid var(--color-rule);
  font-size: var(--text-2xs);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--color-muted);
}

/*
 * mermaid が吐き出す SVG の中身に色を当てます。
 * SVG は v-html で挿入するため scoped の属性が付きません。
 * そこで :deep() を使い、この部品の中の SVG だけに効かせています。
 */
/*
 * SVG を親の幅いっぱいに広げます。
 * .canvas は中央寄せの flex なので、そのままだと SVG が本来の大きさより
 * 小さく縮んでしまいます。ラッパーに flex:1 を与えて幅を確保しています。
 */
.svg {
  flex: 1;
  min-width: 0;
}

/*
 * 図が描いたものを、この箱の外へ出さない（backlog の mermaid-svg-style-scope、柵の 3 枚目）。
 * SVG の CSS は useSanitize の sanitizeSvg で図の中に閉じているが、そこが破れても:
 *   - contain: paint は中身の描画を箱で切り、position: fixed の基準もこの箱にする（画面全体を覆えない）
 *   - overflow: hidden は contain に対応しないブラウザでの同じ切り取り
 *   - isolation: isolate は z-index を箱の中だけで比べさせる（画面の部品の上に重ならない）
 * 包むのは中の div（v-html の受け口）。外の .svg.inline のフォーカスの枠は箱の外に描くので切らない。
 * 全画面では ZoomViewer が倍率に合わせて決めた箱がこの div なので、移動・拡大はそのまま効く。
 */
.svg > .contained {
  contain: paint;
  overflow: hidden;
  isolation: isolate;
}
.svg.zoomed > .contained {
  width: 100%;
  height: 100%;
}

.svg :deep(svg) {
  width: 100%;
  max-width: 100%;
  height: auto;
}

/*
 * 本文・プレビューでは全体が見えるように縮める。幅は枠に合わせ、縦に長い図は画面の高さの 7 割で止める
 * （高さで止めると SVG の箱の中で図が中央に寄る。preserveAspectRatio の既定が meet のため）。
 */
.svg.inline {
  cursor: zoom-in;
  border-radius: var(--radius-md);
}
.svg.inline :deep(svg) {
  display: block;
  max-height: 70vh;
}
.svg.inline:focus-visible {
  outline: var(--border-thick) solid var(--color-focus);
  outline-offset: var(--space-1);
}

.zoom-hint {
  letter-spacing: normal;
  text-transform: none;
}

/* 全画面では、ZoomViewer が倍率に合わせて決めた箱いっぱいに描く */
.svg.zoomed :deep(svg) {
  display: block;
  width: 100%;
  height: 100%;
  max-width: none;
}

/*
 * 図形は塗らず、線だけで描きます（Classical の方針）。
 * mermaid 13 は色を要素の属性に書くので、flowchart・状態・ER などの図形（.node）は useMermaid の themeVariables だけで
 * この見た目になる。ここで .node を塗り直すと、classDef・style の色が消え、ER の罫線（文字より後に描かれる
 * 塗り無しの path）が項目の文字を覆う。塗り直すのは、配色の変数がそのままでは届かない図だけにする。
 */
.svg :deep(svg .actor:not(text)),
.svg :deep(svg .labelBox) {
  fill: var(--color-desk) !important;
  stroke: var(--color-accent) !important;
  stroke-width: var(--border-hairline) !important;
}
/* マインドマップは枝ごとの色を使い、塗らない配色では枠も枝も透明になる */
.svg :deep(svg .mindmap-node .node-bkg) {
  fill: var(--color-desk) !important;
  stroke: var(--color-accent) !important;
  stroke-width: var(--border-hairline) !important;
}
.svg :deep(svg .mindmap-edges path) {
  stroke: var(--color-accent) !important;
  stroke-width: var(--border-hairline) !important;
}

/* 線と矢印 */
.svg :deep(svg .edgePath path),
.svg :deep(svg .flowchart-link),
.svg :deep(svg line:not(.mindmap-node line)),
.svg :deep(svg .messageLine0),
.svg :deep(svg .messageLine1),
.svg :deep(svg .loopLine) {
  stroke: var(--color-accent) !important;
}

.svg :deep(svg marker path),
.svg :deep(svg marker polygon),
.svg :deep(svg .arrowheadPath) {
  fill: var(--color-accent) !important;
  stroke: var(--color-accent) !important;
}

/*
 * 文字は書体だけを揃える。色は themeVariables の本文の色が届いているので重ねない
 * （重ねると、classDef の color や、濃い色で塗られる C4 の箱の上の白い文字が読めなくなる）。
 */
.svg :deep(svg text) {
  font-family: var(--font-body) !important;
}

/* 線の上に載るラベルの背景を、地の色で抜きます（mermaid 13 が付ける枠線は出さない） */
.svg :deep(svg .edgeLabel rect) {
  fill: var(--color-desk) !important;
  stroke: none !important;
}

.svg :deep(svg .cluster rect) {
  fill: none !important;
  stroke: var(--color-rule) !important;
}
</style>
