<script setup lang="ts">
import type { FileRecord } from '@synapstor/shared'
import { computed, ref } from 'vue'

import { api } from '@/api'
import ZoomViewer from '@/components/common/ZoomViewer.vue'
import { useMediaQuery } from '@/composables/useMediaQuery'
import { FILE_KIND_LABELS } from '@/composables/useFormat'
import { formatBytes } from '@/render/attachments'
import type { Size } from '@/render/panZoom'

/**
 * 本文の中の添付（`![…](/files/<id>/…)`）を描く部品。RenderedMarkdown が差し込み口に載せる。
 *
 * 種類（kind・mime）と URL はサーバーのメタだけから決める。本文の拡張子や src は使わない
 * （`![](/files/<id>/x.png)` が実は PDF でも、書き手の申告で <img> や <iframe> にしないため）。
 *
 * 初期表示は全体（MermaidFigure と同じ方針）。細部は押して見る:
 * - 画像は ZoomViewer の全画面で拡大・移動する。本文の中ではホイールも指も奪わない。
 * - 動画・音声はブラウザの標準の操作に任せる（全画面もブラウザのもの）。
 * - PDF は PC では全画面の枠の中にブラウザの PDF ビューアで、スマホでは新しいタブで開く
 *   （スマホの iframe の PDF は 1 頁目しか出ない・拡大できないブラウザが多いため）。
 */

const props = defineProps<{
  id: string
  /** 本文の alt（画像の代わりの文字。キャプションの名前とは別に読み上げに使う） */
  alt: string
  /** サーバーのメタ。undefined は読み込み中、null は無い（purged を含む） */
  record: FileRecord | null | undefined
  /** メタを引けなかった（通信の失敗）。「見つかりません」と言い切らないために分ける */
  failed?: boolean
}>()

/** 使える（描いてよい）メタ。purged は中身が消えているので無いのと同じに扱う。 */
const file = computed(() => (props.record && props.record.status !== 'purged' ? props.record : null))
const kindLabel = computed(() => (file.value ? FILE_KIND_LABELS[file.value.kind] : 'ファイル'))
const caption = computed(() => `${kindLabel.value} ／ ${file.value?.name ?? props.alt ?? ''}`)

const href = computed(() => (file.value ? api().fileHref(file.value) : ''))
const downloadHref = computed(() => (file.value ? api().fileHref(file.value, { download: true }) : ''))
const size = computed(() => (file.value ? formatBytes(file.value.size) : ''))

/** PC（広い画面で、細かく指せるポインタ）だけ、PDF を画面の中の枠で開く。 */
const wideFine = useMediaQuery('(min-width: 900px) and (pointer: fine)')

// --- 全画面 -----------------------------------------------------------------------

const viewer = ref<InstanceType<typeof ZoomViewer> | null>(null)
/** 画像のヘッダから寸法が読めなかったときに、読み込んだ画像から測った大きさ。 */
const natural = ref<Size | null>(null)
const imageSize = computed<Size | null>(() => {
  const record = file.value
  if (record?.width && record.height) return { width: record.width, height: record.height }
  return natural.value
})

function onImageLoad(event: Event): void {
  const img = event.target as HTMLImageElement
  if (img.naturalWidth > 0 && img.naturalHeight > 0) natural.value = { width: img.naturalWidth, height: img.naturalHeight }
}

function openImage(): void {
  if (!imageSize.value) return
  void viewer.value?.open()
}

function onImageKey(event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  openImage()
}

/**
 * PDF のカードは本物のリンク（新しいタブ）にしておき、PC のときだけ押下を横取りして枠で開く。
 * 修飾キー付き（Ctrl+クリックなど）はブラウザに任せる。
 */
