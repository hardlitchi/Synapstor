<script setup lang="ts">
import type { Design, FileRecord } from '@synapstor/shared'
import { computed, getCurrentInstance, h, nextTick, onBeforeUnmount, onMounted, ref, render, watch } from 'vue'
import { useRouter } from 'vue-router'

import { api } from '@/api'
import { loadFileMeta, peekFileMeta } from '@/composables/useFileMeta'
import { linkCardsEnabled, loadLinkCards, peekLinkCard } from '@/composables/useLinkCards'
import { FILE_KIND_LABELS } from '@/composables/useFormat'
import type { DesignVars } from '@/render/design'
import { classifyImageSource, deferImageSources, DEFERRED_SRC_ATTR, formatBytes } from '@/render/attachments'
import { enhanceBlockStyleTables, openParagraphChooser, rememberParagraphs } from '@/render/blockStyleControls'
import type { BlockStyleTarget } from '@/render/blockStyleEdit'
import { applyBlockStyles } from '@/render/blockStyles'
import { fillLinkCard, linkCardTargets } from '@/render/linkCards'
import { MISSING_LINK_PREFIX, renderMarkdown } from '@/render/renderMarkdown'
import { enhanceTables, type TableState } from '@/render/tableControls'
import type { TableSignature } from '@/render/tableSort'
import { useKnowledgeStore } from '@/stores/knowledge'
import AttachmentFigure from './AttachmentFigure.vue'
import ChartFigure from './ChartFigure.vue'
import MathFigure from './MathFigure.vue'
import MermaidFigure from './MermaidFigure.vue'
import WireframeFigure from './WireframeFigure.vue'

/**
 * 本文を描く部品。
 *
 * renderMarkdown（markdown-core で組み立て、DOMPurify を通した HTML）を流し込み、
 * そのあと差し込み口（<pre class="mermaid"> / <pre class="wireframe"> と .math）を探して MermaidFigure / WireframeFigure / MathFigure を載せる。
 * wikilink や `/path` へのリンクは、読み込み済みのノードの一覧（knowledge ストア）でパスを id に引き、
 * `/n/<id>` にする（ノードは id で指す。router/index.ts）。
 *
 * 画像は流し込む前に src を読み込まれない属性へ付け替え（deferImageSources）、差し込み口で行き先を見分ける:
 * 添付（/files/<id>）は AttachmentFigure に、別の origin の画像は「表示しません」の印に、
 * それ以外（/api/... など同じ origin の別の場所、data: など）は描かない。添付の種類と URL は
 * サーバーのメタ（GET /api/files?ids=）だけから決め、本文の src は使わない（decisions §22）。
 *
 * 図と数式だけを Vue 部品にしているのは、どちらも重いライブラリを動的 import で
 * 読み込み、描き終わるまで原文を見せる、という振る舞いを vellum の部品のまま
 * 使いたいため。残りの本文は静的な HTML で十分なので、1 回の v-html で済ませる
 * （ブロックごとに部品へ分けると、長い文書で描き直しが重くなる）。
 */

const props = defineProps<{
  /** Markdown の原文 */
  body: string
  /** 本文を書いたノードのパス。相対リンク（`./other.md`）の起点になる */
  basePath?: string
  /**
   * 編集画面のプレビューだけ。渡すと表の道具に「この並びを本文に反映」を出す（decisions §41）。
   * 反映できなかったら false を返す。
   */
  applyTableOrder?: (sig: TableSignature, order: number[]) => boolean
  /**
   * デザインの CSS 変数（decisions §42）。designToCssVars() の返り値（stores/design.ts の varsFor など）だけを渡す。
   * .prose 要素の style に置くだけで、セレクタも <style> も作らない。省けば標準の見た目。
   */
  designVars?: DesignVars
  /**
   * 効いているデザイン（重ねた後、decisions §43）。本文の印の付いた表・段落に型の変数を置く。
   * 提案の差分・承認の画面は渡さない（審査は標準の見た目で描く）。
   */
  design?: Design
  /** スライドで描く（型は色だけ。セルの余白を外す）。 */
  slide?: boolean
  /**
   * 編集画面のプレビューだけ。渡すと全部の表に「この表の見た目」を置き、押した段落に「この段落の見た目」を開く。
   * 本文に書けなかったら false を返す。
   */
  applyBlockStyle?: (target: BlockStyleTarget, name: string | null) => boolean
  /** 「型を作る・直す」（デザインの編集へ）。 */
  manageBlockStyles?: () => void
}>()

