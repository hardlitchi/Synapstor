import { escapeHtml } from '@synapstor/markdown-core'

import { designStyleText } from './design'
import { EXPORT_TABLE_JS } from './tableExportScript'

/**
 * =============================================================================
 * 書き出す HTML（1 ファイル）の組み立て — DOM を使わない部分（docs/design/sharing.md §4）
 * =============================================================================
 * 本文の描画（markdown-core → DOMPurify、図・数式・添付の差し替え）は share/exportHtml.ts が
 * ブラウザの DOM で行い、ここは「文書の外枠」と「リンクの行き先の決めかた」だけを持つ。
 *
 * 書き出した HTML は送り手の手を離れ、どこで開かれるか分からない。そこで:
 * - script は本文の幅を変えるつまみの 1 本（EXPORT_SCRIPT。後ろに表の並べ替え・絞り込み EXPORT_TABLE_JS を連結、decisions §41）だけ。CSP はその本文の sha256 だけを許すので、
 *   sanitize をすり抜けたものがあっても動かない。CSP の meta で、外への読み込み（画像・書体・CSS）も止める。
 *   開いた人の IP が外へ漏れないように、外部の画像はリンクの文字にする（埋め込みは data: だけ）。
 * - ノードへのリンクは、この文書の中にあるものだけを文書内のアンカーにし、外のものは文字にする
 *   （`/n/<id>` は受け手の手元では別のノードか、何も無い）。
 */

/**
 * 本文の幅を左右の余白のドラッグで変えるつまみ（アプリの PaneResizer と同じ作法）。外部の読み込みはしない。
 *
 * - つまみは最初 hidden で置き、この script が動いたときだけ見せる。script の止まる場所（メールの
 *   プレビュー、sandbox の iframe、印刷）では、動かないつまみを見せない。
 * - 中央寄せなので、つまみの移動量の 2 倍が幅の変化になる（左のつまみは左へ動かすと広がる）。
 * - ← → で 16px、Shift で 64px、Home / End で端、ダブルクリック / Enter で既定の幅に戻す。
 * - 幅は localStorage に控える。file:// では使えないブラウザがあるので、失敗しても黙って続ける。
 *
 * 1 文字でも変えると CSP の hash（EXPORT_SCRIPT_HASH）が合わなくなり、script が止まる。
 * shareHtml.test.ts が hash を計算し直して照合するので、変えたらテストの示す値に直す。
 */
export const EXPORT_SCRIPT = `(function () {
  var root = document.documentElement;
  var main = document.querySelector('.export');
  if (!main) return;
  var KEY = 'synapstor-export-width';
  var MIN = 360;
  var handles = main.querySelectorAll('.export-resizer');
  var width = null;
  function max() { return Math.max(MIN, root.clientWidth); }
  function clamp(w) { return Math.round(Math.min(max(), Math.max(MIN, w))); }
  function apply(w, save) {
    width = w;
    if (w === null) root.style.removeProperty('--export-w');
    else root.style.setProperty('--export-w', w + 'px');
    for (var i = 0; i < handles.length; i++) handles[i].setAttribute('aria-valuenow', String(w === null ? main.offsetWidth : w));
    if (!save) return;
    try { if (w === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, String(w)); } catch (e) {}
  }
  try {
    var saved = Number(localStorage.getItem(KEY));
    if (saved > 0) apply(clamp(saved), false);
  } catch (e) {}
  Array.prototype.forEach.call(handles, function (handle) {
    var dir = handle.getAttribute('data-side') === 'left' ? -1 : 1;
    var startX = 0, startW = 0, dragging = false;
    handle.hidden = false;
    handle.setAttribute('aria-valuemin', String(MIN));
    handle.setAttribute('aria-valuemax', String(max()));
    handle.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      handle.setPointerCapture(ev.pointerId);
      startX = ev.clientX;
      startW = clamp(main.offsetWidth);
      dragging = true;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    });
    handle.addEventListener('pointermove', function (ev) {
      if (dragging) apply(clamp(startW + (ev.clientX - startX) * dir * 2), true);
    });
    function stop() {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    }
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
    handle.addEventListener('lostpointercapture', stop);
    handle.addEventListener('dblclick', function () { apply(null, true); });
    handle.addEventListener('keydown', function (ev) {
      var step = ev.shiftKey ? 64 : 16;
      var now = clamp(width === null ? main.offsetWidth : width);
      var next;
      if (ev.key === 'Enter') { ev.preventDefault(); apply(null, true); return; }
      if (ev.key === 'ArrowRight') next = now + step * dir;
      else if (ev.key === 'ArrowLeft') next = now - step * dir;
      else if (ev.key === 'Home') next = MIN;
      else if (ev.key === 'End') next = max();
      else return;
      ev.preventDefault();
      apply(clamp(next), true);
    });
  });
})();`
  + '\n' + EXPORT_TABLE_JS

