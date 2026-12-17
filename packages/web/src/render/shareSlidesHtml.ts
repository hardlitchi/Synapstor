import { escapeHtml } from '@synapstor/markdown-core'

import { designStyleAttr, formatStamp, styleText } from './shareHtml'
import { EXPORT_TABLE_JS } from './tableExportScript'

/**
 * =============================================================================
 * 書き出すスライド HTML（1 ファイル）の組み立て — DOM を使わない部分
 * =============================================================================
 * shareHtml.ts と同じセキュリティ方針（docs/design/sharing.md §4）に従う:
 * - script はスライド操作用の 1 本（EXPORT_SLIDE_SCRIPT。後ろに表の並べ替え・絞り込み EXPORT_TABLE_JS を連結）だけ。CSP はその sha256 だけを許す。
 * - img / media / font は data: だけ。外部リソースの読み込みを禁止する。
 * - JS が動かない場所（メールのプレビュー等）でも全スライドが縦に並んで読めるよう、
 *   1 枚ずつ表示する制御は script が html.slide-js を付けたときだけ効かせる。
 */

export const EXPORT_SLIDE_SCRIPT = `(function () {
  var root = document.documentElement;
  var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
  if (!slides.length) return;
  root.classList.add('slide-js');

  var bar = document.querySelector('.deck-bar');
  var countEl = document.querySelector('.deck-count');
  var prevBtn = document.querySelector('[data-action="prev"]');
  var nextBtn = document.querySelector('[data-action="next"]');
  var tocBtn = document.querySelector('[data-action="toc"]');
  var overviewBtn = document.querySelector('[data-action="overview"]');
  var fsBtn = document.querySelector('[data-action="fullscreen"]');
  var toc = document.querySelector('.deck-toc');
  var tocItems = Array.prototype.slice.call(document.querySelectorAll('[data-goto]'));
  var index = 0;

  function show(next, keepOverview) {
    var media = document.querySelectorAll('video, audio');
    for (var m = 0; m < media.length; m++) { try { media[m].pause(); } catch (e) {} }
    index = Math.max(0, Math.min(slides.length - 1, next));
    if (!keepOverview) root.classList.remove('slide-overview');
    for (var i = 0; i < slides.length; i++) {
      slides[i].classList.toggle('is-active', i === index);
    }
    if (countEl) countEl.textContent = (index + 1) + ' / ' + slides.length;
    if (prevBtn) prevBtn.disabled = index === 0;
    if (nextBtn) nextBtn.disabled = index === slides.length - 1;
    for (var j = 0; j < tocItems.length; j++) {
      tocItems[j].classList.toggle('is-current', Number(tocItems[j].getAttribute('data-goto')) === index);
    }
    var active = slides[index];
    if (active && active.id && history.replaceState) {
      try { history.replaceState(null, '', '#' + active.id); } catch (e) {}
    }
    if (active && !root.classList.contains('slide-overview')) {
      active.scrollTop = 0;
    }
  }

  function jumpToHash(hash) {
    if (!hash || hash.charAt(0) !== '#') return false;
    var id = hash.slice(1);
    try { id = decodeURIComponent(id); } catch (e) {}
    var target = document.getElementById(id);
    if (!target) return false;
    var slide = target.classList && target.classList.contains('slide') ? target : target.closest('.slide');
    if (!slide) return false;
    var idx = slides.indexOf(slide);
    if (idx < 0) return false;
    show(idx, false);
    if (target !== slide && target.scrollIntoView) target.scrollIntoView();
    return true;
  }

  if (bar) bar.hidden = false;
  if (prevBtn) prevBtn.addEventListener('click', function () { show(index - 1); });
  if (nextBtn) nextBtn.addEventListener('click', function () { show(index + 1); });
  if (tocBtn && toc) {
    tocBtn.addEventListener('click', function () {
      toc.hidden = !toc.hidden;
      tocBtn.setAttribute('aria-expanded', String(!toc.hidden));
    });
  }
  if (overviewBtn) {
    overviewBtn.addEventListener('click', function () {
      var on = root.classList.toggle('slide-overview');
      overviewBtn.setAttribute('aria-pressed', String(on));
      if (on && slides[index] && slides[index].scrollIntoView) slides[index].scrollIntoView({ block: 'center' });
    });
  }
  if (fsBtn) {
    if (!document.fullscreenEnabled) fsBtn.hidden = true;
    fsBtn.addEventListener('click', function () {
      if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
      else root.requestFullscreen().catch(function () {});
    });
  }

  tocItems.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var n = Number(btn.getAttribute('data-goto'));
      if (!isNaN(n)) show(n, false);
      if (toc) {
        toc.hidden = true;
        if (tocBtn) tocBtn.setAttribute('aria-expanded', 'false');
      }
    });
  });

  document.addEventListener('click', function (ev) {
    var link = ev.target && ev.target.closest ? ev.target.closest('a[href^="#"]') : null;
    if (!link) return;
    var href = link.getAttribute('href');
    if (jumpToHash(href)) ev.preventDefault();
  });

  document.addEventListener('keydown', function (ev) {
    if (ev.target && /^(INPUT|TEXTAREA|SELECT|VIDEO|AUDIO)$/.test(ev.target.tagName)) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target && ev.target.closest && ev.target.closest('button')) return;
    if (ev.key === 'Escape') {
      if (toc && !toc.hidden) {
        toc.hidden = true;
        if (tocBtn) tocBtn.setAttribute('aria-expanded', 'false');
      } else if (root.classList.contains('slide-overview')) {
        root.classList.remove('slide-overview');
        if (overviewBtn) overviewBtn.setAttribute('aria-pressed', 'false');
      }
      return;
    }
    if (root.classList.contains('slide-overview')) return;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown' || ev.key === 'PageDown' || ev.key === ' ') {
      ev.preventDefault();
      show(index + 1);
    } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp' || ev.key === 'PageUp') {
      ev.preventDefault();
      show(index - 1);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      show(0);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      show(slides.length - 1);
    } else if (ev.key === 'f' || ev.key === 'F') {
      if (document.fullscreenEnabled) {
        ev.preventDefault();
        if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
        else root.requestFullscreen().catch(function () {});
      }
    } else if (ev.key === 'o' || ev.key === 'O') {
      ev.preventDefault();
      if (overviewBtn) overviewBtn.click();
    }
  });

  if (!jumpToHash(location.hash)) show(0);
})();`
  + '\n' + EXPORT_TABLE_JS

