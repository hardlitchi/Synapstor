// 段の読み書き。vellum frontend/tests/test_alerts.ts・test_math.ts（ブロック数式）・
// test_nested_codeblocks.ts の確認をここに移した。
import { describe, expect, it } from 'vitest'
import { isFenceEnd, parseFenceStart } from './block.js'
import { parse, serialize } from './index.js'
import { partsToText } from './inline.js'
import type { Block } from './types.js'
import { isBreakPart, isFootnoteRefPart, isLinkPart } from './types.js'

/** 本文を読み、書き戻しても 1 バイトも変わらないことを確かめて段を返す。 */
function blocksOf(md: string): Block[] {
  const p = parse(md)
  expect(serialize(p.blocks, { tail: p.tail })).toBe(p.body)
  return p.blocks
}

const types = (blocks: Block[]): string[] => blocks.map((b) => b.type)

describe('段落', () => {
  it('空行までの複数行は 1 つの段落（vellum は 1 行 = 1 段落だった）', () => {
    const blocks = blocksOf('一行目\n二行目\n三行目\n\n次の段落\n')
    expect(types(blocks)).toEqual(['p', 'p'])
    expect(blocks[0]!.parts!.filter(isBreakPart)).toHaveLength(2)
    expect(partsToText(blocks[0]!.parts)).toBe('一行目 二行目 三行目')
  })

  it('強制改行（空白 2 つ・バックスラッシュ）を区別して保つ', () => {
    const [p] = blocksOf('a  \nb\\\nc\n')
    expect(p!.parts!.filter(isBreakPart).map((b) => [b.br, b.raw])).toEqual([
      ['hard', '  \n'],
      ['hard', '\\\n'],
    ])
  })

  it('文中の「2. 」では段落が切れない。「- 」と「1. 」では切れる', () => {
    expect(types(blocksOf('理由は\n2. ではない\n'))).toEqual(['p'])
    expect(types(blocksOf('手順:\n1. 一つ目\n'))).toEqual(['p', 'n'])
    expect(types(blocksOf('項目:\n- 一つ目\n'))).toEqual(['p', 'l'])
  })

  it('空行の数と、末尾の改行の数を保つ', () => {
    const p = parse('\n\na\n\n\n\nb')
    expect(p.blocks.map((b) => b.blank)).toEqual([2, 3])
    expect(p.tail).toBe(0)
    expect(serialize(p.blocks, { tail: p.tail })).toBe('\n\na\n\n\n\nb')
  })
})

describe('見出し', () => {
  it('# は本文の見出しのまま（vellum は title に移していた）', () => {
    const blocks = blocksOf('# 題名\n\n## 節 ##\n\n###### 深い\n\n#hashtag\n')
    expect(blocks.map((b) => [b.type, b.level, b.text])).toEqual([
      ['h', 1, '題名'],
      ['h', 2, '節'],
      ['h', 6, '深い'],
      ['p', undefined, undefined],
    ])
  })

  it('setext 見出し（=== / ---）', () => {
    const blocks = blocksOf('題名\n===\n\n節\n---\n')
    expect(blocks.map((b) => [b.type, b.level, b.text])).toEqual([
      ['h', 1, '題名'],
      ['h', 2, '節'],
    ])
  })

  it('末尾の空白も閉じとして覚える', () => {
    blocksOf('## 見出し  \n')
  })
})

