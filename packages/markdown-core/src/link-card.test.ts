import { describe, expect, it } from 'vitest'

import { parseBody } from './analyze.js'
import { renderHtml } from './html.js'
import { extractCardUrls, LINK_CARD_MAX_PER_BODY } from './link-card.js'
import { rebuildMarkdown } from './roundtrip.js'

const html = (body: string) => renderHtml(parseBody(body).blocks)

describe('リンクカードの判定', () => {
  it('段落が裸の URL だけならカードにする', () => {
    expect(extractCardUrls('前の段落\n\nhttps://qiita.com/a/items/1\n\n後ろ')).toEqual(['https://qiita.com/a/items/1'])
    expect(html('https://example.com/x')).toBe('<p class="md-card"><a href="https://example.com/x">https://example.com/x</a></p>')
  })

  it('前後の空白は許す', () => {
    expect(extractCardUrls('  https://example.com/x  ')).toEqual(['https://example.com/x'])
  })

  it('<url>・[文字](url)・文中の URL・www.・http(s) 以外はカードにしない', () => {
    for (const body of ['<https://example.com>', '[題](https://example.com)', '見て https://example.com', 'https://a.example https://b.example', 'www.example.com', 'synapstor://node/01ABC', 'mailto:a@example.com']) {
      expect(extractCardUrls(body), body).toEqual([])
      expect(html(body), body).not.toContain('md-card')
    }
  })

  it('リスト・引用・見出しの中はカードにしない', () => {
    for (const body of ['- https://example.com', '1. https://example.com', '> https://example.com', '# https://example.com']) {
      expect(extractCardUrls(body), body).toEqual([])
    }
  })

  it('型の印が真上にある段落はカードにしない', () => {
    expect(extractCardUrls('<!-- style: note -->\nhttps://example.com')).toEqual([])
  })

  it('重複は 1 つ、上限を超えた分はリンクのまま', () => {
    const urls = Array.from({ length: LINK_CARD_MAX_PER_BODY + 3 }, (_, i) => `https://example.com/${i}`)
    const body = [...urls, urls[0]].join('\n\n')
    expect(extractCardUrls(body)).toEqual(urls.slice(0, LINK_CARD_MAX_PER_BODY))
    expect(html(body).match(/md-card/g)?.length).toBe(LINK_CARD_MAX_PER_BODY)
  })

  it('原文は変わらない（往復）', () => {
    const body = 'a\n\nhttps://example.com/x?y=1\n\n<https://example.com>\n'
    expect(rebuildMarkdown(body)).toBe(body)
  })
})
