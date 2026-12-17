import type { DesignView, ExportPreviewNode, FileRecord, GetNodeResponse } from '@synapstor/shared'
import { createApp, nextTick } from 'vue'
import { buildChartModel, CHART_LIMITS, parseChartSpec, parseCsv } from '@synapstor/markdown-core'

import { api } from '@/api'
import WireframeFigure from '@/components/render/WireframeFigure.vue'
import { loadFileMeta } from '@/composables/useFileMeta'
import { FILE_KIND_LABELS, kindLabel, STATUS_LABELS } from '@/composables/useFormat'
import { loadKatex, renderMath } from '@/composables/useKatex'
import { renderMermaidSvg } from '@/composables/useMermaid'
import { sanitizeExportHtml } from '@/composables/useSanitize'
import { linkCardsEnabled, loadLinkCards } from '@/composables/useLinkCards'
import { fillLinkCard, linkCardTargets } from '@/render/linkCards'
import { classifyImageSource, formatBytes } from '@/render/attachments'
import { applyBlockStyles } from '@/render/blockStyles'
import { resolveDesign } from '@/render/design'
import { renderMarkdown } from '@/render/renderMarkdown'
import { exportTitle } from '@/render/share'
import {
  buildExportDocument,
  bytesToBase64,
  EMBED_IMAGE_MAX_BYTES,
  EMBED_IMAGES_TOTAL_MAX_BYTES,
  EMBED_MEDIA_MAX_BYTES,
  embeddableImageMime,
  embeddableMediaMime,
  exportCssSelector,
  exportHref,
  scopedId,
  sectionAnchor,
  svgDataUri,
  type ExportSection,
} from '@/render/shareHtml'
import { renderChartSvg } from '@/render/chart'
import { loadChartCsv } from '@/render/chartData'
import { buildSlideExportDocument, type ExportSlide } from '@/render/shareSlidesHtml'
import { splitSlides } from '@/render/slides'

/**
 * =============================================================================
 * HTML の書き出し（1 ファイル。docs/design/sharing.md §4）— ブラウザの DOM を使う部分
 * =============================================================================
 * preview の一覧の id で GET /api/nodes/:id を読み、画面と同じ描画（markdown-core → DOMPurify）を通してから、
 * 画面では Vue の部品が載る差し込み口を「部品の要らない静的なもの」に置き換える:
 *   mermaid・```chart のグラフ → 描いた SVG を data: の <img>、数式 → KaTeX の MathML、ワイヤーフレーム → 部品が組んだ DOM の写し、
 *   添付の画像 → data:（10MB まで）、動画・音声 → 選んだときだけ data: の <video> / <audio>（decisions §39）、
 *   外部の画像 → リンクの文字、ノード間のリンク → 文書内のアンカー。
 * 最後に sanitizeExportHtml を通し、組み立ては render/shareHtml.ts の純粋な関数に任せる。
 *
 * 本文の組み替えは createHTMLDocument の文書（画面に出ない・画像を読みに行かない）の上で行う。
 * 画面の document で innerHTML すると、本文の <img src> がその場で Cookie 付きで読まれてしまうため。
 */

export interface ExportHtmlProgress {
  /** 読み込み・描画を済ませたノードの数。 */
  done: number
  total: number
}

export interface ExportHtmlResult {
  html: string
  title: string
  /** 範囲の外を指していて文字にしたリンクの数（preview の outside_links と同じ意味。画面の確認用）。 */
  outsideLinks: number
  /** 埋め込まずに名前だけにした添付・外部の画像の数。 */
  skippedMedia: number
}

/** 同時に読むノードの数。数千件を一度に投げて serve の読み込みを詰まらせないため。 */
const FETCH_CONCURRENCY = 4