describe('箇条書き', () => {
  it('入れ子は children に持ち、深さを indent に入れる', () => {
    const blocks = blocksOf('- a\n  - b\n    - c\n- d\n')
    expect(types(blocks)).toEqual(['l', 'l'])
    const b = blocks[0]!.children![0]!
    expect([b.type, partsToText(b.parts), b.indent]).toEqual(['l', 'b', 1])
    expect(b.children![0]!.indent).toBe(2)
  })

  it('タスクリスト（[ ] / [x] / [X]）', () => {
    const blocks = blocksOf('- [ ] 未\n- [x] 済\n- [X] 済（大文字）\n1. [ ] 番号付き\n')
    expect(blocks.map((b) => [b.type, b.isTodo, b.checked, partsToText(b.parts)])).toEqual([
      ['l', true, false, '未'],
      ['l', true, true, '済'],
      ['l', true, true, '済（大文字）'],
      ['n', true, false, '番号付き'],
    ])
  })

  it('番号・記号・区切り（. と )）を原文のまま保つ（vellum は振り直していた）', () => {
    const blocks = blocksOf('3. c\n7. g\n\n* star\n+ plus\n\n1) paren\n')
    expect(blocks.map((b) => b.marker)).toEqual(['3.', '7.', '*', '+', '1)'])
  })

  it('項目の中の 2 段落目・コードフェンス', () => {
    const blocks = blocksOf('1. 手順\n\n   説明の段落\n\n   ```sh\n   npm test\n   ```\n2. 次\n')
    const children = blocks[0]!.children!
    expect(types(children)).toEqual(['p', 'code'])
    expect(children[1]!.code).toBe('npm test')
  })

  it('vellum の用語行は箇条書きとして読む', () => {
    const [item] = blocksOf('- **保管庫** — ひとつのリポジトリ。\n')
    expect(item!.type).toBe('l')
  })

  it('作った段（体裁なし）は既定の書きかたで出す', () => {
    const blocks: Block[] = [
      { type: 'l', parts: [{ text: 'a' }], children: [{ type: 'l', parts: [{ text: 'b' }] }] },
      { type: 'n', parts: [{ text: 'x' }], isTodo: true, checked: true },
      { type: 'n', parts: [{ text: 'y' }] },
    ]
    expect(serialize(blocks)).toBe('- a\n  - b\n\n1. [x] x\n2. y\n')
  })
})

// vellum frontend/tests/test_alerts.ts
describe('引用と GitHub Alert（vellum test_alerts.ts から）', () => {
  it('5 種類の Alert を読み、往復しても変わらない', () => {
    const md = ['note', 'tip', 'important', 'warning', 'caution']
      .map((t) => `> [!${t.toUpperCase()}]\n> ${t} の本文。`)
      .join('\n\n')
    const blocks = blocksOf(`${md}\n`)
    expect(blocks.map((b) => b.alertType)).toEqual(['note', 'tip', 'important', 'warning', 'caution'])
    expect(partsToText(blocks[0]!.children![0]!.parts)).toBe('note の本文。')
  })

  it('Alert の中の見出し・箇条書き・段落（空行の行末に空白があっても）', () => {
    const md = '> [!IMPORTANT]\n> ## 見出しタイトル\n> - アイテム 1\n> - アイテム 2\n> \n> 本文のテキストです。\n'
    const [alert] = blocksOf(md)
    expect(alert!.alertType).toBe('important')
    expect(alert!.children!.map((c) => [c.type, c.level])).toEqual([
      ['h', 2],
      ['l', undefined],
      ['l', undefined],
      ['p', undefined],
    ])
  })

  it('Alert の中の番号付きリストと入れ子', () => {
    const md = [
      '> [!IMPORTANT]',
      '> **AI-DLC 3つの黄金原則**',
      '> 1. **Reimagine rather than retrofit:**',
      '>    - 構造化テキストを中心に開発プロセスを組み替える。',
      '> 2. **Clear Separation of Concerns:**',
      '>    - **AIエージェントの役割:** 要件の細分化',
      '>    - **人間の役割:** ビジネスゴールの決定',
      '> 3. **Fast Feedback:**',
      '>    - 数分単位の `Plan-Act-Verify` ループを回す。',
      '',
    ].join('\n')
    const [alert] = blocksOf(md)
    const numbered = alert!.children!.filter((c) => c.type === 'n')
    expect(numbered).toHaveLength(3)
    expect(numbered[1]!.children!.filter((c) => c.type === 'l')).toHaveLength(2)
  })

  it('[!NOTE] の後ろに文字が続くときはただの引用（GitHub と同じ）', () => {
    const [q] = blocksOf('> [!NOTE] 本文\n')
    expect(q!.alertType).toBeUndefined()
  })

  it('入れ子の引用', () => {
    const [q] = blocksOf('> 外\n>\n> > 内\n')
    expect(types(q!.children!)).toEqual(['p', 'q'])
  })
})

