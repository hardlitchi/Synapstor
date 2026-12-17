// 目次・節・リンク・コード・検索用の文字列・畳み込み・記法の登録。
import { afterEach, describe, expect, it } from 'vitest'
import {
  codeBlocks,
  collapseBlocks,
  embedPath,
  extractEmbeds,
  extractLinks,
  outline,
  parse,
  registerFence,
  replaceSection,
  section,
  serialize,
  toPlainText,
  validateFences,
} from './index.js'
import { clearFences, getFence, listFences } from './fences.js'
import { slugify, Slugger } from './slug.js'

describe('アンカー（GitHub と同じ規則）', () => {
  it('小文字・記号を消す・空白をハイフン・日本語は残す', () => {
    expect(slugify('Hello, World!')).toBe('hello-world')
    expect(slugify('用語（定義）')).toBe('用語定義')
    expect(slugify('API の使いかた・注意')).toBe('api-の使いかた注意')
    expect(slugify('`fetch_node` の引数')).toBe('fetch_node-の引数')
    expect(slugify('C++ & C#')).toBe('c--c')
    expect(slugify('ステータス：完了')).toBe('ステータス完了')
  })

  it('重複には -1, -2 を付ける（後から来た a-1 との衝突も避ける）', () => {
    const s = new Slugger()
    expect(['a', 'a', 'a-1', 'a'].map((t) => s.slug(t))).toEqual(['a', 'a-1', 'a-1-1', 'a-2'])
  })
})

const doc = `# 仕様

前書き。

## 概要

概要の本文。

### 詳細

詳細の本文。

\`\`\`md
## コードの中の見出しは数えない
\`\`\`

## 概要

二つ目の概要。

> ## 引用の中の見出し

## 末尾
最後。
`

describe('outline', () => {
  it('見出しのレベル・文字・アンカー・行・節の文字数', () => {
    const items = outline(doc)
    expect(items.map((i) => [i.level, i.text, i.anchor, i.line])).toEqual([
      [1, '仕様', '仕様', 1],
      [2, '概要', '概要', 5],
      [3, '詳細', '詳細', 9],
      [2, '概要', '概要-1', 17],
      [2, '末尾', '末尾', 23],
    ])
    expect(items[0]!.depth).toBe(1)
    expect(items[2]!.chars).toBe('### 詳細\n\n詳細の本文。\n\n```md\n## コードの中の見出しは数えない\n```\n'.length)
  })

  it('引用の中の見出しは節にしないが、アンカーの番号は数える', () => {
    // 「引用の中の見出し」が 1 つあるので末尾は -1 ではない…ことを確かめる代わりに、番号の連続を見る
    const anchors = outline('## a\n\n> ## a\n\n## a\n').map((i) => i.anchor)
    expect(anchors).toEqual(['a', 'a-2'])
  })
})

describe('section / replaceSection', () => {
  it('アンカー・#付き・見出しの文字で節を取る（小見出しを含む）', () => {
    expect(section(doc, '概要')).toBe('## 概要\n\n概要の本文。\n\n### 詳細\n\n詳細の本文。\n\n```md\n## コードの中の見出しは数えない\n```')
    expect(section(doc, '#概要-1')).toBe('## 概要\n\n二つ目の概要。\n\n> ## 引用の中の見出し')
    expect(section(doc, '末尾')).toBe('## 末尾\n最後。')
    expect(section(doc, 'ない')).toBeNull()
  })

  it('見出しを残して中身を差し替える。次の節との空行は保つ', () => {
    const out = replaceSection(doc, '詳細', '新しい詳細。\n')!
    expect(section(out, '詳細')).toBe('### 詳細\n\n新しい詳細。')
    expect(out).toContain('新しい詳細。\n\n## 概要\n\n二つ目の概要。')
    // 他の節は 1 バイトも変わらない
    expect(out.replace('### 詳細\n\n新しい詳細。\n', '')).toBe(doc.replace(section(doc, '詳細')! + '\n', ''))
  })

  it('同じレベルの見出しで始まる中身なら見出しごと差し替える', () => {
    const out = replaceSection(doc, '末尾', '## 終わり\n\n締め。')!
    expect(out.endsWith('## 終わり\n\n締め。\n')).toBe(true)
    expect(replaceSection(doc, 'ない', 'x')).toBeNull()
  })

  it('setext 見出しの節', () => {
    const md = '題\n==\n\n本文\n\n節\n--\n\n中身\n'
    expect(section(md, '節')).toBe('節\n--\n\n中身')
    expect(replaceSection(md, '節', '新')).toBe('題\n==\n\n本文\n\n節\n--\n\n新\n')
  })
})

describe('extractLinks', () => {
  it('wikilink / md / node-ref を分け、画像は含めない', () => {
    const md = [
      '[[guides/a]] と [[b|表示]]、[md](../c.md#x)、<https://e.example>、https://bare.example',
      '[ノード](synapstor://node/01ABC) と synapstor://node/01DEF、![図](img.png)',
      '',
      '| 表 |',
      '|---|',
      '| [セル](cell.md) |',
      '',
      '参照 [r][ref]',
      '',
      '[ref]: ref.md',
      '',
      '```',
      '[コードの中](no.md)',
      '```',
    ].join('\n')
    expect(extractLinks(md).map((l) => [l.kind, l.href, l.text, l.id])).toEqual([
      ['wikilink', 'guides/a', 'guides/a', undefined],
      ['wikilink', 'b', '表示', undefined],
      ['md', '../c.md#x', 'md', undefined],
      ['md', 'https://e.example', 'https://e.example', undefined],
      ['md', 'https://bare.example', 'https://bare.example', undefined],
      ['node-ref', 'synapstor://node/01ABC', 'ノード', '01ABC'],
      ['node-ref', 'synapstor://node/01DEF', 'synapstor://node/01DEF', '01DEF'],
      ['md', 'cell.md', 'セル', undefined],
      ['md', 'ref.md', 'r', undefined],
    ])
  })
})

