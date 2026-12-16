// packages/core と packages/web が使うために足した口（locateSection・inlineMath・internalLinkTarget・
// collapseBlocks の summarize・MarkdownHost.alertTitle）。
import { describe, expect, it } from 'vitest'
import { collapseBlocks, inlineMath, internalLinkTarget, locateSection, parse, renderHtml } from './index.js'

describe('locateSection', () => {
  const body = '# 文書\n\n## 流れ\n\n本文\n\n### 細部\n\nx\n\n## 次\ny\n'

  it('見出しの行・中身の始まり・節の終わりを文字位置で返す', () => {
    const r = locateSection(body, '流れ')!
    expect(r).toMatchObject({ anchor: '流れ', text: '流れ', depth: 2 })
    expect(body.slice(r.start, r.contentStart)).toBe('## 流れ\n')
    expect(body.slice(r.contentStart, r.end)).toBe('\n本文\n\n### 細部\n\nx\n\n')
    expect(body.slice(locateSection(body, '#次')!.start)).toBe('## 次\ny\n')
    expect(locateSection(body, '無い')).toBeNull()
  })

  it('CRLF の本文では、LF にそろえた本文での位置を返す（元の位置への読み替えは使う側）', () => {
    const r = locateSection('a\r\n\r\n## 節\r\nb\r\n', '節')!
    expect(r.start).toBe(3)
  })
})

describe('inlineMath', () => {
  it('文中の数式だけを、段の行（1 始まり）と一緒に返す', () => {
    expect(inlineMath('$$\nx\n$$\n\n文 $a$ と $`b`$\n\n- 項目 $c$\n')).toEqual([
      { tex: 'a', line: 5 },
      { tex: 'b', line: 5 },
      { tex: 'c', line: 7 },
    ])
  })
})

describe('internalLinkTarget', () => {
  it('wikilink はルートから、Markdown のリンクは書き手のディレクトリから', () => {
    expect(internalLinkTarget('specs/auth#流れ', 'wikilink', '/memory/m')).toEqual({ kind: 'path', value: '/specs/auth', anchor: '流れ' })
    expect(internalLinkTarget('/specs/auth', 'md', '/memory/m')).toEqual({ kind: 'path', value: '/specs/auth' })
    expect(internalLinkTarget('./b.md', 'md', '/memory/a')).toEqual({ kind: 'path', value: '/memory/b' })
    expect(internalLinkTarget('../specs/x.md?plain=1', 'md', '/memory/a')).toEqual({ kind: 'path', value: '/specs/x' })
    expect(internalLinkTarget('%E8%AA%8D%E8%A8%BC', 'md', '/a')).toEqual({ kind: 'path', value: '/認証' })
  })

  it('ノード参照は id、外部の URL と同じ文書のアンカーは null', () => {
    expect(internalLinkTarget('synapstor://node/01JBQ7Z8Y6X5W4V3T2S1R0QPN0', 'node-ref')).toEqual({ kind: 'node', value: '01JBQ7Z8Y6X5W4V3T2S1R0QPN0' })
    expect(internalLinkTarget('https://example.com/a', 'md')).toBeNull()
    expect(internalLinkTarget('//example.com/a', 'md')).toBeNull()
    expect(internalLinkTarget('mailto:a@example.com', 'md')).toBeNull()
    expect(internalLinkTarget('#節', 'md')).toBeNull()
    expect(internalLinkTarget('..', 'md', '/a')).toBeNull()
  })
})

describe('collapseBlocks の summarize', () => {
  it('渡した関数の要約を使う（プロセス全体の registerFence より優先）', () => {
    const code = Array.from({ length: 25 }, (_, i) => `l${i}`).join('\n')
    expect(collapseBlocks(`\`\`\`chart\n${code}\n\`\`\`\n`, { summarize: (lang, c) => `${lang}:${c.split('\n')[0]}` })).toBe('[chart: chart:l0, 25 lines]\n')
  })
})

describe('和文の段落内の改行', () => {
  it('和文どうしの soft な改行は詰め、英数をまたぐものと hard な改行は残す', () => {
    const html = (md: string) => renderHtml(parse(md).blocks)
    expect(html('受け取ります。\nエージェントは\n**接続**\nトークン\n')).toBe('<p>受け取ります。エージェントは<strong>接続</strong>トークン</p>')
    expect(html('日本語\nEnglish\nwords\n')).toBe('<p>日本語\nEnglish\nwords</p>')
    expect(html('改行  \nする\n')).toBe('<p>改行<br>\nする</p>')
  })
})

describe('MarkdownHost.alertTitle', () => {
  it('Alert の見出しの文字を使う側が決められる', () => {
    const blocks = parse('> [!TIP]\n> 本文\n').blocks
    expect(renderHtml(blocks, { alertTitle: (t) => (t === 'tip' ? 'ヒント' : undefined) })).toContain('<p class="markdown-alert-title">ヒント</p>')
    expect(renderHtml(blocks)).toContain('<p class="markdown-alert-title">Tip</p>')
  })
})
