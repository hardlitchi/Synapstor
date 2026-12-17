// 型の印（<!-- style: 名前 -->、decisions §43）の読み取り・描画・往復・拾い出し。
import { describe, expect, it } from 'vitest'
import { isRoundTripSafe, parse, rebuildMarkdown, renderHtml, serialize, serializeDocument, styleMarks } from './index.js'

const html = (md: string, host = {}): string => renderHtml(parse(md).blocks, host)
const TABLE = '| a | b |\n| --- | --- |\n| 1 | 2 |'

describe('読み取り', () => {
  it('行全体が印のときだけ style の段にし、真下の表は表のまま読む', () => {
    const { blocks } = parse(`<!-- style: report -->\n${TABLE}\n`)
    expect(blocks.map((b) => b.type)).toEqual(['style', 'tbl'])
    expect(blocks[0]).toMatchObject({ styleName: 'report', raw: '<!-- style: report -->', line: 0 })
    expect(blocks[1]!.blank).toBe(0)
  })

  it('空白なし・前後の空白も印として読む', () => {
    expect(parse('<!--style:a-->\n本文\n').blocks[0]).toMatchObject({ type: 'style', styleName: 'a' })
    expect(parse('  <!--   style:  a-b   -->  \n本文\n').blocks[0]).toMatchObject({ type: 'style', styleName: 'a-b' })
  })

  it('形の合わないもの（大文字・後ろに文・別の語）は今までどおり HTML のかたまり', () => {
    for (const line of ['<!-- style: Report -->', '<!-- style: a --> 文', '<!-- style a -->', '<!-- style: -->', '<!-- style: _x -->', `<!-- style: ${'a'.repeat(41)} -->`]) {
      expect(parse(`${line}\n本文\n`).blocks[0]!.type).toBe('html')
    }
  })
})

describe('描画', () => {
  it('真下の表・段落に class を付け、印そのものは何も出さない', () => {
    expect(html(`<!-- style: report -->\n${TABLE}\n`)).toBe(
      '<table class="md-style-report md-styled"><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
    )
    expect(html('<!-- style: note -->\n注意の段落\n')).toBe('<p class="md-style-note md-styled">注意の段落</p>')
  })

  it('renderRawHtml を渡しても印は生の HTML として渡さない', () => {
    const seen: string[] = []
    html('<!-- style: note -->\n段落\n', { renderRawHtml: (h: string) => (seen.push(h), h) })
    expect(seen).toEqual([])
  })

  it('空行を挟む・見出しやリストの上・印の重ねでは何も付けない', () => {
    expect(html(`<!-- style: report -->\n\n${TABLE}\n`)).not.toContain('md-style')
    expect(html('<!-- style: a -->\n## 見出し\n')).not.toContain('md-style')
    expect(html('<!-- style: a -->\n- 項目\n')).not.toContain('md-style')
    expect(html('<!-- style: a -->\n<!-- style: b -->\n段落\n')).toBe('<p class="md-style-b md-styled">段落</p>')
  })

  it('引用の中でも真下の段に付く。表の HTML はそれ以外変わらない', () => {
    expect(html(`> <!-- style: a -->\n> 段落\n`)).toBe('<blockquote><p class="md-style-a md-styled">段落</p></blockquote>')
    expect(html(`${TABLE}\n`)).toBe('<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>')
  })

  it('constructor のような名前も class の文字として出すだけ（型を引くのは Web）', () => {
    expect(html('<!-- style: constructor -->\n段落\n')).toBe('<p class="md-style-constructor md-styled">段落</p>')
  })

  it('段を手で組んで規則外の名前を入れても class に混ぜない', () => {
    const out = renderHtml([{ type: 'style', styleName: 'x" onclick="a' }, { type: 'p', blank: 0, parts: [{ text: 't' }] }], {})
    expect(out).toBe('<p>t</p>')
  })
})

describe('往復', () => {
  it.each([
    ['表の上', `<!-- style: report -->\n${TABLE}\n`],
    ['段落の上', '前の段落\n\n<!-- style: note -->\n注意の段落\n'],
    ['引用の中', '> <!-- style: a -->\n> 段落\n'],
    ['リストの中', '- 項目\n\n  <!-- style: a -->\n  段落\n'],
    ['空行あり', `<!-- style: report -->\n\n${TABLE}\n`],
    ['空白なし', '<!--style:x-->\n段落\n'],
    ['空白の多い印', '   <!--  style:   x  -->   \n段落\n'],
    ['--- の直前', '段落\n\n<!-- style: a -->\n---\n\n次\n'],
    ['印の後ろに文（HTML のかたまり）', '<!-- style: a --> 文\n段落\n'],
    ['規則外の名前（HTML のかたまり）', '<!-- style: Report -->\n段落\n'],
    ['ふつうのコメント', '<!-- メモ -->\n段落\n'],
    ['front matter つき', `---\ntitle: a\n---\n<!-- style: r -->\n${TABLE}\n`],
  ])('%s', (_name, md) => {
    expect(serializeDocument(parse(md), {})).toBe(md)
    expect(isRoundTripSafe(md)).toBe(true)
    expect(rebuildMarkdown(rebuildMarkdown(md))).toBe(md)
  })

  it('段を組み直したときは決まった形で出す', () => {
    expect(serialize([{ type: 'style', styleName: 'report' }, { type: 'p', blank: 0, parts: [{ text: 'x' }] }])).toBe('<!-- style: report -->\nx\n')
  })
})

describe('styleMarks', () => {
  it('印・書き損じ・真下の段の種類を拾う（行は front matter を含めて数える）', () => {
    const md = [
      '---',
      'title: a',
      '---',
      '<!-- style: report -->',
      TABLE,
      '',
      '<!-- style: note -->',
      '段落',
      '',
      '<!-- style: lone -->',
      '',
      '## 見出し',
      '<!--style x-->',
      '段落',
      '',
      '<!-- table of contents -->',
      '<!-- Style: Bad -->',
      '- 項目',
      '',
    ].join('\n')
    expect(styleMarks(md)).toEqual([
      { line: 3, raw: '<!-- style: report -->', name: 'report', target: 'table', below: 'tbl' },
      { line: 8, raw: '<!-- style: note -->', name: 'note', target: 'paragraph', below: 'p' },
      { line: 11, raw: '<!-- style: lone -->', name: 'lone', target: null, below: 'h' },
      { line: 14, raw: '<!--style x-->', name: null, target: 'paragraph', below: 'p' },
      { line: 18, raw: '<!-- Style: Bad -->', name: null, target: null, below: 'l' },
    ])
  })

  it('コードの中の印は拾わない。印の無い本文は空', () => {
    expect(styleMarks('```\n<!-- style: a -->\n段落\n```\n')).toEqual([])
    expect(styleMarks('ただの本文\n')).toEqual([])
  })
})