/** EXPORT_SLIDE_SCRIPT の sha256（base64）。shareSlidesHtml.test.ts で一致を検査する。 */
export const EXPORT_SLIDE_SCRIPT_HASH = 'sha256-/Ld24P3qzLegRPsDq+IC5DGHuVhXPiS/k7t1N+rAciM='

/** media-src は中に入れた動画・音声用（decisions §39。shareHtml.ts の EXPORT_CSP と同じ柵）。 */
export const EXPORT_SLIDE_CSP = `default-src 'none'; script-src '${EXPORT_SLIDE_SCRIPT_HASH}'; img-src data:; media-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'`

export interface ExportSlide {
  id: string
  title: string | null
  variant: 'cover' | 'section' | 'content'
  path?: string
  byline?: string
  tldr?: string
  html?: string
  /** そのノードに効くデザイン（decisions §42）。スライドでは色と書体だけを当てる（大きさ・行間は独自の組みを崩す）。 */
  design?: unknown
}

export interface ExportSlideDocumentInput {
  title: string
  exportedBy: string
  exportedAt: Date
  css: string
  slides: ExportSlide[]
}

export const EXPORT_SLIDE_CSS = `
html { background: var(--color-desk); }
body { margin: 0; color: var(--color-ink); font-family: var(--font-ui); }
.deck { display: flex; flex-direction: column; align-items: center; gap: var(--space-6); padding: var(--space-6) var(--space-4) var(--space-12); }
.slide {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(var(--size-slide), 100%);
  min-height: 540px;
  background: var(--design-paper, var(--color-paper));
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sheet);
  border-top: var(--border-band) solid var(--color-accent);
  padding: clamp(24px, 3.5vh, 56px) clamp(24px, 4.5vw, 88px);
  box-sizing: border-box;
  overflow-y: auto;
}
.slide--cover,
.slide--section {
  justify-content: center;
  border-bottom: var(--border-band) solid var(--color-accent);
}
.slide--cover .slide-title,
.slide--section .slide-title {
  font-size: clamp(32px, 20px + 2vw, 60px);
  line-height: var(--leading-display);
  margin: 0 0 clamp(12px, 1.5vh, 24px);
  overflow-wrap: anywhere;
}
.slide-path {
  margin: 0 0 var(--space-2);
  font-family: var(--font-mono);
  font-size: clamp(12px, 10px + 0.25vw, 15px);
  color: var(--color-muted);
  overflow-wrap: anywhere;
}
.slide-byline {
  margin: 0 0 clamp(16px, 2vh, 32px);
  font-size: clamp(12px, 10px + 0.25vw, 15px);
  color: var(--color-muted);
}
.slide-tldr {
  margin: 0;
  font-size: clamp(16.5px, 12px + 0.5vw, 24px);
  line-height: 1.55;
  color: var(--color-ink-2);
  border-left: var(--border-marker) solid var(--color-accent);
  padding-left: var(--space-4);
}
.slide-body {
  flex: 1;
}
.slide-body .prose {
  font-size: clamp(16.5px, 12px + 0.5vw, 24px);
  line-height: 1.55;
}
.slide-body .prose h2 {
  font-size: clamp(24px, 16px + 1vw, 36px);
  line-height: 1.25;
  margin: 1.1em 0 0.45em;
}
.slide-body .prose h3 {
  font-size: clamp(20px, 14px + 0.7vw, 28px);
  line-height: 1.3;
  margin: 0.9em 0 0.4em;
}
.slide-body .prose h4 {
  font-size: clamp(17px, 13px + 0.5vw, 23px);
  line-height: 1.35;
  margin: 0.8em 0 0.35em;
}
.slide-body .prose > :first-child { margin-top: 0; }
.slide-body .prose p,
.slide-body .prose ul,
.slide-body .prose ol { margin-bottom: 0.65em; }
.slide-body .prose li { margin: 0.25em 0; }
.slide-body .prose blockquote { margin: 0.75em 0; padding: 0.4em 0 0.4em 1em; }
.slide-body .prose pre { font-size: 0.85em; line-height: 1.5; margin: 0.75em 0; padding: 0.75em 1em; }
.slide-body .prose table { font-size: 0.9em; margin: 0.75em 0; }
.slide-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: clamp(16px, 2vh, 32px);
  padding-top: var(--space-3);
  border-top: var(--border-hairline) solid var(--color-rule);
  font-size: clamp(11px, 10px + 0.15vw, 14px);
  color: var(--color-muted);
  font-variant-numeric: tabular-nums;
}
.export-figure { margin: var(--space-4) 0; text-align: center; }
.export-figure img { max-width: 100%; max-height: 52vh; height: auto; }
.export-figure video { display: block; max-width: 100%; max-height: 52vh; margin: 0 auto; background: var(--color-ink); }
.export-figure audio { display: block; width: 100%; }
.export-figure details { margin-top: var(--space-2); text-align: left; font-size: var(--text-xs); }
.export-print-only { display: none; }
.export-figure figcaption { margin-top: var(--space-2); font-size: var(--text-2xs); color: var(--color-muted); }
.export-note { font-size: var(--text-xs); color: var(--color-muted); }
.export-outside { border-bottom: var(--border-hairline) dashed var(--color-rule-2); }
.export-math-display { display: block; margin: var(--space-4) 0; overflow-x: auto; }

/* JS 有効時: 1 枚ずつ中央に大きく表示（下の操作バー分だけ余白を空け、大画面でも枠いっぱいに広げる） */
html.slide-js body { height: 100dvh; overflow: hidden; display: flex; flex-direction: column; }
html.slide-js .deck { flex: 1; min-height: 0; justify-content: center; padding: var(--space-4) var(--space-4) var(--space-12); gap: 0; }
html.slide-js .slide { display: none; height: 100%; max-height: 100%; }
html.slide-js .slide.is-active { display: flex; }
html.slide-js:fullscreen .deck { padding: 0 0 var(--space-12); background: var(--color-scrim-strong); }
html.slide-js:fullscreen .slide { width: 100%; max-width: none; border-radius: 0; box-shadow: none; }

/* 一覧表示（o キー・一覧ボタン） */
html.slide-js.slide-overview body { height: auto; overflow: auto; display: block; }
html.slide-js.slide-overview .deck { justify-content: flex-start; gap: var(--space-6); padding-bottom: 72px; }
html.slide-js.slide-overview .slide { display: flex; height: auto; max-height: none; cursor: pointer; }
html.slide-js.slide-overview .slide.is-active { outline: var(--border-thick) solid var(--color-accent); }

.deck-bar {
  position: fixed;
  left: 50%;
  bottom: var(--space-4);
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-2xl);
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  box-shadow: var(--shadow-md);
  z-index: 10;
}
.deck-bar[hidden] { display: none; }
.deck-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: var(--weight-ui-label);
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-md);
  cursor: pointer;
}
.deck-btn:hover:not(:disabled) { background: var(--color-desk-3); }
.deck-btn:disabled { opacity: 0.4; cursor: default; }
.deck-btn[aria-pressed="true"] { background: var(--color-accent-l); color: var(--color-accent-d); }
.deck-count { font-size: var(--text-xs); color: var(--color-muted); font-variant-numeric: tabular-nums; padding: 0 var(--space-1); }

.deck-toc {
  position: fixed;
  left: 50%;
  bottom: 56px;
  transform: translateX(-50%);
  width: min(440px, calc(100vw - 32px));
  max-height: 60dvh;
  overflow-y: auto;
  background: var(--color-desk-2);
  border: var(--border-hairline) solid var(--color-rule-2);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  padding: var(--space-2);
  z-index: 11;
}
.deck-toc[hidden] { display: none; }
.deck-toc ol { margin: 0; padding: 0; list-style: none; }
.deck-toc button {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  width: 100%;
  text-align: left;
  border: 0;
  background: transparent;
  color: var(--color-ink);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  padding: var(--space-2);
  border-radius: var(--radius-md);
  cursor: pointer;
}
.deck-toc button:hover { background: var(--color-desk-3); }
.deck-toc button.is-current { background: var(--color-accent-l); color: var(--color-accent-d); font-weight: var(--weight-ui-strong); }
.deck-toc .toc-num { color: var(--color-muted); font-variant-numeric: tabular-nums; flex: none; }

@media (max-width: 720px) {
  .slide { padding: var(--space-6) var(--space-4); min-height: 360px; }
  html.slide-js .deck { padding: var(--space-2) var(--space-2) var(--space-12); }
  html.slide-js .slide { height: 100%; max-height: 100%; }
}

@media print {
  @page { size: landscape; margin: 10mm; }
  html, body { background: var(--color-print-paper) !important; color: var(--color-print-ink) !important; height: auto !important; overflow: visible !important; }
  .deck { display: block !important; padding: 0 !important; }
  .slide {
    display: flex !important;
    width: 100% !important;
    min-height: 175mm !important;
    height: auto !important;
    max-height: none !important;
    margin: 0 0 8mm !important;
    box-shadow: none !important;
    border-radius: 0 !important;
    background: var(--color-print-paper) !important;
    break-after: page;
    page-break-after: always;
  }
  .slide:last-of-type { break-after: auto; page-break-after: auto; }
  .deck-bar, .deck-toc { display: none !important; }
  /* 紙では再生できないので、操作の枠を隠して名前の文字にする */
  .export-figure video, .export-figure audio, .export-figure details { display: none !important; }
  .export-print-only { display: block !important; }
}
`