export async function buildExportHtml(options: {
  nodes: ExportPreviewNode[]
  exportedBy: string
  onProgress?: (progress: ExportHtmlProgress) => void
  signal?: AbortSignal
  /** 埋め込んでよい添付の id（書き出しの画面で選んだもの、decisions §38）。省けば全部。 */
  files?: ReadonlySet<string>
  /** 動画・音声の扱い（decisions §39）。省けば名前だけ。 */
  media?: ExportMediaMode
}): Promise<ExportHtmlResult> {
  const { nodes } = options
  const anchors = new Map(nodes.map((node, index) => [node.id, sectionAnchor(index)]))
  const idByPath = new Map(nodes.map((node) => [node.path, node.id]))
  const [loaded, designs] = await Promise.all([fetchExportNodes(nodes, options.onProgress, options.signal), fetchDesigns()])

  const scratch = document.implementation.createHTMLDocument('')
  const counters: MediaCounters = {
    outsideLinks: 0,
    skippedMedia: 0,
    embeddedBytes: 0,
    media: options.media ?? 'names',
    ...(options.files ? { only: options.files } : {}),
  }
  const sections: ExportSection[] = []

  const roots = loaded.map((response, index) => {
    const anchor = anchors.get(response.node.id) ?? sectionAnchor(index)
    const root = renderScratchRoot(scratch, response.body, response.node.path, idByPath)
    return { response, anchor, root }
  })

  const metas = await prepareAssets(roots.map((r) => r.root))

  for (const { response, anchor, root } of roots) {
    if (options.signal?.aborted) throw new DOMException('中止しました', 'AbortError')
    const design = resolveDesign(designs, response.node.tags).design
    const sanitized = await finalizeRoot(root, anchor, anchors, metas, counters, { design })
    sections.push({ ...sectionOf(response, anchor, sanitized), design })
  }

  const title = exportTitle(nodes)
  const html = buildExportDocument({ title, exportedBy: options.exportedBy, exportedAt: new Date(), css: collectExportCss(), sections })
  return { html, title, outsideLinks: counters.outsideLinks, skippedMedia: counters.skippedMedia }
}

/**
 * スライド形式の HTML（1 ファイル）を組み立てる。
 * 各ノードを splitSlides() でスライドに分割し、同じ描画・サニタイズ・埋め込みパイプラインを通す。
 */
export async function buildExportSlidesHtml(options: {
  nodes: ExportPreviewNode[]
  exportedBy: string
  onProgress?: (progress: ExportHtmlProgress) => void
  signal?: AbortSignal
  /** 埋め込んでよい添付の id（書き出しの画面で選んだもの、decisions §38）。省けば全部。 */
  files?: ReadonlySet<string>
  /** 動画・音声の扱い（decisions §39）。省けば名前だけ。 */
  media?: ExportMediaMode
}): Promise<ExportHtmlResult> {
  const { nodes } = options
  const anchors = new Map(nodes.map((node, index) => [node.id, sectionAnchor(index)]))
  const idByPath = new Map(nodes.map((node) => [node.path, node.id]))
  const [loaded, designs] = await Promise.all([fetchExportNodes(nodes, options.onProgress, options.signal), fetchDesigns()])

  const scratch = document.implementation.createHTMLDocument('')
  const counters: MediaCounters = {
    outsideLinks: 0,
    skippedMedia: 0,
    embeddedBytes: 0,
    media: options.media ?? 'names',
    ...(options.files ? { only: options.files } : {}),
  }
  const title = exportTitle(nodes)

  const nodeEntries = loaded.map((response, index) => {
    const anchor = anchors.get(response.node.id) ?? sectionAnchor(index)
    const chunks = splitSlides(response.body)
    const chunkRoots = chunks.map((chunk, ci) => ({
      chunk,
      slideId: `${anchor}-s${ci + 1}`,
      root: renderScratchRoot(scratch, chunk.markdown, response.node.path, idByPath),
    }))
    return { response, anchor, chunkRoots }
  })

  const allRoots = nodeEntries.flatMap((entry) => entry.chunkRoots.map((c) => c.root))
  const metas = await prepareAssets(allRoots)

  const slides: ExportSlide[] = []
  const multi = nodeEntries.length > 1
  if (multi) {
    slides.push({
      id: 'cover',
      title,
      variant: 'cover',
      byline: `${nodeEntries.length} 件`,
    })
  }

  for (const { response, anchor, chunkRoots } of nodeEntries) {
    const { node } = response
    const design = resolveDesign(designs, node.tags).design
    const statusLabel = node.status === 'active' ? null : (STATUS_LABELS[node.status] ?? node.status)
    const byline = [kindLabel(node.kind), statusLabel, `r${node.rev}`].filter(Boolean).join(' · ')
    slides.push({
      id: anchor,
      title: node.title ?? node.path,
      variant: multi ? 'section' : 'cover',
      path: node.path,
      byline,
      tldr: node.tldr,
    })

    for (const { chunk, slideId, root } of chunkRoots) {
      if (options.signal?.aborted) throw new DOMException('中止しました', 'AbortError')
      const sanitized = await finalizeRoot(root, anchor, anchors, metas, counters, { design, slide: true })
      slides.push({
        id: slideId,
        title: chunk.title ?? node.title ?? node.path,
        variant: 'content',
        path: node.path,
        html: sanitized,
        design,
      })
    }
  }

  const html = buildSlideExportDocument({
    title,
    exportedBy: options.exportedBy,
    exportedAt: new Date(),
    css: collectExportCss(),
    slides,
  })
  return { html, title, outsideLinks: counters.outsideLinks, skippedMedia: counters.skippedMedia }
}

