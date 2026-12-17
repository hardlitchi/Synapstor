// 描画の組み立て（DOMPurify の前まで）。DOM が要らない部分だけを node で確かめる（decisions §19: UI テストは書かない）。
import { describe, expect, it } from 'vitest'

import { markdownToHtml, MISSING_LINK_PREFIX, type LinkContext } from './markdownHtml'

const NODES = new Map([
  ['/architecture/overview', '01JBQ7Z8Y6X5W4V3T2S1R0QPN0'],
  ['/architecture/auth-flow', '01JBQ7Z8Y6X5W4V3T2S1R0QPN1'],
  ['/decisions/0001-sqlite', '01JBQ7Z8Y6X5W4V3T2S1R0QPN2'],
])
const links: LinkContext = { nodeIdForPath: (path) => NODES.get(path) ?? null, basePath: '/architecture/overview' }
const render = (md: string) => markdownToHtml(md, links)

describe('差し込み口（RenderedMarkdown が描画部品を載せる場所）', () => {
  it('mermaid・数式ブロック・文中の数式', () => {
    const html = render('```mermaid\nflowchart LR\n  A --> B\n```\n\n$$\nx^2\n$$\n\n```math\ny\n```\n\n文中 $a<b$ です。\n')
    expect(html).toContain('<pre class="mermaid">flowchart LR\n  A --&gt; B</pre>')
    expect(html).toContain('<div class="math math-display">x^2</div>')
    expect(html).toContain('<div class="math math-display">y</div>')
    expect(html).toContain('<span class="math math-inline">a&lt;b</span>')
  })
})

describe('リンク', () => {
  it('wikilink・絶対パス・相対パス（.md 付き）・ノード参照を /n/<id> にする', () => {
    const html = render(
      '[[architecture/auth-flow|認証]] と [ADR](/decisions/0001-sqlite#決定) と [隣](./auth-flow.md) と ' +
        '<synapstor://node/01JBQ7Z8Y6X5W4V3T2S1R0QPN2> と [id](01JBQ7Z8Y6X5W4V3T2S1R0QPN0)\n',
    )
    expect(html).toContain('<a href="/n/01JBQ7Z8Y6X5W4V3T2S1R0QPN1" class="wikilink">認証</a>')
    expect(html).toContain(`<a href="/n/01JBQ7Z8Y6X5W4V3T2S1R0QPN2#${encodeURIComponent('決定')}">ADR</a>`)
    expect(html).toContain('<a href="/n/01JBQ7Z8Y6X5W4V3T2S1R0QPN1">隣</a>')
    expect(html).toContain('<a href="/n/01JBQ7Z8Y6X5W4V3T2S1R0QPN2" class="node-ref">')
    expect(html).toContain('<a href="/n/01JBQ7Z8Y6X5W4V3T2S1R0QPN0">id</a>')
  })

  it('まだ無いノードは印を付け、外部と同じ文書のアンカーはそのまま', () => {
    const html = render('[[specs/later]] と [外](https://example.com/x) と [節](#プロセス)\n')
    expect(html).toContain(`<a href="${MISSING_LINK_PREFIX}/specs/later" class="wikilink">specs/later</a>`)
    expect(html).toContain('<a href="https://example.com/x">外</a>')
    expect(html).toContain('<a href="#プロセス">節</a>')
  })
})

describe('GFM の組版', () => {
  it('Alert は日本語の見出しで div.markdown-alert', () => {
    expect(render('> [!WARNING]\n> チケットは 1 回で消える\n')).toBe(
      '<div class="markdown-alert markdown-alert-warning"><p class="markdown-alert-title">注意</p><p>チケットは 1 回で消える</p></div>',
    )
  })

  it('脚注は参照の順に番号を振り、末尾の section.footnotes にまとめる', () => {
    const html = render('本文[^b]と別の注[^a]。\n\n[^a]: 注 A\n[^b]: 注 B\n')
    expect(html).toContain('<sup><a href="#fn-b" id="fnref-b" class="footnote-ref">1</a></sup>')
    expect(html).toContain('<sup><a href="#fn-a" id="fnref-a" class="footnote-ref">2</a></sup>')
    expect(html).toMatch(/<section class="footnotes"><ol>\n<li id="fn-b"><p>注 B <a href="#fnref-b" class="footnote-backref">↩<\/a><\/p><\/li>\n<li id="fn-a">/)
  })

  it('参照リンク・入れ子の箇条書き・タスクリスト・表の揃え', () => {
    const html = render(
      '[仕様][spec] を読む。\n\n[spec]: /architecture/overview "全体"\n\n' +
        '- 親\n  - 子\n    1. 孫\n- [x] 済み\n- [ ] まだ\n\n' +
        '| 欄 | 上限 |\n| :--- | ---: |\n| id | 26 |\n',
    )
    expect(html).toContain('<a href="/n/01JBQ7Z8Y6X5W4V3T2S1R0QPN0" title="全体">仕様</a>')
    expect(html).toContain('<li>親\n<ul>\n<li>子\n<ol>\n<li>孫</li>\n</ol></li>\n</ul></li>')
    expect(html).toContain('<li class="task-list-item"><input type="checkbox" disabled checked> 済み</li>')
    expect(html).toContain('<li class="task-list-item"><input type="checkbox" disabled> まだ</li>')
    expect(html).toContain('<th style="text-align:left">欄</th><th style="text-align:right">上限</th>')
  })

  it('見出しの id はサーバーの outline と同じアンカー（MetaPane の目次から飛べる）', () => {
    expect(render('## 書き込みの流れ\n\n## Hello, World!\n\n## 書き込みの流れ\n')).toBe(
      '<h2 id="書き込みの流れ">書き込みの流れ</h2>\n<h2 id="hello-world">Hello, World!</h2>\n<h2 id="書き込みの流れ-1">書き込みの流れ</h2>',
    )
  })

  it('生の HTML は DOMPurify に任せるため素通し（renderMarkdown が必ず通す）', () => {
    expect(render('<details><summary>開く</summary>中身</details>\n')).toContain('<details><summary>開く</summary>中身</details>')
  })
})
