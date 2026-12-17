// リンクカードの中身（decisions §48）の契約: head だけを読み、外の文字を掃除し、X・YouTube は固定の oEmbed で文字だけ取り、
// 反映された書き込みのあとにだけ取りに行き（提案・読むだけでは行かない）、控えを返す。
import { parseActor, type Principal } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'

import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { SafeFetchError, type SafeFetchOptions, type SafeFetchResult } from '../net/safe-fetch.js'
import { SynapstorCore } from '../service/core.js'
import { ManualClock } from '../util/clock.js'
import { cleanText, urlKey } from './clean.js'
import { fetchCard, type Fetcher } from './fetch-card.js'
import { decodeHtml, parseHead } from './parse.js'
import { providerFor, tweetText } from './providers.js'

const owner: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
const agent = parseActor('agent:claude-code')

const html = (s: string, contentType = 'text/html; charset=utf-8'): SafeFetchResult => ({ status: 200, url: 'https://x.test/', contentType, body: Buffer.from(s) })

describe('head の読み取り', () => {
  it('OGP を優先し、無ければ title と description', () => {
    expect(parseHead('<head><meta property="og:title" content="記事 &amp; 題"><meta property="og:site_name" content=\'Qiita\'><meta name="description" content="説明"><title>別</title></head>')).toEqual({ site_name: 'Qiita', title: '記事 & 題', description: '説明', image: null, video: false })
    expect(parseHead('<html><head><title>素の題</title></head><body><meta property="og:title" content="本文の中"></body>')).toEqual({ site_name: null, title: '素の題', description: null, image: null, video: false })
  })

  it('Shift_JIS のページを読める', () => {
    const sjis = Buffer.from([0x3c, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e, 0x93, 0xfa, 0x96, 0x7b, 0x3c, 0x2f, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e]) // <title>日本</title>
    expect(parseHead(decodeHtml(sjis, 'text/html; charset=Shift_JIS')).title).toBe('日本')
  })
})

describe('外の文字の掃除', () => {
  it('bidi・制御文字・ゼロ幅を落とし、空白をつめ、長さで切る', () => {
    expect(cleanText('a‮gnp.exe\u0000​  b\n\tc', 100)).toBe('agnp.exe b c')
    expect(cleanText('あいうえお', 3)).toBe('あい…')
    expect(cleanText('   ', 10)).toBeNull()
  })

  it('URL のキーはフラグメントを落とす', () => {
    expect(urlKey('https://example.com/a?b=1#c')).toBe('https://example.com/a?b=1')
    expect(urlKey('javascript:alert(1)')).toBeNull()
  })
})

describe('サイト別', () => {
  it('X と YouTube は固定の oEmbed、ほかはページ', () => {
    expect(providerFor('https://twitter.com/jack/status/20').fetchUrl).toBe('https://publish.x.com/oembed?url=https%3A%2F%2Fx.com%2Fjack%2Fstatus%2F20&omit_script=1&dnt=true')
    expect(providerFor('https://youtu.be/abc').provider).toBe('youtube')
    expect(providerFor('https://x.com/jack').provider).toBe('og')
    expect(providerFor('https://qiita.com/a').provider).toBe('og')
  })

  it('X は oEmbed の html を描かず、本文の文字だけを取り出す', async () => {
    const fetcher: Fetcher = async () => ({ ...html(JSON.stringify({ author_name: 'jack', html: '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">just setting up my <a href="x">twttr</a> &amp; more</p>&mdash; jack (@jack) <a href="y">March 21, 2006</a></blockquote>' })), contentType: 'application/json' })
    expect(await fetchCard('https://x.com/jack/status/20', {}, fetcher)).toMatchObject({ state: 'ok', provider: 'x', author: 'jack', description: 'just setting up my twttr & more', site_name: 'X' })
    // 入れ子のタグや閉じない `<` が混ざっても `<script` 断片を残さない
    expect(tweetText('<p>a<scr<script>ipt>b<br/>c<script</p>')).toBe('aiptb c')
  })

  it('HTML でない・失敗・LAN 宛ては中身を持たない', async () => {
    expect(await fetchCard('https://example.com/a.pdf', {}, async () => html('%PDF', 'application/pdf'))).toMatchObject({ state: 'failed', error_code: 'not_html', title: null })
    expect(await fetchCard('https://example.com/', {}, async () => ({ ...html(''), status: 404 }))).toMatchObject({ state: 'failed', error_code: 'http_404' })
    expect(
      await fetchCard('https://evil.example/', {}, async () => {
        throw new SafeFetchError('blocked', 'LAN')
      }),
    ).toMatchObject({ state: 'blocked', error_code: 'blocked' })
  })
})