/**
 * デザインの一覧（decisions §42）。引けなければ空（標準の見た目で書き出す。書き出しそのものは止めない）。
 * 値はここでは信じず、属性に入れる直前に shareHtml の designStyleAttr が検査し直す。
 */
async function fetchDesigns(): Promise<DesignView[]> {
  try {
    return (await api().listDesigns()).designs
  } catch {
    return []
  }
}

async function fetchExportNodes(
  nodes: ExportPreviewNode[],
  onProgress?: (progress: ExportHtmlProgress) => void,
  signal?: AbortSignal,
): Promise<GetNodeResponse[]> {
  let fetched = 0
  return mapLimit(nodes, FETCH_CONCURRENCY, async (node) => {
    if (signal?.aborted) throw new DOMException('中止しました', 'AbortError')
    const response = await api().getNode(node.id)
    fetched += 1
    onProgress?.({ done: fetched, total: nodes.length })
    return response
  })
}

function renderScratchRoot(scratch: Document, body: string, basePath: string, idByPath: Map<string, string>): HTMLElement {
  const root = scratch.createElement('div')
  // renderMarkdown は sanitizeMarkdownHtml を通している。scratch の文書なので画像は読み込まれない
  root.innerHTML = renderMarkdown(body, {
    nodeIdForPath: (path) => idByPath.get(path) ?? null,
    basePath,
  })
  return root
}

async function prepareAssets(roots: HTMLElement[]): Promise<Map<string, FileRecord | null>> {
  let needsMath = false
  const fileIds = new Set<string>()
  for (const root of roots) {
    if (root.querySelector('div.math-display, span.math-inline')) needsMath = true
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('img[src], a[href]'))) {
      const source = classifyImageSource(el.getAttribute(el.tagName === 'IMG' ? 'src' : 'href') ?? '', location.origin)
      if (source.type === 'file') fileIds.add(source.id)
    }
  }
  if (needsMath) await loadKatex()
  return fileIds.size > 0 ? await loadFileMeta([...fileIds]) : new Map<string, FileRecord | null>()
}

async function finalizeRoot(
  root: HTMLElement,
  anchor: string,
  anchors: Map<string, string>,
  metas: Map<string, FileRecord | null>,
  counters: MediaCounters,
  look: { design: unknown; slide?: boolean },
): Promise<string> {
  // 表と段落の型（decisions §43）。画面と同じ関数で、値を style 属性の文字列として置く（消毒の html プロファイルが残す。
  // CSP の style-src 'unsafe-inline' の範囲で効き、CSP は変えない。<style> もセレクタも作らない）
  applyBlockStyles(root, look.design, { mode: 'attribute', slide: look.slide === true })
  scopeIds(root, anchor)
  rewriteLinks(root, anchor, anchors, metas, counters)
  await rewriteImages(root, metas, counters)
  // リンクカードは本文の画像の書き換えの後に組む（カードの画像は自前で data: にするので、rewriteImages に落とさせない）
  await fillExportLinkCards(root)
  await rewriteMermaid(root)
  rewriteMath(root)
  await rewriteWireframes(root)
  await rewriteCharts(root, counters)
  return sanitizeExportHtml(root.innerHTML)
}

/**
 * URL だけの段落を、手元の控えから文字だけのカードにする（decisions §48）。画像は使わず、CSP（img-src data:）も変えない。
 * 控えは書き出す本文に書かれた URL の先の公開の文字で、受け手も URL から辿れるもの（§36 の T6 の「経路を増やさない」に収まる）。
 */