/** 押した段落を原文と突き合わせる文字（図・数式を差し込む前に控える）。 */
let paragraphTexts = new WeakMap<HTMLElement, string>()

/**
 * 表の並べ替え・絞り込みの状態。打鍵やリンク先の解決で描き直しても、同じ表（見出しと行数が同じ）なら当て直す。
 * どこにも保存しない（その場だけ。URL や localStorage に絞り込みの語を残さない）。
 */
const tableStates = new Map<string, TableState>()

const root = ref<HTMLElement | null>(null)
const router = useRouter()
const knowledge = useKnowledgeStore()

/**
 * 本文が指しているパスのうち、まだ id に直せていないもの。描くたびに集め、描き終えてからストアに引かせる。
 * 全ノードの一覧は持たない（木は段ごとに読む）ので、リンク先はその文書の分だけ尋ねる。
 */
let unresolved: string[] = []

/**
 * 返り値は sanitizeMarkdownHtml を通っている（renderMarkdown の約束）。引けたら byPath が変わって描き直す。
 * そのあと img の src だけを読み込まれない属性に付け替える（属性名を変えるだけで、新しい中身は足さない）。
 */
const html = computed(() => {
  const asked: string[] = []
  const rendered = renderMarkdown(props.body, {
    nodeIdForPath: (path) => {
      if (!knowledge.byPath.has(path)) asked.push(path)
      return knowledge.byPath.get(path)?.id ?? null
    },
    ...(props.basePath !== undefined ? { basePath: props.basePath } : {}),
  })
  unresolved = asked
  return deferImageSources(rendered)
})

watch(
  html,
  () => {
    if (unresolved.length > 0) void knowledge.resolve({ paths: unresolved })
  },
  { immediate: true },
)

/**
 * 本文の中のリンクのクリック。`/n/<id>` は画面の中の移動なので router に渡す（v-html の <a> は
 * RouterLink ではないので、そのままだとページ全体を読み直してしまう）。まだ無いノードへのリンクは
 * 移動しない（行き先が無い）。修飾キー付きのクリックは新しいタブなどブラウザに任せる。
 */
function onClick(event: MouseEvent): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const anchor = (event.target as Element | null)?.closest?.('a')
  if (!anchor && props.applyBlockStyle && props.design && root.value) {
    // 編集プレビューで本文の直下の段落を押したら「この段落の見た目」を開く（文字を選んでいる最中は開かない）
    const p = (event.target as Element | null)?.closest?.('p')
    if (p instanceof HTMLElement && p.parentElement === root.value && (window.getSelection()?.isCollapsed ?? true)) {
      openParagraphChooser(root.value, p, paragraphTexts, blockStyleOptions(props.design))
    }
    return
  }
  if (!anchor || !root.value?.contains(anchor)) return
  const href = anchor.getAttribute('href') ?? ''
  if (href.startsWith(MISSING_LINK_PREFIX)) {
    event.preventDefault()
    return
  }
  if (href.startsWith('/n/') || href.startsWith('/p/')) {
    event.preventDefault()
    void router.push(href)
  }
}

/** 部品を載せた箱。描き直す前に必ず片付ける（Vue の部品が DOM ごと捨てられて漏れないように）。 */
let hosts: HTMLElement[] = []

const appContext = getCurrentInstance()?.appContext ?? null

/** 描き直しの世代。メタを引いている途中で本文が変わったら、古い結果で新しい本文を塗らない。 */
let generation = 0

function unmountAll(): void {
  generation += 1
  for (const host of hosts) render(null, host)
  hosts = []
}

function mountAttachment(host: HTMLElement, props: InstanceType<typeof AttachmentFigure>['$props']): void {
  const vnode = h(AttachmentFigure, props)
  vnode.appContext = appContext
  render(vnode, host)
}

/** 別の origin の画像の代わり。CSP で読み込まれないので、壊れた画像の印ではなく理由を見せる。 */
function externalImageNotice(url: string, alt: string): HTMLElement {
  const notice = document.createElement('span')
  notice.className = 'image-external'
  notice.append('外部の画像は表示しません')
  const link = document.createElement('a')
  // url は markdown-core の safeUrl と DOMPurify を通り、classifyImageSource で http(s) と確かめたもの
  link.href = url
  link.target = '_blank'
  link.rel = 'noopener noreferrer nofollow'
  link.textContent = alt || '画像を開く'
  notice.append('（', link, '）')
  return notice
}

