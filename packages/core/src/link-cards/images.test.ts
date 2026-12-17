// リンクカードの画像（decisions §48 の 2026-12-07 の追記）の契約: 中身で種類を決め、剥がせない形式・巨大な寸法・大きすぎる応答を断り、
// X は窓口から写真と動画の表紙を、ページは og:image を取り、控えから指されなくなった画像を消す。
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseActor, type Principal } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'

import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import type { SafeFetchResult } from '../net/safe-fetch.js'
import { SynapstorCore } from '../service/core.js'
import { ManualClock } from '../util/clock.js'
import { fetchCard, imageUrl, parseSyndication, type Fetcher } from './fetch-card.js'
import { LINK_CARD_IMAGE_MAX_BYTES, LinkCardImageStore } from './images.js'
import { LinkCardVideoStore } from './videos.js'
import { LINK_CARD_VIDEO_MAX_BYTES } from '@synapstor/shared'
import { parseHead } from './parse.js'
import { syndicationToken } from './providers.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
/** ftyp だけの MP4（sniff が video/mp4 と判じる最小の形）。 */
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.from([0, 0, 2, 0]), Buffer.from('isommp41'), Buffer.alloc(32)])
const owner: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })
const agent = parseActor('agent:claude-code')

const dirs: string[] = []
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'link-card-images-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const res = (body: Buffer | string, contentType = 'text/html', url = 'https://x.test/'): SafeFetchResult => ({ status: 200, url, contentType, body: Buffer.isBuffer(body) ? body : Buffer.from(body) })