function onPdfClick(event: MouseEvent): void {
  if (!wideFine.value || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  void viewer.value?.open()
}
</script>

<template>
  <figure class="figure attachment">
    <div v-if="record === undefined && !failed" class="placeholder">添付を読み込んでいます…</div>
    <div v-else-if="!file" class="placeholder missing">
      {{ failed ? '添付の情報を読み込めませんでした' : 'ファイルが見つかりません' }}
      <span v-if="alt" class="alt">（{{ alt }}）</span>
    </div>

    <template v-else>
      <!-- 画像: 幅に収め、縦長は画面の 7 割で止めて全体を見せる -->
      <div
        v-if="file.kind === 'image'"
        class="media image"
        role="button"
        tabindex="0"
        title="押すと全画面で拡大して見られます"
        :aria-label="`${alt || file.name} を全画面で拡大して見る`"
        @click="openImage"
        @keydown="onImageKey"
      >
        <img :src="href" :alt="alt" loading="lazy" decoding="async" :width="file.width ?? undefined" :height="file.height ?? undefined" @load="onImageLoad" />
      </div>

      <div v-else-if="file.kind === 'video'" class="media video">
        <!-- 全画面・再生位置はブラウザの標準の操作に任せる -->
        <video :src="href" controls preload="metadata" playsinline />
      </div>

      <div v-else-if="file.kind === 'audio'" class="audio">
        <span class="card-name">{{ file.name }}</span>
        <audio :src="href" controls preload="metadata" />
      </div>

      <a
        v-else-if="file.kind === 'pdf'"
        class="card"
        :href="href"
        target="_blank"
        rel="noopener"
        :title="wideFine ? '押すと全画面で開きます' : '新しいタブで開きます'"
        @click="onPdfClick"
      >
        <span class="card-kind">PDF</span>
        <span class="card-name">{{ file.name }}</span>
        <span class="card-size tnum">{{ size }}</span>
      </a>

      <div v-else class="card">
        <span class="card-kind">ファイル</span>
        <span class="card-name">{{ file.name }}</span>
        <span class="card-size tnum">{{ size }}</span>
        <a class="btn btn-secondary card-action" :href="downloadHref" :download="file.name">ダウンロード</a>
      </div>

      <p v-if="file.mime === 'video/quicktime'" class="note">
        再生できないときは <a :href="downloadHref" :download="file.name" class="note-link">ダウンロード</a> してください（MOV は一部のブラウザで再生できません）
      </p>
      <!-- ダウンロード専用（zip・Office など）は「位置情報」より作成者・編集履歴のほうが残りやすいので、言い分ける。
           どちらも、上げたままの中身を配っていることを正直に伝えるための注意 -->
      <p v-if="file.metadata_kept && file.kind === 'download'" class="note">上げたままの中身を配ります（作成者などの情報は消していません）</p>
      <p v-else-if="file.metadata_kept" class="note">位置情報などが残っている可能性があります</p>
    </template>

    <figcaption class="caption">
      <span class="caption-name">
        {{ caption }}
        <span v-if="file?.status === 'archived'" class="archived">保管済み</span>
      </span>
      <span v-if="file?.kind === 'image'" class="caption-tools">
        <button type="button" class="zoom-button" :disabled="!imageSize" @click="openImage">拡大して見る</button>
      </span>
      <span v-else-if="file && file.kind !== 'download'" class="caption-tools">
        <span class="tnum">{{ size }}</span>
      </span>
    </figcaption>

    <ZoomViewer v-if="file?.kind === 'image'" ref="viewer" :label="caption" :size="imageSize">
      <img class="zoomed" :src="href" :alt="alt" />
    </ZoomViewer>
    <ZoomViewer v-else-if="file?.kind === 'pdf'" ref="viewer" :label="caption" :size="null" :pan-zoom="false">
      <template #actions>
        <a class="btn btn-secondary" :href="href" target="_blank" rel="noopener">新しいタブで開く</a>
        <a class="btn btn-secondary" :href="downloadHref" :download="file.name">ダウンロード</a>
      </template>
      <!-- 同じ origin の PDF をブラウザのビューアで出す。sandbox を付けると Chrome の PDF ビューアが動かない -->
      <iframe class="pdf-frame" :src="href" :title="file.name" />
    </ZoomViewer>
  </figure>
</template>

<style scoped>
/* 枠とキャプションの体裁は MermaidFigure に揃える（本文の中の図版として同じ重さで並ぶように） */
.figure {
  margin: var(--space-4) 0;
  border: var(--border-hairline) solid var(--color-rule);
  border-radius: var(--radius-md);
  padding: var(--space-4);
}

.placeholder {
  font-size: var(--text-sm);
  color: var(--color-muted);
  min-height: var(--size-block-min);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  flex-wrap: wrap;
}
.placeholder.missing {
  color: var(--color-rubric);
}
.alt {
  color: var(--color-muted);
}

.media {
  display: flex;
  justify-content: center;
}
.media.image {
  cursor: zoom-in;
  border-radius: var(--radius-md);
}
.media.image:focus-visible {
  outline: var(--border-thick) solid var(--color-focus);
  outline-offset: var(--space-1);
}
/* 幅に収め、縦長は画面の 7 割で止める（全体が一目で見えるように。細部は全画面で） */
.media img,
.media video {
  display: block;
  max-width: 100%;
  max-height: 70vh;
  width: auto;
  height: auto;
  object-fit: contain;
}
.media video {
  width: 100%;
  background: var(--color-media-void);
  border-radius: var(--radius-sm);
}

.audio {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.audio audio {
  width: 100%;
}

.card {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
  padding: var(--space-3);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-md);
  background: var(--color-paper-2);
  color: var(--color-ink);
  text-decoration: none;
  font-family: var(--font-ui);
}
/* 金は塗らない（design.md）。押せることは枠の濃さで示す。本文（.prose）のリンクの地の色も打ち消す */
a.card:hover {
  border-color: var(--color-control);
  background: var(--color-paper-2);
}
/* 本文の中のリンクには金の下線が付く（.prose a）。ボタンの見た目のリンクからは外す */
.attachment a.btn-secondary {
  border-bottom-color: var(--color-rule-2);
}
.attachment a.btn-secondary:hover {
  border-bottom-color: var(--color-control);
}
a.card:focus-visible {
  outline: var(--border-thick) solid var(--color-focus);
  outline-offset: var(--space-1);
}
.card-kind {
  font-size: var(--text-2xs);
  letter-spacing: 0.1em;
  color: var(--color-muted);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
}
.card-name {
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
  min-width: 0;
}
.card-size {
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.card-action {
  margin-left: auto;
}

.note {
  margin: var(--space-2) 0 0;
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  color: var(--color-muted);
}
.note-link {
  color: var(--color-ink-2);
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
  color: var(--color-muted);
}
.caption-name {
  overflow-wrap: anywhere;
  min-width: 0;
}
.caption-tools {
  flex: none;
  letter-spacing: normal;
}
.archived {
  margin-left: var(--space-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-sm);
  padding: 0 var(--space-1);
  letter-spacing: normal;
}
/* キャプションの中の小さな操作。ボタンの枠を付けると図版より目立つので、文字のリンクの見た目にする */
.zoom-button {
  font: inherit;
  color: var(--color-ink-2);
  background: none;
  border: 0;
  padding: 0;
  cursor: zoom-in;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.zoom-button:disabled {
  color: var(--color-muted);
  cursor: default;
  text-decoration: none;
}

/* 全画面では、ZoomViewer が倍率に合わせて決めた箱いっぱいに描く */
.zoomed {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: var(--color-media-mat);
}
.pdf-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: var(--color-media-mat);
}

@media (pointer: coarse) {
  .zoom-button {
    min-height: var(--size-tap);
  }
}
</style>