describe('取得の列', () => {
  function setup() {
    const clock = new ManualClock()
    const calls: Array<{ url: string; options: SafeFetchOptions }> = []
    const fetcher: Fetcher = async (url, options) => {
      calls.push({ url, options })
      return html(`<head><meta property="og:title" content="題 ${url}"></head>`)
    }
    const repos = openSqliteRepositories(':memory:')
    const core = new SynapstorCore({ repos, clock, rateLimit: false, linkCards: { fetcher, denyHosts: ['kb.example.org'] } })
    core.linkCards.collect() // 位置を決める（起動前の書き込みは取りに行かない）
    return { core, calls, clock }
  }

  it('反映された書き込みのあとに URL だけの段落を取りに行き、控えを返す', async () => {
    const { core, calls } = setup()
    core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: '前\n\nhttps://qiita.com/a/items/1#x\n\n文中の https://example.com/inline は取らない\n\n<https://example.com/escaped>', status: 'active' })
    expect(core.linkCards.collect()).toBe(1)
    await core.linkCards.drain()
    expect(calls.map((c) => c.url)).toEqual(['https://qiita.com/a/items/1'])
    expect(calls[0]!.options.denyHosts).toEqual(['kb.example.org'])
    const res = core.listLinkCards(owner, ['https://qiita.com/a/items/1#x', 'https://example.com/none'])
    expect(res.enabled).toBe(true)
    expect(res.items).toMatchObject([{ url: 'https://qiita.com/a/items/1#x', state: 'ok', title: '題 https://qiita.com/a/items/1' }])
  })

  it('期限内は取り直さず、人の取り直しは期限内でも取る（1 分に 1 回）', async () => {
    const { core, calls, clock } = setup()
    const n = core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'https://example.com/a', status: 'active' })
    core.linkCards.collect()
    await core.linkCards.drain()
    core.proposeMutation(agent, { ref: n.node.id, base_rev: n.node.rev, reason: 'r', tldr_unchanged_ack: true, ops: [{ op: 'append', text: '\n\nhttps://example.com/b' }] })
    core.linkCards.collect()
    await core.linkCards.drain()
    expect(calls.map((c) => c.url)).toEqual(['https://example.com/a', 'https://example.com/b'])
    expect(core.refreshLinkCards(owner, '/notes/a').queued).toBe(2)
    await core.linkCards.drain()
    expect(core.refreshLinkCards(owner, '/notes/a').queued).toBe(0)
    clock.advance(61_000)
    expect(core.refreshLinkCards(owner, '/notes/a').queued).toBe(2)
    await core.linkCards.drain()
  })

  it('読むだけ・エージェントからは取得も控えの読み取りもできない', async () => {
    const { core, calls } = setup()
    core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'https://example.com/a', status: 'active' })
    core.listLinkCards(owner, ['https://example.com/zzz'])
    expect(() => core.listLinkCards(agent, ['https://example.com/a'])).toThrow(/Web/)
    expect(() => core.refreshLinkCards(agent, '/notes/a')).toThrow(/Web/)
    expect(calls).toEqual([])
  })
})