async function fillExportLinkCards(root: HTMLElement): Promise<void> {
  const targets = linkCardTargets(root)
  if (targets.length === 0) return
  const views = await loadLinkCards(targets.map((t) => t.url))
  for (const target of targets) fillLinkCard(target, views.get(target.url), { enabled: linkCardsEnabled(), forExport: true })
  // カードの画像（サーバーの置き場のもの）を data: にする。読めなかった画像は外す（受け手の手元で読みに行かせない）
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>('.link-card-media img'))) {
    const src = img.getAttribute('src') ?? ''
    const data = src.startsWith('/api/link-cards/images/') ? await linkCardImageDataUri(src) : null
    if (data) img.setAttribute('src', data)
    else img.remove()
  }
}

/** カードの画像を data: にする。種類はサーバーが中身で決めた Content-Type のうち、決めた 3 種だけを受ける。 */
async function linkCardImageDataUri(src: string): Promise<string | null> {
  try {
    const response = await fetch(src, { credentials: 'same-origin' })
    const mime = (response.headers.get('content-type') ?? '').split(';')[0]!.trim()
    if (!response.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) return null
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length > EMBED_IMAGE_MAX_BYTES) return null
    return `data:${mime};base64,${bytesToBase64(bytes)}`
  } catch {
    return null
  }
}

function sectionOf(response: GetNodeResponse, anchor: string, html: string): ExportSection {
  const { node } = response
  const statusLabel = node.status === 'active' ? null : (STATUS_LABELS[node.status] ?? node.status)
  return {
    anchor,
    id: node.id,
    path: node.path,
    title: node.title ?? null,
    kind: node.kind,
    kindLabel: kindLabel(node.kind),
    status: node.status,
    statusLabel,
    rev: node.rev,
    tldr: node.tldr,
    html,
  }
}

/** 見出し・脚注の id を節ごとに前置きする（複数のノードで同じ見出しが重なるため）。 */
function scopeIds(root: HTMLElement, anchor: string): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[id]'))) el.id = scopedId(anchor, el.id)
}

function rewriteLinks(
  root: HTMLElement,
  anchor: string,
  anchors: Map<string, string>,
  metas: Map<string, FileRecord | null>,
  counters: { outsideLinks: number; skippedMedia: number },
): void {
  const doc = root.ownerDocument
  for (const link of Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
    const href = link.getAttribute('href') ?? ''
    const decision = exportHref(href, { selfAnchor: anchor, anchorOf: (id) => anchors.get(id) ?? null })
    if (decision.type === 'keep') continue
    if (decision.type === 'anchor') {
      link.setAttribute('href', decision.href)
      link.removeAttribute('target')
      link.removeAttribute('rel')
      continue
    }
    const span = doc.createElement('span')
    span.append(...Array.from(link.childNodes))
    if (decision.type === 'file') {
      // 添付へのリンクは受け手の手元では開けない。名前と大きさを添えた文字にする（中身は入れない）
      const source = classifyImageSource(href, location.origin)
      const record = source.type === 'file' ? metas.get(source.id) : null
      span.className = 'export-outside'
      span.title = 'この文書には添付の中身を入れていません'
      if (record) span.append(` (${FILE_KIND_LABELS[record.kind]} · ${record.name} · ${formatBytes(record.size)})`)
      counters.skippedMedia += 1
    } else if (decision.outside) {
      span.className = 'export-outside'
      span.title = 'この文書に含まれないノードへのリンク'
      counters.outsideLinks += 1
    }
    link.replaceWith(span)
  }
}

/**
 * 動画・音声の扱い（decisions §39）。
 * - embed: 中に入れる（HTML・スライド HTML で、書き出しの画面で選んだとき）
 * - names: 名前と大きさだけ（既定。位置情報が剥がせず、重いため）
 * - print: 名前と「PDF では再生できません」だけ（印刷では再生できないので、最初から中身を組まない）
 */
export type ExportMediaMode = 'embed' | 'names' | 'print'

/** 書き出し 1 回ぶんの数え。only があれば、その id の添付だけを埋め込む（選ばなかったものは名前だけ）。 */
interface MediaCounters {
  outsideLinks: number
  skippedMedia: number
  embeddedBytes: number
  media: ExportMediaMode
  only?: ReadonlySet<string>
}

