// 書き出す HTML の外枠とリンクの行き先（docs/design/sharing.md §4）。DOM の要らない部分だけ。
import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { buildExportDocument, designStyleAttr, EMBED_MEDIA_MAX_BYTES, embeddableMediaMime, estimateExportBytes, exportMediaSrcAllowed, planEmbedding, EMBED_IMAGE_MAX_BYTES, EXPORT_SCRIPT, EXPORT_SCRIPT_HASH, EMBED_IMAGES_TOTAL_MAX_BYTES, EXPORT_CSP, exportCssSelector, exportSrcAllowed, exportHref, scopedId, sectionAnchor, styleText, svgDataUri, utf8ToBase64, type ExportSection } from './shareHtml'

const A = '01JAAAAAAAAAAAAAAAAAAAAAAA'
const B = '01JBBBBBBBBBBBBBBBBBBBBBBB'

const context = { selfAnchor: 'n1', anchorOf: (id: string) => (id === A ? 'n1' : null) }

describe('exportHref', () => {
  it('文書の中のノードはアンカーに、見出しは節で前置きした id に', () => {
    expect(exportHref(`/n/${A}`, context)).toEqual({ type: 'anchor', href: '#n1' })
    expect(exportHref(`/n/${A}#${encodeURIComponent('見出し')}`, context)).toEqual({ type: 'anchor', href: '#n1-見出し' })
  })

  it('範囲の外のノード・まだ無いノードは文字にして数える', () => {
    expect(exportHref(`/n/${B}`, context)).toEqual({ type: 'text', outside: true })
    expect(exportHref('#missing:/x/y', context)).toEqual({ type: 'text', outside: true })
  })

  it('同じ節の中のアンカー（脚注）は節で前置きする', () => {
    expect(exportHref('#fn-1', context)).toEqual({ type: 'anchor', href: '#n1-fn-1' })
  })

  it('外のサイトは残し、/api や相対のパスは文字に、添付は呼び手に任せる', () => {
    expect(exportHref('https://example.com/a', context)).toEqual({ type: 'keep', href: 'https://example.com/a' })
    expect(exportHref('mailto:a@example.com', context).type).toBe('keep')
    expect(exportHref('/api/nodes', context)).toEqual({ type: 'text', outside: false })
    expect(exportHref(`/files/${A}/a.png`, context)).toEqual({ type: 'file' })
  })
})