describe('表', () => {
  it('3 列以上と桁揃えを保つ（vellum は 2 列に書き換えていた）', () => {
    const md = '| a | b | c | d |\n|---|:--|:-:|--:|\n| 1 | 2 | 3 | 4 |\n'
    const [t] = blocksOf(md)
    expect(t!.rows).toEqual([
      ['a', 'b', 'c', 'd'],
      ['1', '2', '3', '4'],
    ])
    expect(t!.align).toEqual([null, 'left', 'center', 'right'])
  })

  it('外側の | が無い表と、セルの中の \\|', () => {
    const [t] = blocksOf('a | b\n--|--\nx \\| y | z\n')
    expect(t!.rows).toEqual([
      ['a', 'b'],
      ['x \\| y', 'z'],
    ])
  })

  it('セルを書き換えた行だけ既定の書きかたになり、他の行と区切り行は原文のまま', () => {
    const p = parse('|  a  |  b  |\n| :-: | --- |\n|  1  |  2  |\n|  3  |  4  |\n')
    const t = p.blocks[0]!
    t.rows![1]![0] = '9'
    expect(serialize(p.blocks)).toBe('|  a  |  b  |\n| :-: | --- |\n| 9 | 2 |\n|  3  |  4  |\n')
    t.align = ['right', null]
    expect(serialize(p.blocks)).toContain('| ---: | --- |')
  })

  it('列の数が合わない区切り行は表にしない', () => {
    expect(types(blocksOf('| a | b |\n|---|\n'))).toEqual(['p'])
  })
})

describe('コード', () => {
  it('info 文字列を原文のまま保つ（```mermaid / ```math / 属性付き）', () => {
    const md = '```mermaid\ngraph TD\n```\n\n```js title="a.js" {1,3}\nx\n```\n\n~~~python\ny\n~~~\n'
    const blocks = blocksOf(md)
    expect(blocks.map((b) => [b.type, b.lang, b.info])).toEqual([
      ['code', 'mermaid', 'mermaid'],
      ['code', 'js', 'js title="a.js" {1,3}'],
      ['code', 'python', 'python'],
    ])
  })

  it('長いフェンスの中の ``` はコードのまま（入れ子のフェンス）', () => {
    const [b] = blocksOf('````markdown\n```js\nx\n```\n````\n')
    expect(b!.code).toBe('```js\nx\n```')
  })

  it('閉じの無いフェンスは文書の終わりまで、閉じを足さない', () => {
    const [b] = blocksOf('```\nopen\n\n')
    expect(b!.fence?.unclosed).toBe(true)
  })

  it('字下げ 4 つのコードブロック', () => {
    const [b] = blocksOf('    a\n      b\n\n    c\n')
    expect([b!.type, b!.indented, b!.code]).toEqual(['code', true, 'a\n  b\n\nc'])
  })

  it('作ったコードは中身と衝突しない長さのフェンスで書く', () => {
    expect(serialize([{ type: 'code', lang: 'md', code: '```\nx\n```' }])).toBe('````md\n```\nx\n```\n````\n')
  })
})

