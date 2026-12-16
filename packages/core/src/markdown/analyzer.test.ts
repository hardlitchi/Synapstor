import { describe, expect, it } from 'vitest'
import { defaultMarkdownAnalyzer as md, scanFences } from './analyzer.js'

const BODY = [
  '# タイトル',
  '',
  '## 認証の流れ ##',
  'PKCE',
  '',
  '```sh',
  '# コメント（見出しではない）',
  '```',
  '',
  '### 細部',
  '細かい話',
  '',
  '## 認証の流れ',
  '二つ目',
  '',
  '~~~mermaid',
  'graph TD',
  '~~~',
].join('\n')

describe('MarkdownAnalyzer（markdown-core）', () => {
  it('outline はフェンスの中を見出しにせず、重複する anchor に番号を振る', () => {
    expect(md.outline(BODY)).toEqual([
      { depth: 1, text: 'タイトル', anchor: 'タイトル', chars: expect.any(Number) },
      { depth: 2, text: '認証の流れ', anchor: '認証の流れ', chars: expect.any(Number) },
      { depth: 3, text: '細部', anchor: '細部', chars: expect.any(Number) },
      { depth: 2, text: '認証の流れ', anchor: '認証の流れ-1', chars: expect.any(Number) },
    ])
    expect(md.outline('#not heading\n####### 7 個')).toEqual([])
    expect(md.outline('## Hello, World!')).toEqual([{ depth: 2, text: 'Hello, World!', anchor: 'hello-world', chars: expect.any(Number) }])
  })

  it('setext 見出しと、引用・字下げコードの中の # を区別する（M1 の仮の実装が取り違えていたもの）', () => {
    const body = '概要\n===\n\n> # 引用の中\n\n    # 字下げコード\n\n詳細\n---\n本文\n'
    expect(md.outline(body)).toEqual([
      { depth: 1, text: '概要', anchor: '概要', chars: expect.any(Number) },
      { depth: 2, text: '詳細', anchor: '詳細', chars: expect.any(Number) },
    ])
    const range = md.section(body, '詳細')!
    // setext の見出しは 2 行。中身は下線の次の行から
    expect(body.slice(range.contentStart, range.end)).toBe('本文\n')
  })

  it('section は次の同じか浅い見出しまで（深い見出しは含む）', () => {
    const range = md.section(BODY, '認証の流れ')!
    const text = BODY.slice(range.start, range.end)
    expect(text.startsWith('## 認証の流れ ##\n')).toBe(true)
    expect(text).toContain('### 細部')
    expect(text).not.toContain('二つ目')
    expect(BODY.slice(range.contentStart, range.end).startsWith('PKCE')).toBe(true)
    expect(BODY.slice(md.section(BODY, '#認証の流れ-1')!.start)).toContain('二つ目')
    expect(md.section('## Auth Flow\nx', 'auth-flow')?.text).toBe('Auth Flow')
    expect(md.section('## Auth Flow\nx', '## auth flow')?.anchor).toBe('auth-flow')
    expect(md.section(BODY, '無い')).toBeNull()
  })

  it('CRLF の本文でも section の位置は元の本文の位置', () => {
    const body = 'a\r\n\r\n## 節\r\nb\r\n\r\n## 次\r\n'
    const range = md.section(body, '節')!
    expect(body.slice(range.start, range.contentStart)).toBe('## 節\r\n')
    expect(body.slice(range.contentStart, range.end)).toBe('b\r\n\r\n')
  })

  it('replaceSection は中身だけ、同じレベルの見出しで始まれば見出しごと差し替え、節の間の空行を保つ', () => {
    const body = '# 文書\n\n## 流れ\n\n古い\n\n### 細部\n\n消える\n\n## 次\n\n残る\n'
    expect(md.replaceSection(body, '流れ', '新しい\n')).toBe('# 文書\n\n## 流れ\n\n新しい\n\n## 次\n\n残る\n')
    expect(md.replaceSection(body, '流れ', '## 改名\n\n中身')).toBe('# 文書\n\n## 改名\n\n中身\n\n## 次\n\n残る\n')
    expect(md.replaceSection(body, '無い', 'x')).toBeNull()
  })

  it('extractLinks は wikilink・Markdown のリンク・ノード参照を拾い、コードの中は拾わない', () => {
    const links = md.extractLinks(
      '[[architecture/auth|認証]] と [[memo#節]]、[x](/spec/a#h) [y](01JBQ7Z8Y6X5W4V3T2S1R0QPN0) [ext](https://e.com) `[[no]]`\n\n' +
        '[ref] と <synapstor://node/01JBQ7Z8Y6X5W4V3T2S1R0QPN0>\n\n[ref]: ../b.md\n\n```\n[[no2]]\n```',
    )
    expect(links).toEqual([
      { target: 'architecture/auth', origin: 'wikilink' },
      { target: 'memo#節', origin: 'wikilink' },
      { target: '/spec/a#h', origin: 'markdown' },
      { target: '01JBQ7Z8Y6X5W4V3T2S1R0QPN0', origin: 'markdown' },
      { target: 'https://e.com', origin: 'markdown' },
      { target: '../b.md', origin: 'markdown' },
      { target: 'synapstor://node/01JBQ7Z8Y6X5W4V3T2S1R0QPN0', origin: 'node-ref' },
    ])
  })

  it('fences はコード・数式ブロック・文中の数式を返す（scanFences は文中の数式を除く）', () => {
    expect(scanFences(BODY)).toEqual([
      { lang: 'sh', content: '# コメント（見出しではない）', line: 5 },
      { lang: 'mermaid', content: 'graph TD', line: 15 },
    ])
    expect(md.fences('段落 $a^2$ です。\n\n$$\nx^2\n$$\n')).toEqual([
      { lang: 'math', content: 'x^2', line: 2 },
      { lang: 'math', content: 'a^2', line: 0, inline: true },
    ])
    expect(scanFences('```math\nx^2')).toEqual([{ lang: 'math', content: 'x^2', line: 0 }])
  })

  it('plainText は記法を外す、collapseBlocks は大きなブロックを要約つきで畳む', () => {
    expect(md.plainText('# 見出し\n\n**太字**と[リンク](/a)\n')).toBe('見出し\n太字とリンク')
    const graph = ['```mermaid', 'flowchart LR', ...Array.from({ length: 30 }, (_, i) => `  A${i} --> B${i}`), '```'].join('\n')
    const collapsed = md.collapseBlocks(`## 図\n\n${graph}\n`, { summarize: (lang) => (lang === 'mermaid' ? 'flowchart' : undefined) })
    expect(collapsed).toBe('## 図\n\n[mermaid: flowchart, 31 lines, #図]\n')
  })
})