describe('codeBlocks / toPlainText', () => {
  it('コードと数式の一覧（行は 1 始まり）', () => {
    const md = '# t\n\n```mermaid\ngraph TD\n```\n\n$$\nx\n$$\n\n- item\n\n  ```js\n  a()\n  ```\n'
    expect(codeBlocks(md)).toEqual([
      { lang: 'mermaid', code: 'graph TD', line: 3 },
      { lang: 'math', code: 'x', line: 7 },
      { lang: 'js', code: 'a()', line: 13 },
    ])
  })

  it('記法を外した文字列（コード・数式・表・HTML の文字も入れる）', () => {
    const md = '# 見出し\n\n**太字** と [リンク](a.md)。\n二行目\n\n| a | b |\n|---|---|\n| `x` | y |\n\n```js\nconst q = 1\n```\n\n<div>html の文字</div>\n\n[r]: x.md\n'
    expect(toPlainText(md)).toBe('見出し\n太字 と リンク。\n二行目\na b\nx y\nconst q = 1\nhtml の文字')
  })
})

describe('collapseBlocks', () => {
  const big = Array.from({ length: 30 }, (_, k) => `  A${k} --> A${k + 1}`).join('\n')
  const md = `# 図\n\n## 流れ\n\n\`\`\`mermaid\ngraph TD\n${big}\n\`\`\`\n\n\`\`\`js\nsmall()\n\`\`\`\n`

  it('大きなブロックを [lang: N lines, #anchor] に畳む', () => {
    const out = collapseBlocks(md)
    expect(out).toBe('# 図\n\n## 流れ\n\n[mermaid: 31 lines, #流れ]\n\n```js\nsmall()\n```\n')
  })

  it('言語と行数のしきい値を選べる', () => {
    expect(collapseBlocks(md, { langs: ['js'] })).toBe(md)
    expect(collapseBlocks(md, { maxLines: 0, langs: ['js'] })).toContain('[js: 1 lines, #流れ]')
  })
})

describe('registerFence（純粋な記法の登録）', () => {
  afterEach(() => clearFences())

  it('parse の結果を Block.params に入れ、summarize と validate を使う', () => {
    const off = registerFence<{ items: string[] }>({
      name: 'todo',
      aliases: ['tasks'],
      parse: (code) => ({ items: code.split('\n').filter(Boolean) }),
      serialize: (p) => p.items.join('\n'),
      validate: (code) => (code.includes('!') ? [{ severity: 'warning', message: '! は使えない', line: 1 }] : []),
      summarize: (code) => `${code.split('\n').length} 件`,
    })
    const md = '```todo\na\nb\n```\n\n```tasks\n!\n```\n'
    const p = parse(md)
    expect(p.blocks[0]!.params).toEqual({ items: ['a', 'b'] })
    expect(serialize(p.blocks, { tail: p.tail })).toBe(md)
    expect(validateFences(md)).toEqual([{ severity: 'warning', message: '! は使えない', line: 1, lang: 'tasks', blockLine: 6 }])
    expect(collapseBlocks(md, { maxLines: 1 })).toContain('[todo: 2 件, 2 lines]')
    expect(listFences()).toHaveLength(1)
    off()
    expect(getFence('todo')).toBeUndefined()
    expect(parse(md).blocks[0]!.params).toBeUndefined()
  })

  it('parse が投げたら paramsError に理由を入れる（文書は読める）', () => {
    registerFence({ name: 'bad', parse: () => { throw new Error('壊れている') } })
    const [b] = parse('```bad\nx\n```\n').blocks
    expect(b!.paramsError).toBe('壊れている')
  })
})

describe('extractEmbeds（画像の記法でほかのノードを指したもの、decisions §46）', () => {
  it('ルートからのパスを指す画像だけを集める', () => {
    const body = [
      '# 概要',
      '',
      '![店の構成](/shop/architecture)',
      '',
      '![写真](/files/01JAAAAAAAAAAAAAAAAAAAAAAA/a.png) ![外](https://example.com/a.png) ![相対](./x) ![API](/api/nodes)',
      '',
      '[リンクは対象外](/shop/other)',
      '',
      '```md',
      '![コードの中](/shop/code)',
      '```',
      '',
      '| 表 |',
      '| --- |',
      '| ![セル](/shop/cell/) |',
    ].join('\n')
    expect(extractEmbeds(body).map((e) => [e.path, e.alt])).toEqual([
      ['/shop/architecture', '店の構成'],
      ['/shop/cell', 'セル'],
    ])
    expect(extractEmbeds(body)[0]?.line).toBe(3)
  })

  it('宛先の正規化と、ノードでないもの', () => {
    expect(embedPath('/shop/architecture#部品')).toBe('/shop/architecture')
    expect(embedPath('/shop/a.md?x=1')).toBe('/shop/a')
    expect(embedPath('/%E5%BA%97/map')).toBe('/店/map')
    expect(embedPath('//evil.example/x')).toBeNull()
    expect(embedPath('/n/01JAAAAAAAAAAAAAAAAAAAAAAA')).toBeNull()
    expect(embedPath('/')).toBeNull()
    expect(embedPath('/a/../b')).toBeNull()
    expect(embedPath('shop/x')).toBeNull()
  })
})
