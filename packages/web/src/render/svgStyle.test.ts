import { describe, expect, it } from 'vitest'

import { filterInlineStyle, filterSvgCss, isSafeDeclaration, isScopedSelector, sameCssShape, selectSvgCssRules, splitSelectorList, type CssDeclaration, type CssRuleData } from './svgStyle'

// CSSOM（CSSStyleSheet）は vitest の node 環境に無いので、ブラウザが解析した後の形を手で組む。
// 値は Chrome が mermaid 11.17 / 12.3 の出力と下の悪意ある図を解析した結果を写したもの。
const decl = (property: string, value: string, important = false): CssDeclaration => ({ property, value, important })
const style = (selector: string, ...declarations: CssDeclaration[]): CssRuleData => ({ kind: 'style', selector, declarations })

describe('isScopedSelector', () => {
  it('図自身の #id で始まり、中に閉じたセレクタだけを通す', () => {
    for (const s of ['#mermaid-1', '#mermaid-1 .node rect', '#mermaid-1>g', '#mermaid-1 [id$="-arrowhead"] path', '#mermaid-1 :root', '#mermaid-1 li:nth-child(2n+1)', '#mermaid-1:has(.x)']) {
      expect(isScopedSelector(s, 'mermaid-1'), s).toBe(true)
    }
  })

  it('外の要素・兄弟・別の図の id・前方一致の取り違えは通さない', () => {
    for (const s of ['body', ':root', '#app', '#mermaid-1 ~ *', '#mermaid-1+div', '#mermaid-1 ~ div .x', '#mermaid-10 .x', '#mermaid-1-viewer', ':is(#mermaid-1, body)', '* #mermaid-1', '#mermaid-1 [x="a"] ~ p']) {
      expect(isScopedSelector(s, 'mermaid-1'), s).toBe(false)
    }
    // 括弧や引用符の中の + ~ は結合子ではない
    expect(isScopedSelector('#mermaid-1 [title="a~b+c"]', 'mermaid-1')).toBe(true)
  })

  it('id の形が変なら何も通さない（スコープの基準が立たない）', () => {
    expect(isScopedSelector('#a\\ b .x', 'a b')).toBe(false)
    expect(isScopedSelector('# .x', '')).toBe(false)
  })

  it('セレクタの並びを括弧と引用符の外のカンマで分ける', () => {
    expect(splitSelectorList('#m .a, #m :is(.b, .c), #m [t=","]')).toEqual(['#m .a', '#m :is(.b, .c)', '#m [t=","]'])
  })
})

describe('isSafeDeclaration', () => {
  it('配置を変える宣言と、外を読む関数を落とす', () => {
    for (const d of [
      decl('position', 'fixed'),
      decl('inset', '0px'),
      decl('inset-inline-start', '0px'),
      decl('top', '0px'),
      decl('left', '0px'),
      decl('z-index', '9999'),
      decl('background-image', 'url("https://evil.example/x.png")'),
      decl('fill', 'url(https://evil.example/#g)'),
      decl('background-image', 'image-set("x.png" 1x)'),
      decl('--x', 'url(//evil.example/a)'),
      decl('--mermaid-font-family', '{ }'),
      decl('content', '"</style><script>"'),
    ]) {
      expect(isSafeDeclaration(d), `${d.property}: ${d.value}`).toBe(false)
    }
  })

  it('名前は英小文字の CSS の識別子だけ。カスタムプロパティと、区切りに化ける文字を含む名前は落とす', () => {
    for (const property of ['--mermaid-font-family', '--x', '--a{b', 'fill;position', 'fill}body{display', 'FILL', ' fill', '9x', '']) {
      expect(isSafeDeclaration(decl(property, 'red')), JSON.stringify(property)).toBe(false)
    }
    expect(isSafeDeclaration(decl('-webkit-text-stroke-width', '1px'))).toBe(true)
  })

  it('エスケープ・コメント・var() / env() / attr() を含む値は中身を読まずに落とす', () => {
    for (const value of ['u\\72l(https://evil.example/x)', 'u/**/rl(https://evil.example/x)', 'red /* x */', 'var(--x)', 'env(safe-area-inset-top)', 'attr(data-x)', 'calc(var(--a) * 2)']) {
      expect(isSafeDeclaration(decl('fill', value)), value).toBe(false)
    }
  })

  it('mermaid が図の中で使う宣言は残す（url(#…) のグラデーション参照を含む）', () => {
    for (const d of [
      decl('fill', '#333'),
      decl('stroke', 'url(#mermaid-1-gradient)'),
      decl('stroke', 'url("#mermaid-1-gradient")'),
      decl('filter', 'drop-shadow(rgb(185, 185, 185) 1px 2px 2px)'),
      decl('font-family', '"trebuchet ms", verdana, arial, sans-serif'),
      decl('animation', '50s linear 0s infinite normal none running dash'),
      decl('stroke-dasharray', '9, 5', true),
    ]) {
      expect(isSafeDeclaration(d), `${d.property}: ${d.value}`).toBe(true)
    }
  })
})