async function rewriteImages(root: HTMLElement, metas: Map<string, FileRecord | null>, counters: MediaCounters): Promise<void> {
  const doc = root.ownerDocument
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>('img'))) {
    const src = img.getAttribute('src') ?? ''
    const alt = img.getAttribute('alt') ?? ''
    const source = classifyImageSource(src, location.origin)

    if (source.type === 'external') {
      // 埋め込まない（開いた人の IP が外へ漏れないように）。行き先だけをリンクの文字で残す
      const note = doc.createElement('span')
      note.className = 'export-note'
      const link = doc.createElement('a')
      link.href = source.url
      link.textContent = alt || source.url
      note.append('外部の画像: ', link)
      img.replaceWith(note)
      counters.skippedMedia += 1
      continue
    }
    if (source.type === 'blocked') {
      img.replaceWith(doc.createTextNode(alt))
      continue
    }
    if (source.type === 'node') {
      // ルートからのパスを画像として書いたもの。構成図の埋め込み（旧 §39）は §46 で引退したので、説明の文字だけ残す
      img.replaceWith(doc.createTextNode(alt || source.path))
      continue
    }

    const record = metas.get(source.id)
    if (!record || record.status === 'purged') {
      img.replaceWith(noteOf(doc, `［ファイルが見つかりません: ${alt || source.id}］`))
      counters.skippedMedia += 1
      continue
    }
    if (counters.only && !counters.only.has(record.id)) {
      img.replaceWith(noteOf(doc, `［${FILE_KIND_LABELS[record.kind]}: ${record.name}（${formatBytes(record.size)}）— 選ばなかったので入れていません］`))
      counters.skippedMedia += 1
      continue
    }
    if (record.kind === 'video' || record.kind === 'audio') {
      await embedMedia(img, record, alt, counters)
      continue
    }
    if (record.kind !== 'image' || !embeddableImageMime(record.mime)) {
      img.replaceWith(noteOf(doc, `［${FILE_KIND_LABELS[record.kind]}: ${record.name}（${formatBytes(record.size)}）— この文書には入れていません］`))
      counters.skippedMedia += 1
      continue
    }
    if (record.size > EMBED_IMAGE_MAX_BYTES) {
      img.replaceWith(noteOf(doc, `［画像: ${record.name}（${formatBytes(record.size)}）— 大きすぎるため入れていません］`))
      counters.skippedMedia += 1
      continue
    }
    // 文書全体の合計にも上限（1 枚ごとの上限だけだと、枚数が多いとブラウザのメモリが尽きる）
    if (counters.embeddedBytes + record.size > EMBED_IMAGES_TOTAL_MAX_BYTES) {
      img.replaceWith(noteOf(doc, `［画像: ${record.name}（${formatBytes(record.size)}）— 埋め込む画像の合計が ${formatBytes(EMBED_IMAGES_TOTAL_MAX_BYTES)} を超えるため入れていません］`))
      counters.skippedMedia += 1
      continue
    }
    const data = await fetchDataUri(record).catch(() => null)
    if (!data) {
      img.replaceWith(noteOf(doc, `［画像: ${record.name} — 読み込めませんでした］`))
      counters.skippedMedia += 1
      continue
    }
    counters.embeddedBytes += record.size
    const figure = doc.createElement('figure')
    figure.className = 'export-figure'
    const embedded = doc.createElement('img')
    embedded.src = data
    embedded.alt = alt || record.name
    if (record.width && record.height) {
      embedded.width = record.width
      embedded.height = record.height
    }
    const caption = doc.createElement('figcaption')
    caption.textContent = record.name
    figure.append(embedded, caption)
    // 段落の中の画像は段落の外へ出す（figure は <p> の中に置けない）
    const parent = img.parentElement
    if (parent?.tagName === 'P' && parent.childNodes.length === 1) parent.replaceWith(figure)
    else img.replaceWith(figure)
  }
}

/**
 * 動画・音声を中に入れる（decisions §39）。選ばなかったとき・PDF・入れられない種類や大きさは名前の文字にする。
 * 紙（印刷）では再生できないので、印刷のときだけ見える名前の文字も添える（受け手が HTML を印刷しても読めるように）。
 */