/**
 * 画像を見分けて差し替え、添付の id を集める。メタはまとめて 1 回だけ引き、届いたら描き直す。
 * リンク（`[名前](/files/<id>/…)`）は文字をそのまま残し、href をメタから組み直して種類と大きさを添える。
 */
function mountAttachments(el: HTMLElement): void {
  const origin = location.origin
  const figures: { host: HTMLElement; id: string; alt: string }[] = []
  const links: { anchor: HTMLAnchorElement; id: string }[] = []

  // リンクは画像を差し替える前に集める。AttachmentFigure の中のリンク（/files/…）まで飾らないように
  for (const anchor of Array.from(el.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const source = classifyImageSource(anchor.getAttribute('href') ?? '', origin)
    if (source.type === 'file') links.push({ anchor, id: source.id })
  }

  for (const img of Array.from(el.querySelectorAll<HTMLImageElement>(`img[${DEFERRED_SRC_ATTR}]`))) {
    const source = classifyImageSource(img.getAttribute(DEFERRED_SRC_ATTR) ?? '', origin)
    const alt = img.getAttribute('alt') ?? ''
    if (source.type === 'node') {
      // ルートからのパスを画像として書いたもの（`![説明](/パス)`）。構成図の埋め込み（旧 §39）は §46 で引退したので、
      // そのノードへのリンクにする（画像として読みに行かない）
      const anchor = document.createElement('a')
      anchor.href = `/p/${source.path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`
      anchor.textContent = alt || source.path
      img.replaceWith(anchor)
    } else if (source.type === 'file') {
      const host = document.createElement('div')
      img.replaceWith(host)
      mountAttachment(host, { id: source.id, alt, record: peekFileMeta(source.id) })
      hosts.push(host)
      figures.push({ host, id: source.id, alt })
    } else if (source.type === 'external') {
      img.replaceWith(externalImageNotice(source.url, alt))
    } else {
      // 描かない。代わりの文字（alt）だけ残し、何かがあったことは分かるようにする
      img.replaceWith(document.createTextNode(alt))
    }
  }

  if (figures.length === 0 && links.length === 0) return
  const current = generation
  void loadFileMeta([...figures.map((f) => f.id), ...links.map((l) => l.id)]).then((metas) => {
    if (current !== generation) return
    for (const { host, id, alt } of figures) {
      mountAttachment(host, { id, alt, record: metas.has(id) ? metas.get(id) : undefined, failed: !metas.has(id) })
    }
    for (const { anchor, id } of links) decorateFileLink(anchor, metas.has(id) ? (metas.get(id) ?? null) : undefined)
  })
}

/** 添付へのリンクの href をメタから組み直し、種類と大きさを添える。無ければ「まだ無いノード」と同じ点線で示す。 */
function decorateFileLink(anchor: HTMLAnchorElement, record: FileRecord | null | undefined): void {
  if (record === undefined) return
  if (!record || record.status === 'purged') {
    anchor.removeAttribute('href')
    anchor.classList.add('link-missing')
    anchor.title = 'ファイルが見つかりません'
    return
  }
  const download = record.kind === 'download'
  anchor.href = api().fileHref(record, { download })
  if (download) anchor.setAttribute('download', record.name)
  else {
    anchor.target = '_blank'
    anchor.rel = 'noopener'
  }
  const meta = document.createElement('span')
  meta.className = 'file-link-meta'
  meta.textContent = `${FILE_KIND_LABELS[record.kind]} · ${formatBytes(record.size)}${record.status === 'archived' ? ' · 保管済み' : ''}`
  anchor.after(meta)
}

/**
 * URL だけの段落をリンクカードにする（decisions §48）。知っている控えですぐ組み、まとめて 1 回引いて組み直す。
 * 控えはサーバーが書き込みの後に取るので、ここ（ブラウザ）はリンク先へ行かない。
 */
function mountLinkCards(el: HTMLElement): void {
  const targets = linkCardTargets(el)
  if (targets.length === 0) return
  for (const target of targets) fillLinkCard(target, peekLinkCard(target.url), { enabled: linkCardsEnabled() })
  const current = generation
  void loadLinkCards(targets.map((t) => t.url)).then((views) => {
    if (current !== generation) return
    for (const target of targets) if (views.has(target.url)) fillLinkCard(target, views.get(target.url), { enabled: linkCardsEnabled() })
  })
}

function mountFigures(): void {
  const el = root.value
  if (!el) return

  // 表と段落の型（decisions §43）。変数は要素の style に置くだけで、セレクタも <style> も作らない
  if (props.design) applyBlockStyles(el, props.design, { slide: props.slide === true })
  // 「この表の見た目」も表の道具と同じく、差し込む前の文字で表を見分ける
  if (props.applyBlockStyle && props.design) {
    paragraphTexts = rememberParagraphs(el)
    enhanceBlockStyleTables(el, blockStyleOptions(props.design))
  }

  // 表の道具は図・数式・添付を差し込む前に付ける（比べる文字を差し込む前の本文から控えるため）
  enhanceTables(el, tableStates, props.applyTableOrder ? { applyOrder: props.applyTableOrder } : {})

  // まだ無いノードへのリンクに印と説明を付ける（href だけでは読み手に伝わらないため）
  // まだ引いている途中のリンクには付けない（引けたら描き直すので、一瞬「無い」と見せないため）
  for (const link of Array.from(el.querySelectorAll<HTMLAnchorElement>(`a[href^="${MISSING_LINK_PREFIX}"]`))) {
    if (!knowledge.byPath.has(link.getAttribute('href')?.slice(MISSING_LINK_PREFIX.length) ?? '')) continue
    link.classList.add('link-missing')
    link.title = `${link.getAttribute('href')?.slice(MISSING_LINK_PREFIX.length) ?? ''} はまだありません`
  }

  mountAttachments(el)
  mountLinkCards(el)

  for (const placeholder of Array.from(el.querySelectorAll<HTMLElement>('pre.mermaid'))) {
    const host = document.createElement('div')
    placeholder.replaceWith(host)
    const vnode = h(MermaidFigure, { code: placeholder.textContent ?? '' })
    vnode.appContext = appContext
    render(vnode, host)
    hosts.push(host)
  }

  // ワイヤーフレームは原文（textContent）だけを渡し、部品の木は WireframeFigure が組む（decisions §25）
  for (const placeholder of Array.from(el.querySelectorAll<HTMLElement>('pre.wireframe'))) {
    const host = document.createElement('div')
    placeholder.replaceWith(host)
    const vnode = h(WireframeFigure, { code: placeholder.textContent ?? '' })
    vnode.appContext = appContext
    render(vnode, host)
    hosts.push(host)
  }

  // 表とグラフも原文だけを渡す。CSV の読み込みと SVG は ChartFigure が組む（decisions §60）
  for (const placeholder of Array.from(el.querySelectorAll<HTMLElement>('pre.chart'))) {
    const host = document.createElement('div')
    placeholder.replaceWith(host)
    const vnode = h(ChartFigure, { code: placeholder.textContent ?? '' })
    vnode.appContext = appContext
    render(vnode, host)
    hosts.push(host)
  }

  for (const placeholder of Array.from(el.querySelectorAll<HTMLElement>('div.math-display, span.math-inline'))) {
    const display = placeholder.classList.contains('math-display')
    const host = document.createElement(display ? 'div' : 'span')
    placeholder.replaceWith(host)
    const vnode = h(MathFigure, { code: placeholder.textContent ?? '', display })
    vnode.appContext = appContext
    render(vnode, host)
    hosts.push(host)
  }
}

function blockStyleOptions(design: Design) {
  return { design, apply: props.applyBlockStyle!, ...(props.manageBlockStyles ? { manage: props.manageBlockStyles } : {}) }
}

/** デザインだけが変わった（タグの付け替え・一覧の読み直し）ときは、本文を描き直さずに型と選択肢だけ当て直す。 */
watch(
  () => props.design,
  () => {
    const el = root.value
    if (!el) return
    applyBlockStyles(el, props.design ?? { version: 1 }, { slide: props.slide === true })
    if (!props.applyBlockStyle) return
    for (const old of Array.from(el.querySelectorAll('.table-tools-look'))) old.remove()
    if (props.design) enhanceBlockStyleTables(el, blockStyleOptions(props.design))
  },
)

watch(html, async () => {
  unmountAll()
  await nextTick()
  mountFigures()
})

onMounted(mountFigures)
onBeforeUnmount(unmountAll)
</script>

<template>
  <!-- html は renderMarkdown が DOMPurify（許可リスト）を通したもの -->
  <div ref="root" class="prose" :style="designVars" @click="onClick" v-html="html" />
</template>