describe('filterSvgCss', () => {
  it('themeCSS で画面全体を覆う図（%%{init:{"themeCSS":"position:fixed;inset:0;z-index:9999;background:#fff"}}%%）を図の中に閉じる', () => {
    // mermaid は themeCSS を #mermaid-N の下に入れるので、セレクタだけ見ると「図の中」に見える
    const rules: CssRuleData[] = [
      style('#mermaid-2', decl('font-size', '16px'), decl('fill', '#333')),
      style('#mermaid-2 #mermaid-2', decl('position', 'fixed'), decl('top', '0px'), decl('right', '0px'), decl('bottom', '0px'), decl('left', '0px'), decl('z-index', '9999'), decl('background-color', 'rgb(255, 255, 255)')),
      style('#mermaid-2 *', decl('position', 'fixed')),
      style('#mermaid-2 ~ *', decl('display', 'none')),
      style('body', decl('display', 'none')),
      { kind: 'other' }, // @media all { body { display: none } }
      { kind: 'other' }, // @font-face { src: url(https://…) }
      style('#mermaid-2 .a', decl('background-image', 'url("https://x/i")')),
    ]
    const css = filterSvgCss(rules, 'mermaid-2')
    expect(css).toBe('#mermaid-2{font-size:16px;fill:#333;}#mermaid-2 #mermaid-2{background-color:rgb(255, 255, 255);}')
    expect(css).not.toMatch(/position|z-index|top|left|display|url\(http|body/)
  })

  it('classDef が出す規則（.x rect などに !important 付きで position・inset・z-index）から配置だけを外す', () => {
    // classDef x fill:#f00,position:fixed,inset:0,z-index:9999
    const rules: CssRuleData[] = ['rect', 'polygon', 'ellipse', 'circle', 'path'].map((el) =>
      style(`#mermaid-7 .x ${el}`, decl('fill', 'rgb(255, 0, 0)', true), decl('position', 'fixed', true), decl('top', '0px', true), decl('right', '0px', true), decl('bottom', '0px', true), decl('left', '0px', true), decl('z-index', '9999', true)),
    )
    const css = filterSvgCss(rules, 'mermaid-7')
    expect(css).toContain('#mermaid-7 .x rect{fill:rgb(255, 0, 0) !important;}')
    expect(css).not.toMatch(/position|z-index|top|left/)
  })

  it('並びの 1 つでも外を指せば規則ごと落とす', () => {
    expect(filterSvgCss([style('#m .a, body', decl('fill', 'red'))], 'm')).toBe('')
  })

  it('@keyframes は mermaid 自身の名前だけ残し、中の宣言も同じ柵を通す', () => {
    const css = filterSvgCss(
      [
        { kind: 'keyframes', name: 'dash', frames: [{ key: 'to', declarations: [decl('stroke-dashoffset', '0'), decl('top', '-100vh')] }] },
        { kind: 'keyframes', name: 'spin', frames: [{ key: '0%', declarations: [decl('opacity', '0')] }] },
      ],
      'm',
    )
    expect(css).toBe('@keyframes dash{to{stroke-dashoffset:0;}}')
  })

  it('何度通しても同じ（全画面用に id を付け替えた後にもう一度通す）', () => {
    const rules = [style('#mermaid-3-viewer .node rect', decl('fill', '#fff')), style('#mermaid-3 .node rect', decl('fill', '#000'))]
    expect(filterSvgCss(rules, 'mermaid-3-viewer')).toBe('#mermaid-3-viewer .node rect{fill:#fff;}')
  })
})

describe('filterInlineStyle', () => {
  it('style 文・linkStyle が出す style 属性から配置を外す', () => {
    // style b fill:#0f0,position:fixed,top:0,left:0,width:100vw
    expect(filterInlineStyle([decl('fill', 'rgb(0, 255, 0)', true), decl('position', 'fixed', true), decl('top', '0px', true), decl('left', '0px', true), decl('width', '100vw', true)])).toBe(
      'fill: rgb(0, 255, 0) !important; width: 100vw !important;',
    )
    expect(filterInlineStyle([decl('position', 'fixed')])).toBe('')
    expect(filterInlineStyle([decl('max-width', '204px')])).toBe('max-width: 204px;')
  })
})

describe('sameCssShape', () => {
  const kept = selectSvgCssRules(
    [style('#m .a, #m .b', decl('fill', 'red'), decl('stroke', 'blue')), { kind: 'keyframes', name: 'dash', frames: [{ key: 'to', declarations: [decl('stroke-dashoffset', '0')] }] }],
    'm',
  )

  it('読み直した結果が同じ形なら通す（セレクタの区切りの空白の違いは問わない）', () => {
    const reparsed: CssRuleData[] = [style('#m .a, #m .b', decl('fill', 'red'), decl('stroke', 'blue')), { kind: 'keyframes', name: 'dash', frames: [{ key: '100%', declarations: [decl('stroke-dashoffset', '0')] }] }]
    expect(sameCssShape(kept, reparsed)).toBe(true)
  })

  it('規則が増えた・セレクタが変わった・宣言が減ったら通さない（直列化で区切りに化けた印）', () => {
    expect(sameCssShape(kept, [...kept, style('body', decl('display', 'none'))])).toBe(false)
    expect(sameCssShape(kept, [style('#m .a, body', decl('fill', 'red'), decl('stroke', 'blue')), kept[1]!])).toBe(false)
    expect(sameCssShape(kept, [style('#m .a, #m .b', decl('fill', 'red')), kept[1]!])).toBe(false)
    expect(sameCssShape(kept, [kept[1]!, kept[0]!])).toBe(false)
  })
})
