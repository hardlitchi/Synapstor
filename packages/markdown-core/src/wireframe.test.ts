import { describe, expect, it } from 'vitest'

import { renderHtml } from './html.js'
import { parse } from './index.js'
import { parseWireframe, summarizeWireframe, walkWireframe, WIREFRAME_HINT, WIREFRAME_LIMITS } from './wireframe.js'

const LOGIN = `screen ログイン device=mobile
  header Synapstor
  col
    title ログイン
    input メールアドレス placeholder="you@example.com"
    input パスワード type=password
    row
      checkbox ログイン状態を保持 checked
      link パスワードを忘れた
    button ログイン primary
    divider
    button "primary を含むラベル"
  note 失敗したらフォームの上にエラーを出す
`

describe('parseWireframe', () => {
  it('字下げで入れ子になり、ラベル・旗・属性を分ける', () => {
    const doc = parseWireframe(LOGIN)
    expect(doc.issues).toEqual([])
    expect(doc.roots).toHaveLength(1)
    const screen = doc.roots[0]!
    expect(screen).toMatchObject({ kind: 'screen', label: 'ログイン', attrs: { device: 'mobile' }, line: 0 })
    expect(screen.children.map((c) => c.kind)).toEqual(['header', 'col', 'note'])
    const col = screen.children[1]!
    expect(col.children.map((c) => c.kind)).toEqual(['title', 'input', 'input', 'row', 'button', 'divider', 'button'])
    expect(col.children[1]).toMatchObject({ label: 'メールアドレス', attrs: { placeholder: 'you@example.com' } })
    expect(col.children[2]!.attrs.type).toBe('password')
    expect(col.children[3]!.children[0]).toMatchObject({ kind: 'checkbox', flags: ['checked'] })
    expect(col.children[4]).toMatchObject({ label: 'ログイン', flags: ['primary'] })
    // 引用符で囲んだ語は旗にしない
    expect(col.children[6]).toMatchObject({ label: 'primary を含むラベル', flags: [] })
    expect(doc.parts).toBe(13)
  })

  it('知らない部品・属性は warning で知らせて残す（書き込みは止めない）', () => {
    const doc = parseWireframe('screen\n  carousel 写真\n  button OK color=red\n')
    expect(doc.roots[0]!.children[0]).toMatchObject({ kind: 'carousel', known: false, label: '写真' })
    expect(doc.roots[0]!.children[1]!.attrs).toEqual({})
    expect(doc.issues.map((i) => [i.line, i.message.split(';')[0]])).toEqual([
      [2, 'unknown part "carousel"'],
      [3, 'unknown attribute "color"'],
    ])
  })

  it('葉の部品の下の子は描かずに知らせる', () => {
    const doc = parseWireframe('screen\n  button 送信\n    text 中身\n  text 次\n')
    const screen = doc.roots[0]!
    expect(screen.children.map((c) => c.kind)).toEqual(['button', 'text'])
    expect(screen.children[0]!.children).toEqual([])
    expect(doc.issues[0]).toMatchObject({ line: 3 })
    expect(doc.issues[0]!.message).toContain('"button" cannot contain parts')
  })

  it('コメント・空行・タブ・部品名でない行', () => {
    const doc = parseWireframe('# 説明\n\nscreen\n\ttext A\n  "引用" だけ\n  <script>alert(1)</script>\n')
    expect(doc.roots[0]!.children.map((c) => c.label)).toEqual(['A'])
    expect(doc.issues.map((i) => i.line)).toEqual([4, 5, 6])
  })

  it('HTML はラベルの文字として残るだけ（描画は補間なので実行されない）', () => {
    const doc = parseWireframe('text "<img src=x onerror=alert(1)>" <b>太字</b>')
    expect(doc.roots[0]!.label).toBe('<img src=x onerror=alert(1)> <b>太字</b>')
  })

  it('上限: 部品数・深さ・長さで打ち切る', () => {
    const many = ['screen', ...Array.from({ length: WIREFRAME_LIMITS.maxParts + 10 }, (_, i) => `  text ${i}`)].join('\n')
    const doc = parseWireframe(many)
    expect(doc.parts).toBe(WIREFRAME_LIMITS.maxParts)
    expect(doc.truncated).toBe(true)

    const deep = Array.from({ length: WIREFRAME_LIMITS.maxDepth + 3 }, (_, i) => `${'  '.repeat(i)}col ${i}`).join('\n')
    const deepDoc = parseWireframe(deep)
    let max = 0
    walkWireframe(deepDoc.roots, (_, depth) => (max = Math.max(max, depth)))
    expect(max).toBe(WIREFRAME_LIMITS.maxDepth - 1)
    expect(deepDoc.issues.some((i) => i.message.includes('nested deeper'))).toBe(true)

    const long = parseWireframe(`text ${'あ'.repeat(5000)}`)
    expect(long.roots[0]!.label.length).toBeLessThanOrEqual(WIREFRAME_LIMITS.labelMaxChars + 1)

    const huge = parseWireframe(`text ${'a '.repeat(WIREFRAME_LIMITS.maxChars)}`)
    expect(huge.truncated).toBe(true)
  })

  it('閉じていない引用符でも投げない', () => {
    expect(() => parseWireframe('button "閉じない\nrow\n  text "a\\"b"')).not.toThrow()
    expect(parseWireframe('text "a\\"b"').roots[0]!.label).toBe('a"b')
  })

  it('空なら warning', () => {
    expect(parseWireframe('  \n# だけ\n').issues[0]!.message).toContain('empty')
  })
})

describe('summarizeWireframe', () => {
  it('画面名・想定端末・部品の数を 1 行に', () => {
    expect(summarizeWireframe(LOGIN)).toBe('wireframe: ログイン (mobile, 13 parts: 2 input, 2 button, 1 title, 1 checkbox)')
    expect(summarizeWireframe('screen A\nscreen B\n')).toBe('wireframe: A (2 parts, 2 screens)')
  })
})

describe('renderHtml', () => {
  it('差し込み口だけを出し、中身はエスケープする', () => {
    const out = renderHtml(parse('```wireframe\ntext <b>x</b>\n```\n').blocks)
    expect(out).toContain('<pre class="wireframe">text &lt;b&gt;x&lt;/b&gt;</pre>')
  })
})

describe('WIREFRAME_HINT', () => {
  it('describe_schema に載せる短さに収まる', () => {
    expect(WIREFRAME_HINT.length).toBeLessThan(900)
  })
})