/** EXPORT_SCRIPT の sha256（base64）。CSP の script-src に入れる。shareHtml.test.ts が計算し直して照合する。 */
export const EXPORT_SCRIPT_HASH = 'sha256-ecWCEaLwcbhYFpe15hPy714vh/WwjzZdNnAuGFNwFQU='

/**
 * §4 の CSP。img・media・font は data: だけ、style は文書の中の <style> と属性だけ、
 * script は EXPORT_SCRIPT と一字一句同じものだけ（'unsafe-inline' にしないので、本文に紛れた script は動かない）。
 * media-src は動画・音声を中に入れたとき用（decisions §39）。blob: や 'self' は足さない（開いた場所の資源を読ませない）。
 */
export const EXPORT_CSP = `default-src 'none'; script-src '${EXPORT_SCRIPT_HASH}'; img-src data:; media-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'`

/** 添付の画像を data: で埋め込む上限（1 枚。§4）。超えたらリンクの文字だけにする。 */
export const EMBED_IMAGE_MAX_BYTES = 10 * 1024 * 1024
/**
 * 1 つの文書に埋め込む画像の合計の上限（§4）。1 枚 10MB でも枚数が多いと、base64 で膨らんだ文字列を
 * ブラウザのメモリに何百 MB も持つことになり、タブが落ちる。超えた後の画像は名前の文字だけにする。
 */
export const EMBED_IMAGES_TOTAL_MAX_BYTES = 100 * 1024 * 1024

/**
 * 動画・音声を中に入れる上限（1 本。decisions §39）。base64 で 4/3 倍になり、組み立てる間はブラウザのメモリに
 * 何倍も載るので、画像（10MB）より大きく、アップロードの上限（50MB）より小さくする。合計は画像と同じ枠を分け合う。
 */
export const EMBED_MEDIA_MAX_BYTES = 25 * 1024 * 1024

/**
 * 中に入れてよい動画・音声の mime（サーバーが中身から決めたもの）。MOV（video/quicktime）は再生できない
 * ブラウザが多いので入れない（画面でも「ダウンロードしてください」と出している）。
 */
export function embeddableMediaMime(kind: 'video' | 'audio', mime: string): boolean {
  if (kind === 'video') return /^video\/(?:mp4|webm)$/i.test(mime)
  return /^audio\/(?:mpeg|mp4|ogg|wav|x-wav|flac|x-flac|webm|aac)$/i.test(mime)
}

/**
 * 書き出す文書の <video> / <audio> の src に残してよい値か。タグに合う種類の data: だけ（sanitizeExportHtml が使う）。
 * data:text/html などを動画の顔で残さないよう、mime まで照合する。
 */
export function exportMediaSrcAllowed(tag: 'video' | 'audio', src: string): boolean {
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,[a-z0-9+/=]*$/i.exec(src.trim())
  return match !== null && embeddableMediaMime(tag, match[1] ?? '')
}

/** 見積もりに使う添付の形（書き出しの下見の 1 行。mime は下見に無いので種類と大きさだけで数える）。 */
export interface PlannedFile {
  id: string
  kind: 'image' | 'video' | 'audio' | 'pdf' | 'download'
  size: number
}

