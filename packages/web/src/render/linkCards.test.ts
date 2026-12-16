import { describe, expect, it } from 'vitest'
import type { LinkCardView } from '@synapstor/shared'

import { linkCardText, youtubeId } from './linkCards'

const view = (over: Partial<LinkCardView>): LinkCardView => ({ url: 'https://qiita.com/a', state: 'ok', provider: 'og', site_name: null, title: null, description: null, author: null, fetched_at: '2026-12-06T00:00:00Z', images: [], media: null, ...over })

describe('リンクカードの文字', () => {
  it('控えが無ければドメインと URL だけ', () => {
    expect(linkCardText('https://www.example.com/x', undefined)).toEqual({ site: 'example.com', title: 'https://www.example.com/x', description: null, host: 'example.com', note: null })
  })

  it('OGP の題名・サイト名・説明を出し、ホストは href から', () => {
    expect(linkCardText('https://qiita.com/a', view({ site_name: 'Qiita', title: '題', description: '説明', url: 'https://evil.example/' }))).toEqual({ site: 'Qiita', title: '題', description: '説明', host: 'qiita.com', note: null })
  })

  it('X は投稿者と本文', () => {
    expect(linkCardText('https://x.com/jack/status/20', view({ provider: 'x', author: 'jack', description: 'hello' }))).toMatchObject({ site: 'X', title: '@jack のポスト', description: 'hello' })
  })

  it('取れなかった・LAN 宛ては理由を添える', () => {
    expect(linkCardText('https://a.example/', view({ state: 'failed' })).note).toBe('内容を取得できませんでした')
    expect(linkCardText('https://nas.local/', view({ state: 'blocked' })).note).toBe('LAN などの宛先なので内容は取得しません')
    expect(linkCardText('https://a.example/', view({ state: 'failed' }), false).note).toBeNull()
  })
})

describe('YouTube の動画の ID', () => {
  it('watch・youtu.be・shorts から 11 文字の ID だけを取り、ほかは null（プレーヤーを組まない）', () => {
    expect(youtubeId('https://www.youtube.com/watch?v=AbCdEfGhIjK&t=10')).toBe('AbCdEfGhIjK')
    expect(youtubeId('https://youtu.be/AbCdEfGhIjK?si=x')).toBe('AbCdEfGhIjK')
    expect(youtubeId('https://m.youtube.com/shorts/AbCdEfGhIjK')).toBe('AbCdEfGhIjK')
    expect(youtubeId('https://www.youtube.com/watch?v=bad/../x')).toBeNull()
    expect(youtubeId('https://www.youtube.com/embed/AbCdEfGhIjK')).toBeNull()
    expect(youtubeId('https://evil.example/watch?v=AbCdEfGhIjK')).toBeNull()
  })
})
