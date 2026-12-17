// 「この表の見た目」「この段落の見た目」が本文に書く操作（decisions §43）。
import { parse, renderHtml } from '@synapstor/markdown-core'
import { describe, expect, it } from 'vitest'

import { setBlockStyleMark, styleMarkNotices } from './blockStyleEdit'
import { reorderTableRows } from './tableSort'

const TABLE = '| 名前 | 数 |\n| --- | --- |\n| a | 1 |\n| b | 2 |'
const sig = (ordinal = 0) => ({ kind: 'table' as const, sig: { headers: ['名前', '数'], rowCount: 2, ordinal } })

describe('表', () => {
  it('印の無い表の真上に入れ、あれば差し替え、外せば行ごと消す', () => {
    const md = `前の段落\n\n${TABLE}\n`
    const set = setBlockStyleMark(md, sig(), 'report')!
    expect(set).toBe(`前の段落\n\n<!-- style: report -->\n${TABLE}\n`)
    expect(renderHtml(parse(set).blocks)).toContain('<table class="md-style-report md-styled">')
    const swapped = setBlockStyleMark(set, sig(), 'pale-blue')!
    expect(swapped).toBe(`前の段落\n\n<!-- style: pale-blue -->\n${TABLE}\n`)
    expect(setBlockStyleMark(swapped, sig(), null)).toBe(md)
    expect(setBlockStyleMark(md, sig(), null)).toBe(md)
  })

  it('段落の直後の表（空行なし）にも入れられる。同じ見出しの 2 つ目を取り違えない', () => {
    const md = `説明\n${TABLE}\n\n${TABLE}\n`
    expect(setBlockStyleMark(md, sig(1), 'x')).toBe(`説明\n${TABLE}\n\n<!-- style: x -->\n${TABLE}\n`)
    const first = setBlockStyleMark(md, sig(0), 'x')!
    expect(first).toBe(`説明\n<!-- style: x -->\n${TABLE}\n\n${TABLE}\n`)
    expect(parse(first).blocks.map((b) => b.type)).toEqual(['p', 'style', 'tbl', 'tbl'])
  })

  it('空行で離れた印は真上の印として扱わず、新しく入れる', () => {
    const md = `<!-- style: old -->\n\n${TABLE}\n`
    expect(setBlockStyleMark(md, sig(), 'new')).toBe(`<!-- style: old -->\n\n<!-- style: new -->\n${TABLE}\n`)
  })

  it('引用の中・front matter つき・CRLF', () => {
    const quoted = `> ${TABLE.split('\n').join('\n> ')}\n`
    expect(setBlockStyleMark(quoted, sig(), 'q')).toBe(`> <!-- style: q -->\n${quoted}`)
    const fm = `---\ntitle: a\n---\n${TABLE}\n`
    expect(setBlockStyleMark(fm, sig(), 'r')).toBe(`---\ntitle: a\n---\n<!-- style: r -->\n${TABLE}\n`)
    const crlf = `${TABLE.replace(/\n/g, '\r\n')}\r\n`
    expect(setBlockStyleMark(crlf, sig(), 'r')).toBe(`<!-- style: r -->\r\n${crlf}`)
  })

  it('見つからない・名前の形が違うときは null', () => {
    expect(setBlockStyleMark(`${TABLE}\n`, { kind: 'table', sig: { headers: ['別'], rowCount: 2, ordinal: 0 } }, 'x')).toBeNull()
    expect(setBlockStyleMark(`${TABLE}\n`, sig(), 'Bad Name')).toBeNull()
  })

  it('§41 の「並びを本文に反映」の後も印は表の真上に残る', () => {
    const md = `<!-- style: report -->\n${TABLE}\n`
    expect(reorderTableRows(md, { headers: ['名前', '数'], rowCount: 2, ordinal: 0 }, [1, 0])).toBe('<!-- style: report -->\n| 名前 | 数 |\n| --- | --- |\n| b | 2 |\n| a | 1 |\n')
  })
})

describe('段落', () => {
  it('本文の直下の段落を文字で見分ける（改行・リンクの記号の違いを吸収）', () => {
    const md = '一つめ\n\n[リンク](https://e.com) の\nある段落\n\n一つめ\n'
    expect(setBlockStyleMark(md, { kind: 'paragraph', text: 'リンク の ある段落', ordinal: 0 }, 'note')).toBe('一つめ\n\n<!-- style: note -->\n[リンク](https://e.com) の\nある段落\n\n一つめ\n')
    expect(setBlockStyleMark(md, { kind: 'paragraph', text: '一つめ', ordinal: 1 }, 'note')).toBe('一つめ\n\n[リンク](https://e.com) の\nある段落\n\n<!-- style: note -->\n一つめ\n')
    const marked = '<!-- style: a -->\n段落\n'
    expect(setBlockStyleMark(marked, { kind: 'paragraph', text: '段落', ordinal: 0 }, null)).toBe('段落\n')
    expect(setBlockStyleMark(marked, { kind: 'paragraph', text: '無い', ordinal: 0 }, 'a')).toBeNull()
  })
})

describe('styleMarkNotices', () => {
  it('効いているデザインに無い型・種類違いだけを出す（書き損じは保存時の warning に任せる）', () => {
    const design = { version: 1 as const, blockStyles: { report: { label: '報告書', kind: 'table' as const, rule: '#cccccc' } } }
    const md = `<!-- style: report -->\n${TABLE}\n\n<!-- style: report -->\n段落\n\n<!-- style: nope -->\n段落\n\n<!--style bad-->\n段落\n`
    expect(styleMarkNotices(md, design)).toEqual([
      { line: 7, name: 'report', reason: 'kind' },
      { line: 10, name: 'nope', reason: 'missing' },
    ])
  })
})