/**
 * 書き出しの画面で「何が中に入り、何が名前だけになるか」を、組み立て（share/exportHtml.ts）と同じ上限で数える。
 * 組み立ては本文に出てくる順に数えるので、ここも渡された順（下見の並び）で数える。mime は見ないので、
 * 入れられない形式（MOV など）もここでは入る側に数えてしまう（見積もりは大きめに出る）。
 */
export function planEmbedding(files: readonly PlannedFile[], media: 'embed' | 'names' | 'print'): { bytes: number; embedded: string[]; left: string[] } {
  let bytes = 0
  const embedded: string[] = []
  const left: string[] = []
  for (const file of files) {
    const isMedia = file.kind === 'video' || file.kind === 'audio'
    if (file.kind !== 'image' && !(isMedia && media === 'embed')) continue
    const max = isMedia ? EMBED_MEDIA_MAX_BYTES : EMBED_IMAGE_MAX_BYTES
    if (file.size > max || bytes + file.size > EMBED_IMAGES_TOTAL_MAX_BYTES) {
      left.push(file.id)
      continue
    }
    bytes += file.size
    embedded.push(file.id)
  }
  return { bytes, embedded, left }
}

/** 中に入れた添付の大きさから、できあがりの HTML の大きさを見積もる（base64 で 4/3 倍。本文と外枠のぶんを少し足す）。 */
export function estimateExportBytes(embeddedBytes: number, nodeCount: number): number {
  return Math.ceil((embeddedBytes * 4) / 3) + 64 * 1024 + nodeCount * 16 * 1024
}

/**
 * 書き出す文書の src に残してよい値か。埋め込みは data: だけ（§4）。CSP（img-src data:）と二重の柵で、
 * 差し替えの漏れ（相対パスの添付や外部の URL が残る）があっても、開いた人の手元で外へ読みに行かないように。
 */
export function exportSrcAllowed(src: string): boolean {
  return /^data:/i.test(src.trim())
}

/** 文書の中の 1 ノード。html は描画と sanitize を済ませたもの（id は anchor で前置き済み）。 */
export interface ExportSection {
  anchor: string
  id: string
  path: string
  title: string | null
  kind: string
  kindLabel: string
  status: string
  statusLabel: string | null
  rev: number
  tldr: string
  html: string
  /**
   * そのノードに効くデザイン（default とタグを重ねたもの、decisions §42）。省けば標準の見た目。
   * 属性に入れる直前に designStyleAttr が検査し直すので、ここは検査前の値でもよい。
   */
  design?: unknown
}

/**
 * デザインを節の style 属性にする（先頭の空白込み。出すものが無ければ空文字）。
 * designToCssVars で検査し直した値を、さらに文字の集合で確かめてから escape する（render/design.ts の designStyleText）。
 * <style> もセレクタも足さないので、CSP（style-src 'unsafe-inline'）は変えずに済む。
 */
export function designStyleAttr(design: unknown, options: { slide?: boolean } = {}): string {
  const text = designStyleText(design, options)
  return text === '' ? '' : ` style="${escapeHtml(text)}"`
}

export interface ExportDocumentInput {
  title: string
  /** 送り手がその場で書いた表示名。空なら出さない。 */
  exportedBy: string
  exportedAt: Date
  /** 画面から拾った CSS（トークン・本文の組版・図）と、書き出し用の CSS。 */
  css: string
  sections: ExportSection[]
}

/** ノードの節の id。ULID ではなく連番にするのは、送り手の id を受け手の文書に残す理由が無いため。 */
export function sectionAnchor(index: number): string {
  return `n${index + 1}`
}

/** 節の中の要素の id（見出し・脚注）を、節ごとに前置きする。複数のノードで同じ見出しの名前が重なるため。 */
export function scopedId(anchor: string, id: string): string {
  return `${anchor}-${id}`
}