export function buildSlideExportDocument(input: ExportSlideDocumentInput): string {
  const total = input.slides.length
  const meta = [
    input.exportedBy.trim() ? `送り手 ${escapeHtml(input.exportedBy.trim())}` : '',
    `${escapeHtml(formatStamp(input.exportedAt))} に書き出し`,
  ]
    .filter(Boolean)
    .join(' · ')

  const slidesHtml = input.slides
    .map((slide, index) => {
      const pageNum = `${index + 1} / ${total}`
      if (slide.variant === 'cover' || slide.variant === 'section') {
        const heading = slide.title ?? slide.path ?? input.title
        const sub = slide.variant === 'cover' ? [slide.byline, meta].filter(Boolean).join(' · ') : slide.byline ?? ''
        return [
          `<section class="slide slide--${slide.variant}" id="${escapeHtml(slide.id)}">`,
          slide.path ? `<p class="slide-path">${escapeHtml(slide.path)}</p>` : '',
          `<h1 class="display slide-title">${escapeHtml(heading)}</h1>`,
          sub ? `<p class="slide-byline">${sub}</p>` : '',
          slide.tldr ? `<p class="slide-tldr">${escapeHtml(slide.tldr)}</p>` : '',
          `<footer class="slide-foot"><span>${escapeHtml(input.title)}</span><span>${pageNum}</span></footer>`,
          '</section>',
        ].join('')
      }
      const style = designStyleAttr(slide.design, { slide: true })
      return [
        `<section class="slide slide--content" id="${escapeHtml(slide.id)}"${style}>`,
        `<div class="slide-body prose"${style}>${slide.html ?? ''}</div>`,
        `<footer class="slide-foot"><span>${escapeHtml(slide.path ?? input.title)}</span><span>${pageNum}</span></footer>`,
        '</section>',
      ].join('')
    })
    .join('\n')

  const tocHtml = input.slides
    .map((slide, index) => {
      const label = slide.title ?? slide.path ?? `スライド ${index + 1}`
      return `<li><button type="button" data-goto="${index}"><span class="toc-num">${index + 1}</span><span>${escapeHtml(label)}</span></button></li>`
    })
    .join('')

  return [
    '<!doctype html>',
    '<html lang="ja">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(EXPORT_SLIDE_CSP)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="generator" content="Synapstor">',
    `<title>${escapeHtml(input.title)} — スライド</title>`,
    `<style>${styleText(input.css)}\n${EXPORT_SLIDE_CSS}</style>`,
    '</head>',
    '<body>',
    `<main class="deck">${slidesHtml}</main>`,
    `<nav class="deck-toc" aria-label="スライド一覧" hidden><ol>${tocHtml}</ol></nav>`,
    '<div class="deck-bar" role="toolbar" aria-label="スライド操作" hidden>',
    '<button type="button" class="deck-btn" data-action="prev">前へ</button>',
    '<span class="deck-count" aria-live="polite"></span>',
    '<button type="button" class="deck-btn" data-action="next">次へ</button>',
    '<button type="button" class="deck-btn" data-action="toc" aria-expanded="false">目次</button>',
    '<button type="button" class="deck-btn" data-action="overview" aria-pressed="false">一覧</button>',
    '<button type="button" class="deck-btn" data-action="fullscreen">全画面</button>',
    '</div>',
    `<script>${EXPORT_SLIDE_SCRIPT}</script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')
}