// vellum frontend/tests/test_nested_codeblocks.ts
describe('フェンスの判定（vellum test_nested_codeblocks.ts から）', () => {
  it('開きの判定', () => {
    expect(parseFenceStart('```js')).toMatchObject({ char: '`', length: 3, info: 'js' })
    expect(parseFenceStart('   ````markdown')).toMatchObject({ char: '`', length: 4, info: 'markdown' })
    expect(parseFenceStart('~~~python')).toMatchObject({ char: '~', length: 3, info: 'python' })
    expect(parseFenceStart('    ```')).toBeNull()
  })

  it('閉じの判定（同じ文字で、長さが開き以上）', () => {
    expect(isFenceEnd('```', { char: '`', length: 3 })).toBe(true)
    expect(isFenceEnd('```', { char: '`', length: 4 })).toBe(false)
    expect(isFenceEnd('````', { char: '`', length: 4 })).toBe(true)
    expect(isFenceEnd('`````', { char: '`', length: 4 })).toBe(true)
    expect(isFenceEnd('~~~', { char: '`', length: 3 })).toBe(false)
  })
})

// vellum frontend/tests/test_math.ts「ブロック数式」
describe('数式ブロック（vellum test_math.ts から）', () => {
  it('$$ / ```math / 1 行の $$ を読み分け、書きかたを保つ', () => {
    const md = '$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$\n\n```math\nE = mc^2\n```\n\n$$ a^2 + b^2 = c^2 $$\n'
    const blocks = blocksOf(md)
    expect(blocks.map((b) => [b.type, b.mathNotation, b.code])).toEqual([
      ['math', '$$', '\\int_0^1 x^2 \\, dx = \\frac{1}{3}'],
      ['math', 'fence', 'E = mc^2'],
      ['math', '$$1', 'a^2 + b^2 = c^2'],
    ])
  })

  it('コードブロックの中の $$ はコードのまま', () => {
    expect(types(blocksOf('```\n$$\nx\n$$\n```\n'))).toEqual(['code'])
  })
})

describe('HTML のかたまり', () => {
  it('空行を挟んでも閉じタグまで 1 つ。1 文字も変えない', () => {
    const md = '<details>\n<summary>補足</summary>\n\n本文 **太字**\n\n</details>\n'
    const [b] = blocksOf(md)
    expect(b!.type).toBe('html')
    expect(b!.html).toBe(md.slice(0, -1))
  })

  it('埋め込みのコメントは inc として読む', () => {
    const blocks = blocksOf('<!-- include: guides/a.md#用語 -->\n\n<!-- 埋め込み: b.md -->\n')
    expect(blocks.map((b) => [b.type, b.target, b.section])).toEqual([
      ['inc', 'guides/a.md', '用語'],
      ['inc', 'b.md', undefined],
    ])
  })
})

describe('脚注と参照リンクの定義', () => {
  it('[^1]: 定義（続きの行つき）と参照', () => {
    const blocks = blocksOf('本文[^1]、[^long]。\n\n[^1]: 短い脚注。\n[^long]: 長い脚注の\n    続き。\n')
    expect(blocks[0]!.parts!.filter(isFootnoteRefPart).map((p) => p.footnote)).toEqual(['1', 'long'])
    expect(blocks.slice(1).map((b) => [b.type, b.label, partsToText(b.parts)])).toEqual([
      ['fn', '1', '短い脚注。'],
      ['fn', 'long', '長い脚注の 続き。'],
    ])
  })

  it('定義は後ろにあっても前のリンクが読める', () => {
    const blocks = blocksOf('[設計][d] を見る。\n\n[d]: ../decisions.md "設計決定"\n')
    const link = blocks[0]!.parts!.find(isLinkPart)
    expect([link?.to, link?.title, link?.kind]).toEqual(['../decisions.md', '設計決定', 'full'])
    expect([blocks[1]!.type, blocks[1]!.label, blocks[1]!.href]).toEqual(['def', 'd', '../decisions.md'])
  })
})

describe('水平線', () => {
  it('--- / *** / ___ / - - - の書きかたを保つ', () => {
    const blocks = blocksOf('a\n\n***\n\n- - -\n\n___\n')
    expect(types(blocks)).toEqual(['p', 'hr', 'hr', 'hr'])
  })
})