export type ExportHref =
  /** そのまま残す（外のサイト・mailto・tel）。 */
  | { type: 'keep'; href: string }
  /** 文書の中のアンカーに付け替える。 */
  | { type: 'anchor'; href: string }
  /** リンクを外して文字だけにする。outside は範囲の外のノード（警告の数に入る）。 */
  | { type: 'text'; outside: boolean }
  /** 添付（/files/<id>/…）。呼び手が名前の文字にする。 */
  | { type: 'file' }

/**
 * 描画済みの本文の <a href> を、書き出した文書の中でどう扱うか。
 * href は renderMarkdown が組んだもの（ノードは `/n/<id>#<anchor>`、まだ無いノードは `#missing:/path`）。
 */
export function exportHref(href: string, context: { selfAnchor: string; anchorOf(nodeId: string): string | null }): ExportHref {
  const node = /^\/n\/([^/#?]+)(?:#(.*))?$/.exec(href)
  if (node) {
    const id = safeDecode(node[1] ?? '')
    const anchor = context.anchorOf(id)
    if (!anchor) return { type: 'text', outside: true }
    const fragment = node[2] ? safeDecode(node[2]) : ''
    return { type: 'anchor', href: `#${fragment ? scopedId(anchor, fragment) : anchor}` }
  }
  if (href.startsWith('#missing:')) return { type: 'text', outside: true }
  if (href.startsWith('#')) {
    const fragment = safeDecode(href.slice(1))
    return fragment ? { type: 'anchor', href: `#${scopedId(context.selfAnchor, fragment)}` } : { type: 'text', outside: false }
  }
  if (/^\/files\/[^/]+/.test(href)) return { type: 'file' }
  if (/^(?:https?:|mailto:|tel:)/i.test(href)) return { type: 'keep', href }
  // /api/… や相対のパス。受け手の手元では意味を持たない
  return { type: 'text', outside: false }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** UTF-8 の文字列 → base64（btoa は Latin-1 しか受けないので、バイト列にしてから）。 */
export function utf8ToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text))
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return btoa(binary)
}

/**
 * mermaid の SVG を <img> の data: にする。SVG を文書に直に置くと、SVG の中の <style> が文書全体に効き、
 * 図ごとの id（矢印の marker）が文書の中で重なるため（§4）。img の中の SVG はスクリプトも外への読み込みも動かない。
 */
export function svgDataUri(svg: string): string {
  return `data:image/svg+xml;base64,${utf8ToBase64(svg)}`
}

/** 埋め込んでよい画像の mime（サーバーが中身から決めたもの）。それ以外は data: にしない。 */
export function embeddableImageMime(mime: string): boolean {
  return /^image\/(?:png|jpeg|gif|webp|avif|svg\+xml)$/i.test(mime)
}

/**
 * 画面の CSS から書き出しに持っていく規則か。トークン（:root）、本文の組版（.prose）、
 * ワイヤーフレーム（.wf-）、見出しの書体（.display）だけ。画面の枠（ヘッダー・ボタン）は持っていかない。
 */
export function exportCssSelector(selector: string): boolean {
  return /(^|[\s,]):root\b|\.prose\b|\.wf-|\.display\b/.test(selector)
}

/** <style> の中に置く CSS。`</style` が中に現れると文書がそこで切れるので崩しておく。 */
export function styleText(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1')
}

