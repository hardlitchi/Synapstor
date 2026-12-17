import { describe, expect, it } from 'vitest'

import { splitSlides } from './slides'

describe('splitSlides', () => {
  it('空の本文は空配列を返す', () => {
    expect(splitSlides('')).toEqual([])
    expect(splitSlides('   \n\n  ')).toEqual([])
  })

  it('水平線 (---) があれば水平線でスライドを区切る', () => {
    const md = [
      '# スライド 1',
      '',
      '本文 A',
      '',
      '---',
      '',
      '## スライド 2',
      '',
      '- 項目 1',
      '- 項目 2',
      '',
      '---',
      '',
      '最後のスライド',
    ].join('\n')

    const slides = splitSlides(md)
    expect(slides).toHaveLength(3)
    expect(slides[0]?.title).toBe('スライド 1')
    expect(slides[0]?.markdown).toContain('本文 A')
    expect(slides[1]?.title).toBe('スライド 2')
    expect(slides[1]?.markdown).toContain('項目 1')
    expect(slides[2]?.title).toBeNull()
    expect(slides[2]?.markdown).toContain('最後のスライド')
  })

  it('コードブロック内の --- では分割しない', () => {
    const md = [
      '## コードの例',
      '',
      '```yaml',
      '---',
      'key: value',
      '```',
      '',
      '続きの段落',
    ].join('\n')

    const slides = splitSlides(md)
    expect(slides).toHaveLength(1)
    expect(slides[0]?.title).toBe('コードの例')
    expect(slides[0]?.markdown).toContain('続きの段落')
  })

  it('水平線が無い場合は h1 / h2 の直前で分割する', () => {
    const md = [
      '導入の段落',
      '',
      '## 第 1 節',
      '',
      '節 1 の内容',
      '',
      '### 小見出し（ここでは切らない）',
      '',
      '小見出しの内容',
      '',
      '## 第 2 節',
      '',
      '節 2 の内容',
    ].join('\n')

    const slides = splitSlides(md)
    expect(slides).toHaveLength(3)
    expect(slides[0]?.title).toBeNull()
    expect(slides[0]?.markdown).toContain('導入の段落')
    expect(slides[1]?.title).toBe('第 1 節')
    expect(slides[1]?.markdown).toContain('小見出し')
    expect(slides[2]?.title).toBe('第 2 節')
  })

  it('水平線も h1 / h2 も無い場合は 1 枚のスライドになる', () => {
    const md = 'ただの段落\n\n- リスト A\n- リスト B\n'
    const slides = splitSlides(md)
    expect(slides).toHaveLength(1)
    expect(slides[0]?.title).toBeNull()
    expect(slides[0]?.markdown).toContain('リスト A')
  })

  it('参照リンク定義 (def) だけのスライドは作らず、各スライドでリンクを解決できるように保つ', () => {
    const md = [
      '## 1 枚目',
      '',
      '[参考][ref1]',
      '',
      '---',
      '',
      '## 2 枚目',
      '',
      '本文',
      '',
      '[ref1]: https://example.com',
    ].join('\n')

    const slides = splitSlides(md)
    expect(slides).toHaveLength(2)
    expect(slides[0]?.markdown).toContain('[ref1]: https://example.com')
    expect(slides[1]?.markdown).toContain('[ref1]: https://example.com')
  })

  it('型の印だけのスライドは作らず、表の真上の印はスライドの中に残る（decisions §43）', () => {
    const md = ['## 1 枚目', '', '<!-- style: report -->', '| a |', '| - |', '| 1 |', '', '---', '', '<!-- style: lone -->', '', '---', '', '## 2 枚目', ''].join('\n')
    const slides = splitSlides(md)
    expect(slides.map((s) => s.title)).toEqual(['1 枚目', '2 枚目'])
    expect(slides[0]?.markdown).toContain('<!-- style: report -->\n| a |')
  })
})
