// 閲覧用の HTML。安全性（組み立てた時点で安全）を中心に確かめる。
import { describe, expect, it } from 'vitest'
import { parse, renderHtml, safeUrl } from './index.js'

const html = (md: string, host = {}): string => renderHtml(parse(md).blocks, host)

describe('安全性', () => {
  it('生の HTML は既定でエスケープする（script も属性も効かない）', () => {
    const out = html('<script>alert(1)</script>\n\n文中 <img src=x onerror=alert(1)> と <b>太字</b>\n')
    expect(out).not.toMatch(/<script|<img src=x|<b>/i)
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('renderRawHtml を渡したときだけ生の HTML をその関数に任せる', () => {
    const out = html('<div>x</div>\n\na <kbd>K</kbd>\n', { renderRawHtml: (h: string, i: { inline: boolean }) => `[${i.inline ? 'i' : 'b'}:${h}]` })
    expect(out).toContain('[b:<div>x</div>]')
    expect(out).toContain('[i:<kbd>]K[i:</kbd>]')
  })

  it('javascript: / vbscript: / data: のリンクは a にしない（タブ・改行・大文字で隠しても）', () => {
    for (const href of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'vbscript:x', 'data:text/html,<script>1</script>']) {
      expect(safeUrl(href)).toBeNull()
    }
    const out = html('[a](javascript:alert(1)) [b](<java\tscript:alert(1)>) <javascript:alert(1)>\n')
    expect(out).not.toContain('href="javascript')
    expect(out).not.toMatch(/href="java/i)
  })

  it('属性値の引用符・山括弧を必ずエスケープする', () => {
    const out = html('[x](https://e.example/"onmouseover="alert(1) "t\\"itle")\n\n![a"b](i.png "<t>")\n')
    expect(out).not.toMatch(/"onmouseover=/)
    expect(out).toContain('title="&lt;t&gt;"')
    expect(out).toContain('alt="a&quot;b"')
  })

  it('画像は http(s)・相対・data:image（ラスタ）だけ', () => {
    expect(safeUrl('img/a.png', 'image')).toBe('img/a.png')
    expect(safeUrl('data:image/png;base64,iVBOR', 'image')).not.toBeNull()
    expect(safeUrl('data:image/svg+xml;base64,PHN2Zz4=', 'image')).toBeNull()
    expect(html('![x](javascript:alert(1))\n')).toBe('<p>x</p>')
  })

  it('言語名・バッジの色は class に使える文字だけ残す', () => {
    const out = html('```js" onclick="x\ncode\n```\n\n!badge[t]{color="red onclick=x"}\n')
    expect(out).toContain('class="language-js')
    expect(out).not.toMatch(/onclick="x"/)
    expect(out).toContain('badge-color-redonclickx')
  })

  it('HTML コメントの繰り返しでもバックトラックで止まらない', () => {
    const pathological = `<!--${'--><!--'.repeat(200)}!`
    const started = performance.now()
    expect(html(pathological)).toContain('md-raw-html')
    expect(html('<!-- a -->\n<!-- b -->\n')).toBe('')
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('描画', () => {
  it('mermaid と数式は Web が描く置き場だけを出す', () => {
    const out = html('```mermaid\ngraph TD; A-->B\n```\n\n$$\nx<y\n$$\n\n文中 $a<b$\n')
    expect(out).toContain('<pre class="mermaid">graph TD; A--&gt;B</pre>')
    expect(out).toContain('<div class="math math-display">x&lt;y</div>')
    expect(out).toContain('<span class="math math-inline">a&lt;b</span>')
  })

  it('見出しに GitHub と同じアンカーの id を付け、idPrefix を足せる', () => {
    expect(html('## 用語（定義）\n\n## 用語（定義）\n')).toBe('<h2 id="用語定義">用語（定義）</h2>\n<h2 id="用語定義-1">用語（定義）</h2>')
    expect(html('## A\n\n[to a](#a)\n', { idPrefix: 'user-content-' })).toBe('<h2 id="user-content-a">A</h2>\n<p><a href="#user-content-a">to a</a></p>')
  })

  it('Alert・表の桁揃え・タスクリスト', () => {
    expect(html('> [!WARNING]\n> 注意\n')).toBe('<div class="markdown-alert markdown-alert-warning"><p class="markdown-alert-title">Warning</p><p>注意</p></div>')
    expect(html('| a | b | c |\n|:-|:-:|-:|\n| 1 |\n')).toBe(
      '<table><thead><tr><th style="text-align:left">a</th><th style="text-align:center">b</th><th style="text-align:right">c</th></tr></thead>' +
        '<tbody><tr><td style="text-align:left">1</td><td style="text-align:center"></td><td style="text-align:right"></td></tr></tbody></table>',
    )
    expect(html('- [x] 済\n- [ ] 未\n')).toBe(
      '<ul>\n<li class="task-list-item"><input type="checkbox" disabled checked> 済</li>\n<li class="task-list-item"><input type="checkbox" disabled> 未</li>\n</ul>',
    )
  })

  it('脚注は参照の順に番号を振り、文書の最後にまとめる', () => {
    const out = html('b[^b] a[^a]\n\n[^a]: A\n[^b]: B\n')
    expect(out).toBe(
      '<p>b<sup><a href="#fn-b" id="fnref-b" class="footnote-ref">1</a></sup> a<sup><a href="#fn-a" id="fnref-a" class="footnote-ref">2</a></sup></p>\n' +
        '<section class="footnotes"><ol>\n' +
        '<li id="fn-b"><p>B <a href="#fnref-b" class="footnote-backref">↩</a></p></li>\n' +
        '<li id="fn-a"><p>A <a href="#fnref-a" class="footnote-backref">↩</a></p></li>\n' +
        '</ol></section>',
    )
  })

  it('MarkdownHost でリンクと画像の宛先を解決する', () => {
    const host = {
      resolveLink: (href: string, info: { kind: string }) => (info.kind === 'node-ref' ? `/n/${href.split('/').pop()}` : info.kind === 'wikilink' ? `/p/${href}` : href),
      resolveMediaUrl: (p: string) => `/media/${p}`,
    }
    const out = html('[[guides/a]] [n](synapstor://node/01X) [m](b.md) ![i](x.png)\n', host)
    expect(out).toBe('<p><a href="/p/guides/a" class="wikilink">guides/a</a> <a href="/n/01X" class="node-ref">n</a> <a href="b.md">m</a> <img src="/media/x.png" alt="i"></p>')
  })

  it('段落内の改行と強制改行', () => {
    expect(html('a\nb  \nc\n')).toBe('<p>a\nb<br>\nc</p>')
  })
})