describe('画像の置き場', () => {
  it('PNG を置き、同じ中身は 1 つにし、sha256 の名前だけで読む', () => {
    const store = new LinkCardImageStore(join(tmp(), 'images'))
    const a = store.save(new Uint8Array(PNG))
    expect(a).toMatchObject({ mime: 'image/png', width: 1, height: 1 })
    expect(store.save(new Uint8Array(PNG))?.sha256).toBe(a!.sha256)
    expect(store.read(a!.sha256)?.length).toBeGreaterThan(0)
    expect(store.read('../etc/passwd')).toBeNull()
  })

  it('GIF・SVG・HTML・巨大な寸法は置かない', () => {
    const store = new LinkCardImageStore(tmp())
    expect(store.save(new Uint8Array(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1')))).toBeNull()
    expect(store.save(new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBeNull()
    expect(store.save(new Uint8Array(Buffer.from('<html><script>alert(1)</script>')))).toBeNull()
    const huge = Buffer.from(PNG)
    huge.writeUInt32BE(100_000, 16)
    huge.writeUInt32BE(100_000, 20)
    expect(store.save(new Uint8Array(huge))).toBeNull()
  })

  it('大きすぎる応答は捨てる', async () => {
    const store = new LinkCardImageStore(tmp())
    const fetcher: Fetcher = async () => res(Buffer.concat([PNG, Buffer.alloc(LINK_CARD_IMAGE_MAX_BYTES)]), 'image/png')
    expect(await store.fetchAndStore('https://img.example/a.png', fetcher, {})).toBeNull()
  })

  it('指されていない画像を消す', () => {
    const dir = tmp()
    const store = new LinkCardImageStore(dir)
    const a = store.save(new Uint8Array(PNG))!
    expect(store.prune(new Set([a.sha256]))).toBe(0)
    expect(store.prune(new Set())).toBe(1)
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('画像の URL の取り出し', () => {
  it('og:image を相対でも解決し、https だけ。サイト別はホストを絞る', () => {
    expect(parseHead('<head><meta property="og:image" content="/img/a.png"><meta property="og:type" content="video.other"></head>')).toMatchObject({ image: '/img/a.png', video: true })
    expect(imageUrl('/img/a.png', 'https://qiita.com/x', 'og')).toBe('https://qiita.com/img/a.png')
    expect(imageUrl('http://qiita.com/a.png', 'https://qiita.com/', 'og')).toBeNull()
    expect(imageUrl('https://evil.example/a.jpg', 'https://pbs.twimg.com/', 'x')).toBeNull()
    expect(imageUrl('https://pbs.twimg.com/media/a.jpg', 'https://pbs.twimg.com/', 'x')).toBe('https://pbs.twimg.com/media/a.jpg')
  })

  it('X の窓口の応答から本文・投稿者・写真・動画の表紙を取り出す', () => {
    expect(
      parseSyndication({
        text: '写真です https://t.co/abc',
        user: { screen_name: 'jack' },
        mediaDetails: [
          { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/1.jpg' },
          {
            type: 'video',
            media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/2.jpg',
            video_info: {
              variants: [
                { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/2.m3u8' },
                { content_type: 'video/mp4', bitrate: 256000, url: 'https://video.twimg.com/2-320.mp4' },
                { content_type: 'video/mp4', bitrate: 10368000, url: 'https://video.twimg.com/2-1080.mp4' },
                { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/2-720.mp4' },
                { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/2-480.mp4' },
                { content_type: 'video/mp4', bitrate: 2000000, url: 'https://evil.example/2.mp4' },
              ],
            },
          },
          { type: 'photo', media_url_https: 'https://evil.example/3.jpg' },
          { type: 'animated_gif', media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/4.jpg', video_info: { variants: [{ content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/4.mp4' }] } },
        ],
      }),
    ).toEqual({
      text: '写真です',
      author: 'jack',
      image_urls: ['https://pbs.twimg.com/media/1.jpg', 'https://pbs.twimg.com/ext_tw_video_thumb/2.jpg', 'https://pbs.twimg.com/tweet_video_thumb/4.jpg'],
      // 720p を先に、25MB を超えたときの 480p を後ろに。1080p・HLS・別のホストは取らない
      video_urls: [null, { urls: ['https://video.twimg.com/2-720.mp4', 'https://video.twimg.com/2-480.mp4'], loop: false }, { urls: ['https://video.twimg.com/tweet_video/4.mp4'], loop: true }],
      media: 'video',
    })
    expect(parseSyndication({ foo: 1 })).toBeNull()
    expect(syndicationToken('20')).toMatch(/^[0-9a-z]+$/)
  })

  it('X の窓口が使えなければ oEmbed に戻る', async () => {
    const fetcher: Fetcher = async (url) => {
      if (url.startsWith('https://cdn.syndication.twimg.com/')) return { ...res('', 'application/json'), status: 404 }
      return res(JSON.stringify({ author_name: 'jack', html: '<blockquote><p>hello</p></blockquote>' }), 'application/json')
    }
    expect(await fetchCard('https://x.com/jack/status/20', {}, fetcher)).toMatchObject({ provider: 'x', description: 'hello', image_urls: [], media: null })
  })
})

describe('取得の列と画像', () => {
  it('書き込みの後に og:image を取って置き場から配り、控えに載せる', async () => {
    const clock = new ManualClock()
    const fetcher: Fetcher = async (url) => (url.endsWith('.png') ? res(PNG, 'image/png', url) : res('<head><meta property="og:title" content="題"><meta property="og:image" content="https://img.example/a.png"></head>', 'text/html', url))
    const repos = openSqliteRepositories(':memory:')
    const core = new SynapstorCore({ repos, clock, rateLimit: false, linkCards: { fetcher, imageDir: tmp() } })
    core.linkCards.collect()
    core.createNode(agent, { path: '/notes/a', kind: 'memory', tldr: 'a', body: 'https://example.com/a', status: 'active' })
    core.linkCards.collect()
    await core.linkCards.drain()
    const [card] = core.listLinkCards(owner, ['https://example.com/a']).items
    expect(card).toMatchObject({ title: '題', media: 'photo', images: [{ width: 1, height: 1 }] })
    const sha = card!.images[0]!.url.split('/').pop()!
    expect(core.linkCards.readImage(sha)?.mime).toBe('image/png')
  })
})

describe('動画（2026-12-08 の追記）', () => {
  it('MP4 だけを置き、QuickTime・HTML は断り、大きすぎるものは次の候補へ', async () => {
    const store = new LinkCardVideoStore(tmp())
    expect(store.save(new Uint8Array(Buffer.from('<html></html>')))).toBeNull()
    const mov = Buffer.from(MP4)
    mov.write('qt  ', 8, 'latin1')
    expect(store.save(new Uint8Array(mov))).toBeNull()
    const tried: string[] = []
    const fetcher: Fetcher = async (url, options) => {
      tried.push(url)
      expect(options.maxBytes).toBe(LINK_CARD_VIDEO_MAX_BYTES + 1)
      return url.endsWith('big.mp4') ? res(Buffer.alloc(LINK_CARD_VIDEO_MAX_BYTES + 1), 'video/mp4', url) : res(MP4, 'video/mp4', url)
    }
    const sha = await store.fetchAndStore(['https://video.twimg.com/big.mp4', 'https://video.twimg.com/small.mp4'], fetcher, {})
    expect(tried).toEqual(['https://video.twimg.com/big.mp4', 'https://video.twimg.com/small.mp4'])
    expect(sha).toMatch(/^[0-9a-f]{64}$/)
    expect(store.pathOf(sha!)?.size).toBe(MP4.length)
    expect(store.pathOf('../etc/passwd')).toBeNull()
    expect(store.prune(new Set())).toBe(1)
    expect(store.pathOf(sha!)).toBeNull()
  })

  it('X の投稿の動画を取り込み、控えに video_url と loop を載せる', async () => {
    const clock = new ManualClock()
    const fetcher: Fetcher = async (url) => {
      if (url.startsWith('https://cdn.syndication.twimg.com/')) {
        return res(
          JSON.stringify({
            text: '動画',
            user: { screen_name: 'jack' },
            mediaDetails: [{ type: 'video', media_url_https: 'https://pbs.twimg.com/thumb.png', video_info: { variants: [{ content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/v.mp4' }] } }],
          }),
          'application/json',
          url,
        )
      }
      if (url === 'https://pbs.twimg.com/thumb.png') return res(PNG, 'image/png', url)
      if (url === 'https://video.twimg.com/v.mp4') return res(MP4, 'video/mp4', url)
      return { ...res(''), status: 404 }
    }
    const repos = openSqliteRepositories(':memory:')
    const core = new SynapstorCore({ repos, clock, rateLimit: false, linkCards: { fetcher, imageDir: tmp(), videoDir: tmp() } })
    core.linkCards.collect()
    core.createNode(agent, { path: '/notes/v', kind: 'memory', tldr: 'v', body: 'https://x.com/jack/status/20', status: 'active' })
    core.linkCards.collect()
    await core.linkCards.drain()
    const [card] = core.listLinkCards(owner, ['https://x.com/jack/status/20']).items
    expect(card).toMatchObject({ provider: 'x', media: 'video', images: [{ loop: false }] })
    const videoUrl = card!.images[0]!.video_url!
    expect(videoUrl).toMatch(/^\/api\/link-cards\/videos\/[0-9a-f]{64}$/)
    expect(core.linkCards.videoFile(videoUrl.split('/').pop()!)?.size).toBe(MP4.length)
  })
})
