// 文中の記法の読み書き。vellum frontend/tests/test_math.ts のインライン数式の確認もここに移した。
import { describe, expect, it } from 'vitest'
import { normalizeLabel, parseInline, partsToText, serializeInline } from './inline.js'
import type { InlineContext, InlinePart } from './types.js'
import { isBreakPart, isEmphasisPart, isEscapePart, isFootnoteRefPart, isLinkPart, isMathPart } from './types.js'

const ctx = (refs: Record<string, string> = {}, footnotes: string[] = []): InlineContext => ({
  refs: new Map(Object.entries(refs).map(([k, v]) => [normalizeLabel(k), { href: v }])),
  footnotes: new Set(footnotes.map(normalizeLabel)),
})

/** 読んで書き戻すと同じ文字列になること。 */
function roundTrip(text: string, c?: InlineContext): InlinePart[] {
  const parts = parseInline(text, c)
  expect(serializeInline(parts)).toBe(text)
  return parts
}

describe('強調', () => {
  it('* と _ の斜体、** と __ の太字、~~ と ~ の打ち消し線を読む', () => {
    const parts = roundTrip('*a* _b_ **c** __d__ ~~e~~ ~f~')
    const marks = parts.filter(isEmphasisPart).map((p) => [p.mark, p.delim, partsToText(p.children)])
    expect(marks).toEqual([
      ['em', '*', 'a'],
      ['em', '_', 'b'],
      ['strong', '**', 'c'],
      ['strong', '__', 'd'],
      ['del', '~~', 'e'],
      ['del', '~', 'f'],
    ])
  })

  it('入れ子の強調を木として持ち、書き戻せる', () => {
    const parts = roundTrip('**太字の中の *斜体* です** と ***両方***')
    const strong = parts[0]
    expect(strong && isEmphasisPart(strong) && strong.mark).toBe('strong')
    const inner = isEmphasisPart(strong!) ? strong.children.find(isEmphasisPart) : undefined
    expect(inner?.mark).toBe('em')
    const both = parts.filter(isEmphasisPart)[1]!
    expect(both.mark).toBe('strong')
    expect((both.children[0] as { mark: string }).mark).toBe('em')
  })

  it('単語の中の _ は強調にしない（snake_case）', () => {
    const parts = roundTrip('snake_case_word と 日本_語_')
    expect(parts.some(isEmphasisPart)).toBe(false)
  })

  it('閉じの無い記号は文字のまま残す', () => {
    const parts = roundTrip('***a** b* と 2 * 3 と ** x **')
    expect(partsToText(parts)).toContain('2 * 3')
  })
})

describe('エスケープ', () => {
  it('ASCII の句読点はすべてバックスラッシュで打ち消せる', () => {
    const punct = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'
    const text = [...punct].map((c) => `\\${c}`).join(' ')
    const parts = roundTrip(text)
    expect(parts.filter(isEscapePart).map((p) => p.escaped).join('')).toBe(punct)
    expect(partsToText(parts)).toBe([...punct].join(' '))
  })

  it('句読点以外の前のバックスラッシュは文字のまま', () => {
    expect(partsToText(roundTrip('C:\\Users\\a'))).toBe('C:\\Users\\a')
  })

  it('エスケープした記号は記法を作らない', () => {
    expect(roundTrip('\\*not em\\*').some(isEmphasisPart)).toBe(false)
  })
})

describe('改行', () => {
  it('ただの改行は soft、空白 2 つとバックスラッシュは hard', () => {
    const parts = roundTrip('一行目\n二行目  \n三行目\\\n四行目')
    expect(parts.filter(isBreakPart).map((p) => p.br)).toEqual(['soft', 'hard', 'hard'])
    expect(partsToText(parts)).toBe('一行目 二行目 三行目 四行目')
    expect(partsToText(parts, 'newline')).toBe('一行目\n二行目\n三行目\n四行目')
  })
})

describe('リンク', () => {
  it('インラインリンクの title と括弧の中の書きかたを保つ', () => {
    const [link] = roundTrip('[a](https://example.com/x#frag  "T")')
    expect(link && isLinkPart(link) && [link.to, link.anchor, link.title, link.isExternal]).toEqual(['https://example.com/x', '#frag', 'T', true])
  })

  it('括弧を含む URL と <> で囲んだ宛先', () => {
    const parts = roundTrip('[w](https://en.wikipedia.org/wiki/Foo_(bar)) [s](<a b.md>)')
    const links = parts.filter(isLinkPart)
    expect(links.map((l) => l.to)).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)', 'a b.md'])
  })

  it('参照リンク（full / collapsed / shortcut）は定義があるときだけ読む', () => {
    const c = ctx({ ref: '/r', Foo: '/f' })
    const parts = roundTrip('[t][ref] [foo][] [FOO] [none] [x][none]', c)
    const links = parts.filter(isLinkPart)
    expect(links.map((l) => [l.kind, l.to])).toEqual([
      ['full', '/r'],
      ['collapsed', '/f'],
      ['shortcut', '/f'],
    ])
    expect(partsToText(parts)).toContain('[none] [x][none]')
  })

  it('ラベルの中の装飾を children に持つ', () => {
    const [link] = roundTrip('[**太字** のラベル](a.md)')
    expect(link && isLinkPart(link) && link.label).toBe('太字 のラベル')
    expect(link && isLinkPart(link) && link.children?.some(isEmphasisPart)).toBe(true)
  })

  it('WikiLink（vellum 互換）', () => {
    const parts = roundTrip('[[guides/a]] と [[b#見出し|表示名]]')
    const links = parts.filter(isLinkPart)
    expect(links.map((l) => [l.isWiki, l.wikiTarget, l.label, l.to, l.anchor])).toEqual([
      [true, 'guides/a', 'guides/a', 'guides/a', undefined],
      [true, 'b#見出し', '表示名', 'b', '#見出し'],
    ])
  })
})