async function embedMedia(img: HTMLImageElement, record: FileRecord, alt: string, counters: MediaCounters): Promise<void> {
  const doc = img.ownerDocument
  const kind = record.kind as 'video' | 'audio'
  const label = `${FILE_KIND_LABELS[record.kind]}: ${record.name}（${formatBytes(record.size)}）`
  const skip = (why: string) => {
    replaceBlock(img, noteOf(doc, `［${label} — ${why}］`))
    counters.skippedMedia += 1
  }
  if (counters.media === 'print') return skip('PDF では再生できません')
  if (counters.media !== 'embed') return skip('この文書には入れていません')
  if (!embeddableMediaMime(kind, record.mime)) return skip('この形式は入れられません（MP4・WebM・MP3 などだけ）')
  if (record.size > EMBED_MEDIA_MAX_BYTES) return skip(`${formatBytes(EMBED_MEDIA_MAX_BYTES)} を超えるため入れていません`)
  if (counters.embeddedBytes + record.size > EMBED_IMAGES_TOTAL_MAX_BYTES) {
    return skip(`中に入れる添付の合計が ${formatBytes(EMBED_IMAGES_TOTAL_MAX_BYTES)} を超えるため入れていません`)
  }
  const data = await fetchDataUri(record, EMBED_MEDIA_MAX_BYTES).catch(() => null)
  if (!data) return skip('読み込めませんでした')
  counters.embeddedBytes += record.size
  const figure = doc.createElement('figure')
  figure.className = 'export-figure'
  const player = doc.createElement(kind)
  player.setAttribute('src', data)
  player.setAttribute('controls', '')
  player.setAttribute('preload', 'metadata')
  if (kind === 'video') player.setAttribute('playsinline', '')
  player.setAttribute('aria-label', alt || record.name)
  const printNote = doc.createElement('span')
  printNote.className = 'export-note export-print-only'
  printNote.textContent = `［${label} — 紙では再生できません］`
  const caption = doc.createElement('figcaption')
  caption.textContent = record.name
  figure.append(player, printNote, caption)
  replaceBlock(img, figure)
}

/** 段落にそれだけで入っている画像の記法は、段落ごと置き換える（figure は <p> の中に置けない）。 */
function replaceBlock(img: HTMLElement, replacement: HTMLElement): void {
  const parent = img.parentElement
  if (parent?.tagName === 'P' && parent.childNodes.length === 1 && replacement.tagName === 'FIGURE') parent.replaceWith(replacement)
  else img.replaceWith(replacement)
}

/** 添付の中身を data: にする。mime はサーバーのメタ（中身から決めたもの）を使い、応答の Content-Type は使わない。 */
async function fetchDataUri(record: FileRecord, max: number = EMBED_IMAGE_MAX_BYTES): Promise<string> {
  const response = await fetch(api().fileHref(record), { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength > max) throw new Error('too large')
  return `data:${record.mime};base64,${bytesToBase64(bytes)}`
}

function noteOf(doc: Document, text: string): HTMLElement {
  const note = doc.createElement('span')
  note.className = 'export-note'
  note.textContent = text
  return note
}

async function rewriteMermaid(root: HTMLElement): Promise<void> {
  const doc = root.ownerDocument
  for (const pre of Array.from(root.querySelectorAll<HTMLElement>('pre.mermaid'))) {
    const code = pre.textContent ?? ''
    const kind = code.trim().split(/\s/)[0] || '図'
    try {
      const { svg } = await renderMermaidSvg(code)
      const figure = doc.createElement('figure')
      figure.className = 'export-figure'
      const img = doc.createElement('img')
      img.src = svgDataUri(svg)
      img.alt = `${kind} の図`
      const caption = doc.createElement('figcaption')
      caption.textContent = kind
      figure.append(img, caption)
      pre.replaceWith(figure)
    } catch {
      // 描けない図は原文を残す（画面と同じく、読み手が書きかたを直せるように）
      const fallback = doc.createElement('pre')
      const codeEl = doc.createElement('code')
      codeEl.textContent = code
      fallback.append(codeEl)
      pre.replaceWith(fallback, noteOf(doc, '図を描けませんでした — mermaid の原文のまま入れています'))
    }
  }
}

function rewriteMath(root: HTMLElement): void {
  const doc = root.ownerDocument
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('div.math-display, span.math-inline'))) {
    const display = el.classList.contains('math-display')
    const tex = (el.textContent ?? '').trim()
    const { html } = renderMath(tex, display, 'mathml')
    const host = doc.createElement(display ? 'div' : 'span')
    if (display) host.className = 'export-math-display'
    // html は renderMath の中で sanitizeKatexHtml を通っている（最後に文書全体も sanitizeExportHtml を通る）
    if (html) host.innerHTML = html
    else {
      const code = doc.createElement('code')
      code.textContent = tex
      host.append(code)
    }
    el.replaceWith(host)
  }
}