/** 書き出し用の CSS（印刷・目次・節の頭）。値はトークン経由（tokens.css を一緒に持っていく）。 */
export const EXPORT_CSS = `
html { background: var(--color-desk); }
body { margin: 0; color: var(--color-ink); font-family: var(--font-ui); }
.export { position: relative; max-width: var(--export-w, var(--size-page-sm)); margin: 0 auto; padding: var(--space-6) var(--space-4) var(--space-12); }
/* 本文の幅のつまみ（EXPORT_SCRIPT）。当たり判定は線より広く、中心を .export の左右の端に合わせる */
.export-resizer { position: absolute; top: 0; bottom: 0; z-index: 1; width: 9px; cursor: col-resize; touch-action: none; outline: none; }
.export-resizer[data-side="left"] { left: 0; transform: translateX(-50%); }
.export-resizer[data-side="right"] { right: 0; transform: translateX(50%); }
.export-resizer::after { content: ''; position: absolute; top: 0; bottom: 0; left: calc(50% - var(--size-rule-thick) / 2); width: var(--size-rule-thick); background: transparent; transition: background-color var(--dur-2); }
.export-resizer:hover::after, .export-resizer:active::after, .export-resizer:focus-visible::after { background: var(--color-accent); }
@media (pointer: coarse) { .export-resizer { width: 17px; } }
.export-head { margin-bottom: var(--space-6); }
.export-title { margin: 0 0 var(--space-2); font-size: var(--doc-title); line-height: var(--leading-display); overflow-wrap: anywhere; }
.export-meta { margin: 0; font-size: var(--text-xs); color: var(--color-muted); }
.export-toc { margin: 0 0 var(--space-8); padding: var(--space-4); border: var(--border-hairline) solid var(--color-rule-2); border-radius: var(--radius-md); background: var(--color-desk-2); }
.export-toc h2 { margin: 0 0 var(--space-2); font-size: var(--text-sm); }
.export-toc ol { margin: 0; padding-left: var(--space-6); font-size: var(--text-sm); }
.export-toc li { margin: var(--space-1) 0; }
/* 目次は .prose の外なので、本文のリンクの書式（金の下線）をここでも当てる。当てないとブラウザ既定の青になる */
.export-toc a { color: var(--color-ink); text-decoration: none; border-bottom: var(--border-hairline) solid var(--color-accent); }
.export-toc .toc-path { display: block; font-family: var(--font-mono); font-size: var(--text-2xs); color: var(--color-muted); overflow-wrap: anywhere; }
.export-node { background: var(--design-paper, var(--color-paper)); padding: var(--space-8) var(--space-6); margin-bottom: var(--space-6); border-radius: var(--radius-md); box-shadow: var(--shadow-sheet); }
.node-head { margin-bottom: var(--space-6); }
.node-path { margin: 0 0 var(--space-1); font-family: var(--font-mono); font-size: var(--text-xs); color: var(--color-muted); overflow-wrap: anywhere; }
.node-title { margin: 0 0 var(--space-2); font-size: var(--doc-title); line-height: var(--leading-display); overflow-wrap: anywhere; }
.node-byline { margin: 0 0 var(--space-2); font-size: var(--text-xs); color: var(--color-muted); }
.node-tldr { margin: 0; font-size: var(--text-sm); color: var(--color-ink-2); }
.export-figure { margin: var(--space-4) 0; text-align: center; }
.export-figure img { max-width: 100%; height: auto; }
.export-figure figcaption { margin-top: var(--space-2); font-size: var(--text-2xs); color: var(--color-muted); }
.export-note { font-size: var(--text-xs); color: var(--color-muted); }
.export-outside { border-bottom: var(--border-hairline) dashed var(--color-rule-2); }
.export-math-display { display: block; margin: var(--space-4) 0; overflow-x: auto; }
.export-figure video { display: block; max-width: 100%; max-height: 70vh; margin: 0 auto; background: var(--color-ink); }
.export-figure audio { display: block; width: 100%; }
.export-figure details { margin-top: var(--space-2); text-align: left; font-size: var(--text-xs); }
.export-print-only { display: none; }
@media (max-width: 720px) {
  /* 狭い画面は本文が画面いっぱいなので、変える余白が無い。保存した幅も効かせない */
  .export { max-width: none; padding: var(--space-4) 0 var(--space-10); }
  .export-head, .export-toc { margin-left: var(--space-4); margin-right: var(--space-4); }
  .export-node { padding: var(--space-6) var(--space-4); border-radius: 0; box-shadow: none; }
  .export-resizer { display: none; }
}
@media print {
  html, body { background: var(--color-print-paper); color: var(--color-print-ink); }
  .export { max-width: none; padding: 0; }
  .export-resizer { display: none; }
  .export-toc { background: none; border-color: var(--color-print-rule); break-after: page; }
  .export-node { box-shadow: none; padding: 0; margin: 0; background: none; break-before: page; }
  .export-node:first-of-type { break-before: auto; }
  .prose pre, .prose table, .export-figure { break-inside: avoid; }
  /* 紙では再生できないので、操作の枠を隠して名前の文字にする */
  .export-figure video, .export-figure audio { display: none; }
  .export-figure details { display: none; }
  .export-print-only { display: block; }
  .prose a, .export-toc a { color: inherit; }
}
`