describe('自動リンク', () => {
  it('<URL> と <メール> を読む', () => {
    const links = roundTrip('<https://example.com/a?b=1> と <a@example.com>').filter(isLinkPart)
    expect(links.map((l) => [l.kind, l.to])).toEqual([
      ['autolink', 'https://example.com/a?b=1'],
      ['autolink', 'a@example.com'],
    ])
  })

  it('裸の URL（GFM）。末尾の句読点と対応しない括弧は含めない', () => {
    const links = roundTrip('見て https://example.com/path. と www.example.com、(https://example.com/a_(b)) まで').filter(isLinkPart)
    expect(links.map((l) => l.to)).toEqual(['https://example.com/path', 'www.example.com', 'https://example.com/a_(b)'])
  })

  it('synapstor://node/<id> も拾う', () => {
    const links = roundTrip('関連: synapstor://node/01HZX3ABC を参照').filter(isLinkPart)
    expect(links[0]?.to).toBe('synapstor://node/01HZX3ABC')
  })

  it('単語の途中やリンクのラベルの中では拾わない', () => {
    expect(roundTrip('xhttps://example.com').some(isLinkPart)).toBe(false)
    const [link] = roundTrip('[https://a.example](https://b.example)')
    expect(link && isLinkPart(link) && link.children).toBeUndefined()
  })
})

describe('脚注の参照', () => {
  it('定義のある [^x] だけ脚注にする', () => {
    const parts = roundTrip('本文[^1]と[^missing]', ctx({}, ['1']))
    expect(parts.filter(isFootnoteRefPart).map((p) => p.footnote)).toEqual(['1'])
  })
})

describe('コードスパン', () => {
  it('バッククォートの数を保ち、中の記法を読まない', () => {
    const parts = roundTrip('`a*b*` と `` x`y `` と ` ```fence``` `')
    expect(parts.filter((p) => 'code' in p).map((p) => partsToText([p]))).toEqual(['a*b*', 'x`y', '```fence```'])
  })

  it('作った code の部品は中身に合う数のバッククォートで書く', () => {
    expect(serializeInline([{ text: 'a`b', code: true }])).toBe('``a`b``')
    expect(serializeInline([{ text: '```', code: true }])).toBe('`' + '```' + '`')
  })
})

// vellum frontend/tests/test_math.ts「インライン数式」
describe('インライン数式（vellum test_math.ts から）', () => {
  it('$…$ と $`…`$ を拾う', () => {
    const inline = roundTrip('円の面積は $\\pi r^2$ で、価格は $`\\$100`$ です。')
    const maths = inline.filter(isMathPart)
    expect(maths).toEqual([{ math: '\\pi r^2' }, { math: '\\$100', ticked: true }])
    expect(partsToText(inline)).toBe('円の面積は \\pi r^2 で、価格は \\$100 です。')
  })

  it('金額・空白付き・エスケープしたドルは数式にならない', () => {
    expect(parseInline('コストは $100 と $200 です。').some(isMathPart)).toBe(false)
    expect(parseInline('$ x $ と書いた場合').some(isMathPart)).toBe(false)
    expect(parseInline('\\$5 から \\$9 まで').some(isMathPart)).toBe(false)
  })

  it('インラインコードが優先される', () => {
    expect(parseInline('`$x$` はコード').filter(isMathPart)).toHaveLength(0)
  })
})

describe('HTML と文字参照', () => {
  it('タグ 1 つで 1 件、文字参照は別の部品', () => {
    const parts = roundTrip('<span class="x">a</span> &amp; &#x1F600; <!-- c -->')
    expect(parts.filter((p) => 'html' in p)).toHaveLength(3)
    expect(partsToText(parts)).toBe('a & 😀 ')
  })
})

describe('parseInline: 細工された 1 行でも 2 乗にならない', () => {
  it('閉じの無い [ / ![ / [^ / [x]( / [x](< の繰り返し', () => {
    for (const unit of ['[', '[a', '![', '[^', '[x](', '[x](<', '[x]( "', '[x](a<']) {
      const text = unit.repeat(40_000)
      const started = Date.now()
      const parts = parseInline(text, ctx({}, ['1']))
      expect(partsToText(parts)).toBe(text)
      expect(Date.now() - started).toBeLessThan(1500)
    }
  })

  it('覚えた括弧の対応を使っても、入れ子のリンクと脚注の読みは変わらない', () => {
    const parts = parseInline('[[a] [b](/x) [^1] [c]](/y) [^1]', ctx({}, ['1']))
    expect(parts.filter(isLinkPart).map((p) => p.to)).toEqual(['/y'])
    expect(parts.filter(isFootnoteRefPart)).toHaveLength(1)
    expect(serializeInline(parts)).toBe('[[a] [b](/x) [^1] [c]](/y) [^1]')
    expect(parseInline('[a](b(c)d) [e](<f g>)').filter(isLinkPart).map((p) => p.to)).toEqual(['b(c)d', 'f g'])
  })
})

