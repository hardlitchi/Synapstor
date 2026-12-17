// 本文の添付の見分け。DOM の要らない部分だけを node で確かめる（decisions §19: UI テストは書かない）。
import { describe, expect, it } from 'vitest'

import { markdownToHtml } from './markdownHtml'
import { chunkIds, classifyImageSource, deferImageSources, DEFERRED_SRC_ATTR, formatBytes, joinInsertion } from './attachments'

const ORIGIN = 'https://synapstor.example'
const ID = '01JABCDEFGHJKMNPQRSTVWXYZ0'

describe('deferImageSources', () => {
  it('img の src を読み込まれない属性に付け替える', () => {
    const out = deferImageSources(`<p><img src="/api/nodes" alt="x"></p>`)
    expect(out).toBe(`<p><img ${DEFERRED_SRC_ATTR}="/api/nodes" alt="x"></p>`)
    expect(out).not.toMatch(/\ssrc=/)
  })

  it('属性の値に > や src= があっても img の終わりや src と取り違えない', () => {
    const out = deferImageSources(`<img alt="a > b src=&quot;x&quot;" title="t" src="/files/${ID}/a.png">`)
    expect(out).toBe(`<img alt="a > b src=&quot;x&quot;" title="t" ${DEFERRED_SRC_ATTR}="/files/${ID}/a.png">`)
  })

  it('文字としての <img は触らない（エスケープ済み）', () => {
    expect(deferImageSources('<p>&lt;img src="x"&gt;</p>')).toBe('<p>&lt;img src="x"&gt;</p>')
  })

  it('markdown-core の出力にかけると src が 1 つも残らない', () => {
    // markdown-core の組み立ての形に依存しているので、組み合わせでも確かめる（DOMPurify は node では動かないので通さない）
    const html = markdownToHtml(`![a](/files/${ID}/a.png) ![b](https://x.example/b.png) <img alt="q>r" src="/api/x">`, { nodeIdForPath: () => null })
    const out = deferImageSources(html)
    expect(out).not.toMatch(/<img[^>]*\ssrc=/)
    expect(out.match(new RegExp(DEFERRED_SRC_ATTR, 'g'))?.length).toBe(3)
  })
})

describe('classifyImageSource', () => {
  it('添付の URL は id だけを取り出す', () => {
    expect(classifyImageSource(`/files/${ID}/a.png`, ORIGIN)).toEqual({ type: 'file', id: ID })
    expect(classifyImageSource(`/files/${ID}`, ORIGIN)).toEqual({ type: 'file', id: ID })
    expect(classifyImageSource(`${ORIGIN}/files/${ID}/a.png`, ORIGIN)).toEqual({ type: 'file', id: ID })
  })

  it('同じ origin の添付でないものは描かない', () => {
    expect(classifyImageSource('/api/nodes', ORIGIN)).toEqual({ type: 'blocked' })
    // ルートからのパスはノードを指す（画面はリンクにする、decisions §46）
    expect(classifyImageSource('/shop/architecture#x', ORIGIN)).toEqual({ type: 'node', path: '/shop/architecture' })
    expect(classifyImageSource('//evil.example/x', ORIGIN)).toEqual({ type: 'external', url: 'https://evil.example/x' })
    expect(classifyImageSource(`/files/${ID}/../x`, ORIGIN)).toEqual({ type: 'blocked' })
    expect(classifyImageSource(`files/${ID}/a.png`, ORIGIN)).toEqual({ type: 'blocked' })
    expect(classifyImageSource('data:image/png;base64,AAAA', ORIGIN)).toEqual({ type: 'blocked' })
    expect(classifyImageSource('javascript:alert(1)', ORIGIN)).toEqual({ type: 'blocked' })
  })

  it('別の origin は外部の画像', () => {
    expect(classifyImageSource('https://x.example/a.png', ORIGIN)).toEqual({ type: 'external', url: 'https://x.example/a.png' })
    expect(classifyImageSource('//x.example/a.png', ORIGIN)).toEqual({ type: 'external', url: 'https://x.example/a.png' })
    expect(classifyImageSource(`https://x.example/files/${ID}/a.png`, ORIGIN).type).toBe('external')
  })
})

describe('formatBytes', () => {
  it('1024 区切りで単位を付ける', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(50 * 1024 * 1024)).toBe('50 MB')
    expect(formatBytes(-1)).toBe('—')
  })
})

describe('chunkIds', () => {
  it('重なりを除いて上限ごとに分ける', () => {
    const ids = Array.from({ length: 85 }, (_, i) => `id${i}`)
    const chunks = chunkIds([...ids, 'id0'])
    expect(chunks.map((c) => c.length)).toEqual([40, 40, 5])
  })
})

describe('joinInsertion', () => {
  it('行の途中なら前後に改行を足し、複数は改行で区切る', () => {
    expect(joinInsertion('abc', 'def', ['![a](x)', '![b](y)'])).toBe('\n![a](x)\n![b](y)\n')
    expect(joinInsertion('abc\n', '\ndef', ['![a](x)'])).toBe('![a](x)')
    expect(joinInsertion('', '', ['![a](x)'])).toBe('![a](x)')
    expect(joinInsertion('a', 'b', [])).toBe('')
  })
})