/** 文書の全体。sections の html は呼び手が sanitize 済み。ここで組む文字は全部 escapeHtml を通す。 */
export function buildExportDocument(input: ExportDocumentInput): string {
  const meta = [
    input.exportedBy.trim() ? `送り手 ${escapeHtml(input.exportedBy.trim())}` : '',
    `${escapeHtml(formatStamp(input.exportedAt))} に書き出し`,
    `${input.sections.length} 件`,
  ]
    .filter(Boolean)
    .join(' · ')

  const toc =
    input.sections.length > 1
      ? `<nav class="export-toc" aria-label="目次"><h2>目次</h2><ol>${input.sections
          .map(
            (section) =>
              `<li><a href="#${escapeHtml(section.anchor)}">${escapeHtml(section.title ?? section.path)}</a><span class="toc-path">${escapeHtml(section.path)}</span></li>`,
          )
          .join('')}</ol></nav>`
      : ''

  const sections = input.sections
    .map((section) => {
      const byline = [section.kindLabel, section.statusLabel, `r${section.rev}`].filter(Boolean).map((part) => escapeHtml(part)).join(' · ')
      // 紙の色は節の台紙（.export-node）にも効かせたいので、同じ変数を節と .prose の両方に置く
      const style = designStyleAttr(section.design)
      return [
        `<article class="export-node" id="${escapeHtml(section.anchor)}"${style}>`,
        '<header class="node-head">',
        `<p class="node-path">${escapeHtml(section.path)}</p>`,
        `<h1 class="display node-title">${escapeHtml(section.title ?? section.path)}</h1>`,
        `<p class="node-byline">${byline}</p>`,
        section.tldr ? `<p class="node-tldr">${escapeHtml(section.tldr)}</p>` : '',
        '</header>',
        `<div class="prose"${style}>${section.html}</div>`,
        '</article>',
      ].join('')
    })
    .join('\n')

  return [
    '<!doctype html>',
    '<html lang="ja">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(EXPORT_CSP)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="generator" content="Synapstor">',
    `<title>${escapeHtml(input.title)}</title>`,
    `<style>${styleText(input.css)}\n${EXPORT_CSS}</style>`,
    '</head>',
    '<body>',
    '<main class="export">',
    // hidden は EXPORT_SCRIPT が外す（script の動かない場所では出さない）
    ...(['left', 'right'] as const).map(
      (side) =>
        `<div class="export-resizer" data-side="${side}" role="separator" aria-orientation="vertical" tabindex="0" aria-label="本文の幅" title="本文の幅（ドラッグで変更・ダブルクリックで元に戻す）" hidden></div>`,
    ),
    // 1 件のときは節の見出しが表題になるので、文書の表題を重ねて出さない
    input.sections.length > 1
      ? `<header class="export-head"><h1 class="display export-title">${escapeHtml(input.title)}</h1><p class="export-meta">${meta}</p></header>`
      : `<header class="export-head"><p class="export-meta">${meta}</p></header>`,
    toc,
    sections,
    '</main>',
    `<script>${EXPORT_SCRIPT}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

/** 書き出した時刻（見出しの下に出す）。受け手の地域に依らないよう、送り手の時計で年月日と時分だけ。 */
export function formatStamp(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}