describe('buildExportDocument', () => {
  const section = (index: number, overrides: Partial<ExportSection> = {}): ExportSection => ({
    anchor: sectionAnchor(index),
    id: A,
    path: `/a/${index}`,
    title: `表題 ${index}`,
    kind: 'spec',
    kindLabel: '仕様',
    status: 'active',
    statusLabel: null,
    rev: 3,
    tldr: '要約',
    html: '<p>本文</p>',
    ...overrides,
  })

  it('script は幅のつまみの 1 本だけで、CSP の meta を先頭近くに置く', () => {
    const html = buildExportDocument({ title: 't', exportedBy: 'たろー', exportedAt: new Date(2026, 10, 12, 9, 5), css: '', sections: [section(0)] })
    expect(html.match(/<script/gi)).toHaveLength(1)
    expect(html).toContain(`<script>${EXPORT_SCRIPT}</script>`)
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${EXPORT_CSP.replace(/'/g, '&#39;')}">`)
    expect(html).toContain('送り手 たろー · 2026-11-12 09:05 に書き出し · 1 件')
    // 1 件なら目次は出さない
    expect(html).not.toContain('<nav class="export-toc"')
  })

  it('CSP は EXPORT_SCRIPT の hash だけを許す（script を変えたら hash も直す）', () => {
    const hash = `sha256-${createHash('sha256').update(EXPORT_SCRIPT, 'utf8').digest('base64')}`
    expect(EXPORT_SCRIPT_HASH).toBe(hash)
    expect(EXPORT_CSP).toContain(`script-src '${hash}';`)
    expect(EXPORT_CSP).not.toMatch(/script-src[^;]*unsafe/)
    // 文字列の中で </script や ${ が混ざると、文書が切れる・template literal が値を差し込む
    expect(EXPORT_SCRIPT).not.toMatch(/<\/script/i)
  })

  it('幅のつまみは左右に 1 本ずつ、最初は hidden', () => {
    const html = buildExportDocument({ title: 't', exportedBy: '', exportedAt: new Date(), css: '', sections: [section(0)] })
    const handles = html.match(/<div class="export-resizer"[^>]*>/g) ?? []
    expect(handles).toHaveLength(2)
    expect(handles[0]).toContain('data-side="left"')
    expect(handles[1]).toContain('data-side="right"')
    for (const handle of handles) expect(handle).toMatch(/ hidden>$/)
  })

  it('複数なら目次とアンカーを出し、表題・パス・送り手名はエスケープする', () => {
    const html = buildExportDocument({
      title: '<b>t</b>',
      exportedBy: '<img src=x>',
      exportedAt: new Date(),
      css: '',
      sections: [section(0), section(1, { title: '<script>alert(1)</script>' })],
    })
    expect(html).toContain('<a href="#n1">表題 0</a>')
    expect(html).toContain('<article class="export-node" id="n2">')
    expect(html).not.toContain('<script>alert(1)')
    expect(html).not.toContain('<img src=x>')
    expect(html).toContain('&lt;b&gt;t&lt;/b&gt;')
  })

  it('CSS の中の </style は崩す', () => {
    expect(styleText('a{} </style><script>')).toBe('a{} <\\/style><script>')
    const html = buildExportDocument({ title: 't', exportedBy: '', exportedAt: new Date(), css: '.x{} </style><script>x</script>', sections: [section(0)] })
    expect(html.match(/<\/style>/g)).toHaveLength(1)
  })
})

describe('部品', () => {
  it('節の id を前置きする', () => {
    expect(scopedId('n3', 'intro')).toBe('n3-intro')
  })

  it('SVG と日本語を base64 の data: にする', () => {
    expect(utf8ToBase64('図')).toBe(Buffer.from('図').toString('base64'))
    expect(svgDataUri('<svg/>')).toBe(`data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`)
  })

  it('持っていく CSS はトークン・本文・ワイヤーフレームだけ', () => {
    expect(exportCssSelector(':root')).toBe(true)
    expect(exportCssSelector('.prose h2, .prose h3')).toBe(true)
    expect(exportCssSelector('.wf-body[data-v-1] .wf-screen')).toBe(true)
    expect(exportCssSelector('.btn-primary')).toBe(false)
    expect(exportCssSelector('.app-header')).toBe(false)
  })
})

describe('exportSrcAllowed / 埋め込みの上限', () => {
  it('src は data: だけ。相対・外部・file: は残さない', () => {
    expect(exportSrcAllowed('data:image/png;base64,AAAA')).toBe(true)
    expect(exportSrcAllowed(' DATA:image/svg+xml,<svg/>')).toBe(true)
    expect(exportSrcAllowed('/files/01JAAAAAAAAAAAAAAAAAAAAAAA/a.png')).toBe(false)
    expect(exportSrcAllowed('https://example.com/a.png')).toBe(false)
    expect(exportSrcAllowed('//example.com/a.png')).toBe(false)
    expect(exportSrcAllowed('file:///etc/passwd')).toBe(false)
  })

  it('合計の上限は 100MB で、1 枚の上限より大きい', () => {
    expect(EMBED_IMAGES_TOTAL_MAX_BYTES).toBe(100 * 1024 * 1024)
    expect(EMBED_IMAGES_TOTAL_MAX_BYTES).toBeGreaterThan(EMBED_IMAGE_MAX_BYTES)
  })
})

describe('動画・音声を中に入れる（decisions §39）', () => {
  it('CSP は media も data: だけを許す（blob: や self は足さない）', () => {
    expect(EXPORT_CSP).toContain('media-src data:;')
    expect(EXPORT_CSP).not.toMatch(/blob:|'self'/)
  })

  it('入れてよい mime は再生できる形式だけ（MOV は入れない）', () => {
    expect(embeddableMediaMime('video', 'video/mp4')).toBe(true)
    expect(embeddableMediaMime('video', 'video/webm')).toBe(true)
    expect(embeddableMediaMime('video', 'video/quicktime')).toBe(false)
    expect(embeddableMediaMime('audio', 'audio/mpeg')).toBe(true)
    expect(embeddableMediaMime('audio', 'video/mp4')).toBe(false)
  })

  it('video / audio の src はタグに合う種類の data: だけ', () => {
    expect(exportMediaSrcAllowed('video', 'data:video/mp4;base64,AAAA')).toBe(true)
    expect(exportMediaSrcAllowed('audio', 'data:audio/ogg;base64,AAAA')).toBe(true)
    expect(exportMediaSrcAllowed('video', 'data:text/html;base64,PHNjcmlwdD4=')).toBe(false)
    expect(exportMediaSrcAllowed('video', 'data:audio/mpeg;base64,AAAA')).toBe(false)
    expect(exportMediaSrcAllowed('audio', 'https://example.com/a.mp3')).toBe(false)
    expect(exportMediaSrcAllowed('video', 'blob:https://x/1')).toBe(false)
    expect(exportMediaSrcAllowed('video', 'data:video/mp4,<svg onload=1>')).toBe(false)
  })

  it('見積もりは組み立てと同じ上限で数え、選ばない動画・音声は数えない', () => {
    const files = [
      { id: 'i1', kind: 'image' as const, size: 1024 },
      { id: 'v1', kind: 'video' as const, size: 2048 },
      { id: 'v2', kind: 'video' as const, size: EMBED_MEDIA_MAX_BYTES + 1 },
      { id: 'i2', kind: 'image' as const, size: EMBED_IMAGE_MAX_BYTES + 1 },
      { id: 'p1', kind: 'pdf' as const, size: 10 },
    ]
    expect(planEmbedding(files, 'names')).toEqual({ bytes: 1024, embedded: ['i1'], left: ['i2'] })
    expect(planEmbedding(files, 'print')).toEqual({ bytes: 1024, embedded: ['i1'], left: ['i2'] })
    expect(planEmbedding(files, 'embed')).toEqual({ bytes: 3072, embedded: ['i1', 'v1'], left: ['v2', 'i2'] })
  })

  it('合計の上限を超えた後のものは名前だけ', () => {
    const big = Array.from({ length: 6 }, (_, i) => ({ id: `v${i}`, kind: 'video' as const, size: 20 * 1024 * 1024 }))
    const plan = planEmbedding(big, 'embed')
    expect(plan.embedded).toHaveLength(5)
    expect(plan.left).toEqual(['v5'])
    expect(plan.bytes).toBeLessThanOrEqual(EMBED_IMAGES_TOTAL_MAX_BYTES)
  })

  it('できあがりの見込みは base64 のぶん大きい', () => {
    expect(estimateExportBytes(3 * 1024 * 1024, 1)).toBeGreaterThan(4 * 1024 * 1024)
  })
})

describe('デザインを節に当てる（decisions §42）', () => {
  const base: ExportSection = {
    anchor: 'n1',
    id: A,
    path: '/a',
    title: '表題',
    kind: 'spec',
    kindLabel: '仕様',
    status: 'active',
    statusLabel: null,
    rev: 1,
    tldr: '',
    html: '<table><tr><th>a</th></tr></table>',
  }
  const build = (design: unknown) => buildExportDocument({ title: 't', exportedBy: '', exportedAt: new Date(2026, 11, 3), css: '', sections: [{ ...base, design }] })

  it('検査に通った値だけを、節と .prose の style 属性に CSS 変数で置く', () => {
    const html = build({ version: 1, body: { size: 18, paper: '#f5efe0' }, table: { headBg: '#1f3a5f', headColor: '#ffffff' } })
    expect(html).toContain('<div class="prose" style="--design-body-size: 18px; --design-paper: #f5efe0; --design-table-head-bg: #1f3a5f; --design-table-head-color: #ffffff">')
    expect(html).toMatch(/<article class="export-node" id="n1" style="[^"]*--design-paper: #f5efe0/)
    // <style> は 1 つのまま（セレクタを足さない）
    expect(html.match(/<style>/g)).toHaveLength(1)
  })

  it('CSP はデザインがあっても変わらない', () => {
    const plain = build(undefined)
    const designed = build({ version: 1, link: { color: '#2b4c7e' } })
    const csp = (html: string) => /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html)?.[1]
    expect(csp(designed)).toBe(csp(plain))
    expect(csp(designed)).toBe(EXPORT_CSP.replace(/'/g, '&#39;'))
  })

  it('不正な値は属性ごと出さず、属性を閉じて抜け出す文字は通さない', () => {
    expect(designStyleAttr({ version: 1, body: { color: '#000000"><script>alert(1)</script>' } })).toBe('')
    expect(designStyleAttr({ version: 1, body: { color: 'red; background: url(https://x)' } })).toBe('')
    expect(designStyleAttr({ version: 1, '--x': 'y' })).toBe('')
    const html = build({ version: 1, body: { paper: 'url(x)' } })
    expect(html).toContain('<div class="prose"><table>')
    expect(html).not.toContain('style="')
  })

  it('属性の値は escape され、変数名は対応表のものだけ', () => {
    const attr = designStyleAttr({ version: 1, body: { font: 'mincho' }, table: { padding: 'roomy' } })
    expect(attr).toBe(' style="--design-body-font: var(--font-display); --design-table-cell-padding: var(--space-3) var(--space-4)"')
    expect(attr).not.toMatch(/[<>]/)
    for (const name of attr.matchAll(/(--[a-z-]+):/g)) expect(name[1]).toMatch(/^--design-/)
  })

  it('スライドは色と書体だけ', () => {
    const attr = designStyleAttr({ version: 1, body: { size: 20, leading: 2, color: '#112233' }, table: { padding: 'compact' } }, { slide: true })
    expect(attr).toContain('--design-body-color: #112233')
    expect(attr).not.toContain('--design-body-size')
    expect(attr).not.toContain('--design-body-leading')
    expect(attr).not.toContain('--design-table-cell-padding')
  })
})