/**
 * ```chart（decisions §60）。グラフは画面と同じ render/chart.ts の SVG を data: の <img>（mermaid と同じ。<style> も
 * スクリプトも持たない）、type: table は表の DOM（文字は textContent）にする。添付の CSV は書き出しの画面で選んだときだけ読む
 * （選ばなかった添付の中身を、グラフの形で持ち出さないため）。
 */
async function rewriteCharts(root: HTMLElement, counters: MediaCounters): Promise<void> {
  const doc = root.ownerDocument
  for (const pre of Array.from(root.querySelectorAll<HTMLElement>('pre.chart'))) {
    const code = pre.textContent ?? ''
    const { spec } = parseChartSpec(code)
    let text: string | null = spec.inline
    if (text === null && spec.data) {
      if (counters.only && !counters.only.has(spec.data.id)) {
        pre.replaceWith(noteOf(doc, `［グラフ: ${spec.title || spec.data.name} — データの添付を選ばなかったので入れていません］`))
        counters.skippedMedia += 1
        continue
      }
      try {
        text = await loadChartCsv(spec.data.url)
      } catch {
        pre.replaceWith(noteOf(doc, `［グラフ: ${spec.title || spec.data.name} — データを読めませんでした］`))
        continue
      }
    }
    if (text === null) {
      pre.replaceWith(noteOf(doc, '［グラフ: データがありません］'))
      continue
    }
    const { table } = parseCsv(text)
    const { model } = buildChartModel(spec, table)
    const figure = doc.createElement('figure')
    figure.className = 'export-figure'
    if (spec.type === 'table') {
      const tableEl = doc.createElement('table')
      const headRow = doc.createElement('tr')
      for (const name of table.header) {
        const th = doc.createElement('th')
        th.textContent = name
        headRow.append(th)
      }
      const thead = doc.createElement('thead')
      thead.append(headRow)
      const tbody = doc.createElement('tbody')
      for (const row of table.rows.slice(0, CHART_LIMITS.tableMaxRows)) {
        const tr = doc.createElement('tr')
        for (const cell of row) {
          const td = doc.createElement('td')
          td.textContent = cell
          tr.append(td)
        }
        tbody.append(tr)
      }
      tableEl.append(thead, tbody)
      figure.append(tableEl)
      const hidden = table.rows.length - CHART_LIMITS.tableMaxRows
      if (hidden > 0) figure.append(noteOf(doc, `ほか ${hidden} 行`))
    } else if (model.series.length > 0 && model.labels.length > 0) {
      const img = doc.createElement('img')
      img.src = svgDataUri(renderChartSvg(model).svg)
      img.alt = [spec.title, 'グラフ'].filter(Boolean).join(' ')
      figure.append(img)
    } else {
      pre.replaceWith(noteOf(doc, '［グラフ: 描ける数値がありません］'))
      continue
    }
    if (spec.title) {
      const caption = doc.createElement('figcaption')
      caption.textContent = spec.title
      figure.append(caption)
    }
    pre.replaceWith(figure)
  }
}

/**
 * ワイヤーフレームは画面と同じ部品（WireframeFigure）で一度組み、出来た DOM を写す。
 * 書き手の文字は部品の中で補間（文字）として入るだけなので、写しにも生のマークアップは入らない。
 * 見た目の CSS は部品の scoped（data-v-…）で当たるので、属性ごと写し、CSS は collectExportCss が拾う。
 */
