// 往復の契約テスト（decisions §19）。tests/fixtures/safe/ の文書は parse → serialize で 1 バイトも
// 変わらないこと、tests/fixtures/unsafe/ の文書は isRoundTripSafe が false を返し、理由を説明できること。
// safe/ には vellum docs/format の全文書（vellum の記法の説明そのもの）と、GFM の例、日本語の仕様書を置いている。
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { describeRoundTripLoss, isRoundTripSafe, parse, rebuildMarkdown, renderHtml, serializeDocument } from './index.js'

const fixtures = (kind: 'safe' | 'unsafe'): [string, string][] => {
  const dir = new URL(`../tests/fixtures/${kind}/`, import.meta.url)
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => [f, readFileSync(new URL(f, dir), 'utf8')])
}

describe('往復しても変わらない文書（tests/fixtures/safe）', () => {
  const safe = fixtures('safe')

  it('fixture が揃っている', () => {
    expect(safe.length).toBeGreaterThanOrEqual(13)
  })

  it.each(safe)('%s', (_name, md) => {
    const p = parse(md)
    expect(serializeDocument(p, {})).toBe(md)
    expect(isRoundTripSafe(md)).toBe(true)
    expect(describeRoundTripLoss(md)).toEqual([])
    // 2 回目も同じ（書き戻した結果をもう一度読んでも安定している）
    expect(rebuildMarkdown(rebuildMarkdown(md))).toBe(md)
  })
})

describe('往復で変わる文書（tests/fixtures/unsafe）', () => {
  it.each(fixtures('unsafe'))('%s', (_name, md) => {
    expect(isRoundTripSafe(md)).toBe(false)
    const reasons = describeRoundTripLoss(md)
    expect(reasons.length).toBeGreaterThan(0)
    // 書き戻した結果は安定している（もう一度往復しても変わらない）
    const once = rebuildMarkdown(md)
    expect(rebuildMarkdown(once)).toBe(once)
  })

  it('理由は日本語で、どの行がどう変わるかを示す', () => {
    expect(describeRoundTripLoss('a\n  \nb\n')).toEqual(['空白だけの行は空行に書き換わります', '2 行目「  」は「（空行）」に書き換わります'])
    expect(describeRoundTripLoss('a\r\nb\r\n')).toEqual(['改行コード（CRLF / CR）は LF にそろえます'])
  })
})

describe('vellum で往復できなかった書きかたが往復できる', () => {
  // vellum docs/format/round-trip-safety.md の「Known causes of round-trip loss」と decisions §1 の弱点
  it.each([
    ['front matter が無い文書', '## 見出し\n\n本文\n'],
    ['# の見出し', '# 題名\n\n本文\n'],
    ['段落の途中の改行', '一行目\n二行目\n'],
    ['3 列以上の表', '| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n'],
    ['表の桁揃え', '| a | b |\n|:---:|---:|\n| 1 | 2 |\n'],
    ['図版', '![図](images/a.png "題")\n'],
    ['相対パスでないリンク', '[a](guides/a.md) [b](/abs/b.md) [c](c.md#x)\n'],
    ['1 行の $$', '$$ E = mc^2 $$\n'],
    ['脚注', '本文[^1]\n\n[^1]: 脚注\n'],
    ['自動リンク', '<https://example.com> と https://example.com\n'],
    ['_斜体_ と __太字__', '_斜体_ と __太字__\n'],
    ['参照リンク', '[a][r]\n\n[r]: https://example.com "t"\n'],
    ['エスケープ', '\\* \\_ \\# \\[x\\]\n'],
    ['番号の飛んだリスト', '1. a\n3. b\n3. c\n'],
    ['* と + の箇条書き', '* a\n* b\n\n+ c\n'],
    ['末尾に改行の無い文書', '本文'],
    ['連続した空行', 'a\n\n\n\nb\n'],
  ])('%s', (_label, md) => {
    expect(isRoundTripSafe(md)).toBe(true)
  })
})

/** 決まった種から作る疑似乱数（テストを毎回同じにするため）。 */
function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

describe('ランダムに組み合わせた文書', () => {
  const pieces = [
    '# 見出し', '## 節 ##', '段落の一行目\n二行目', 'a  \nb', '- 項目\n  - 入れ子', '1. 一\n2. 二', '- [ ] todo',
    '> 引用\n> 続き', '> [!NOTE]\n> 注意', '| a | b | c |\n|:-|:-:|-:|\n| 1 | 2 | 3 |', '```mermaid\ngraph TD\n```',
    '$$\nx\n$$', '$$ y $$', '<div>\n\n<p>x</p>\n</div>', '<!-- include: a.md#b -->', '[^1]: 脚注', '本文[^1] と [r]',
    '[r]: https://example.com', '***', '**太字 *斜体***', '`code` \\* &amp;', 'https://example.com/x)', '    indented',
    '~~~\nunclosed', '題\n===', '[[wiki|ラベル]] <https://a.example>', '*', '__', '[', '`', '<', '\\', '|', '>',
  ]
  it('読んで落ちず、書き戻しが安定し、HTML に生のタグが出ない', () => {
    const rand = rng(20261029)
    for (let n = 0; n < 400; n++) {
      const count = 1 + Math.floor(rand() * 8)
      const parts: string[] = []
      for (let k = 0; k < count; k++) {
        parts.push(pieces[Math.floor(rand() * pieces.length)]!)
        parts.push(['\n', '\n\n', '\n\n\n', ' '][Math.floor(rand() * 4)]!)
      }
      const md = parts.join('')
      const once = rebuildMarkdown(md)
      expect(rebuildMarkdown(once), md).toBe(once)
      if (isRoundTripSafe(md)) expect(once).toBe(md)
      const out = renderHtml(parse(md).blocks)
      expect(out, md).not.toMatch(/<script|<iframe|<div>/i)
    }
  })
})