async function rewriteWireframes(root: HTMLElement): Promise<void> {
  const placeholders = Array.from(root.querySelectorAll<HTMLElement>('pre.wireframe'))
  if (placeholders.length === 0) return
  const doc = root.ownerDocument
  for (const pre of placeholders) {
    const code = pre.textContent ?? ''
    const host = document.createElement('div')
    host.setAttribute('aria-hidden', 'true')
    host.style.cssText = 'position:fixed;left:-10000px;top:0;width:640px;'
    document.body.append(host)
    const app = createApp(WireframeFigure, { code, withCaption: false })
    try {
      app.mount(host)
      await nextTick()
      const body = host.querySelector<HTMLElement>('.wf-body.inline')
      if (!body) {
        pre.replaceWith(noteOf(doc, 'ワイヤーフレームを描けませんでした'))
        continue
      }
      const copy = doc.importNode(body, true) as HTMLElement
      for (const attr of ['role', 'tabindex', 'title']) copy.removeAttribute(attr)
      const figure = doc.createElement('figure')
      figure.className = 'export-figure'
      figure.append(copy)
      pre.replaceWith(figure)
    } finally {
      app.unmount()
      host.remove()
    }
  }
}

/**
 * 画面に読み込まれている CSS から、書き出しに要る規則だけを拾う（トークン・本文の組版・ワイヤーフレーム）。
 * 値を写して持たずに拾うのは、画面の見た目を変えたときに書き出しが置いていかれないようにするため。
 * 別の origin の CSS（読めない）と @font-face（CSP で読み込めない）は飛ばす。
 */
export function collectExportCss(): string {
  const out: string[] = []
  const seen = new Set<CSSStyleSheet>()
  const visit = (rules: CSSRuleList, sink: string[]) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSImportRule) {
        if (rule.styleSheet) visitSheet(rule.styleSheet)
      } else if (rule instanceof CSSStyleRule) {
        if (exportCssSelector(rule.selectorText)) sink.push(rule.cssText)
      } else if (rule instanceof CSSMediaRule) {
        const inner: string[] = []
        visit(rule.cssRules, inner)
        if (inner.length > 0) sink.push(`@media ${rule.conditionText} {\n${inner.join('\n')}\n}`)
      }
    }
  }
  const visitSheet = (sheet: CSSStyleSheet) => {
    if (seen.has(sheet)) return
    seen.add(sheet)
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      return
    }
    visit(rules, out)
  }
  for (const sheet of Array.from(document.styleSheets)) visitSheet(sheet)
  return out.join('\n')
}

/** 順番を保ったまま、同時に limit 件まで走らせる。 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await fn(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * 印刷（PDF に保存）。同じ HTML を画面に出ない iframe で開き、画像を読み終えてから print() を呼ぶ。
 * mermaid などはもう data: の画像になっているので、待つのは画像の decode だけ。
 * iframe は印刷の画面を閉じてから片付ける（閉じる前に消すと、印刷の下書きが空になるブラウザがある）。
 */
export function printHtml(html: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe')
    frame.setAttribute('aria-hidden', 'true')
    // 中の文書は script を持たないが、念のため動かせないようにする。allow-same-origin は親が画像の decode を待ち
    // print() を呼ぶため（無いと contentDocument に触れない）、allow-modals は sandbox の中で print() を許すため
    // （無いと Chrome は「sandboxed で allow-modals が無い」として print() を黙って無視する）
    frame.setAttribute('sandbox', 'allow-same-origin allow-modals')
    frame.tabIndex = -1
    // 大きさ 0 や visibility: hidden にすると、印刷が白紙になるブラウザがあるので、見えない位置に置く
    frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:600px;border:0;'
    let removed = false
    const cleanup = () => {
      if (removed) return
      removed = true
      setTimeout(() => frame.remove(), 1000)
    }
    frame.onload = async () => {
      const win = frame.contentWindow
      const doc = frame.contentDocument
      if (!win || !doc) {
        frame.remove()
        reject(new Error('印刷の準備ができませんでした'))
        return
      }
      await Promise.all(Array.from(doc.images).map((img) => img.decode().catch(() => undefined)))
      win.addEventListener('afterprint', cleanup, { once: true })
      win.focus()
      win.print()
      resolve()
      // afterprint が来ないブラウザ（スマホの一部）でも片付ける
      setTimeout(cleanup, 60_000)
    }
    frame.srcdoc = html
    document.body.append(frame)
  })
}

/** Blob をファイルとして保存させる。 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  // すぐ revoke すると、保存が始まる前に URL が消えるブラウザがある
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}
