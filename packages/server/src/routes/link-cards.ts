// リンクカード（decisions §48）の入口。控えを返すだけの GET と、人が Web で押す取り直し。
// どちらもリンク先へは行かない（取りに行くのは書き込みの後の列だけ）。読むだけの接続・閲覧で外への通信を起こさせないため。
import { LINK_CARD_QUERY_MAX, SynapstorError } from '@synapstor/shared'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'

import type { Context, Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { parseRange } from '../files.js'
import { readJson, requireHumanCookie } from './common.js'

export function mountLinkCards(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/link-cards', (c) => {
    const urls = c.req.queries('url') ?? []
    if (urls.length > LINK_CARD_QUERY_MAX || urls.some((u) => u.length > 2048)) {
      throw new SynapstorError('VALIDATION_FAILED', `url は ${LINK_CARD_QUERY_MAX} 件まで、1 件 2048 文字までです`, `Send at most ${LINK_CARD_QUERY_MAX} url parameters of up to 2048 characters.`)
    }
    return c.json(core.listLinkCards(c.get('auth').principal, urls))
  })
  // 画像（decisions §48 の 2026-12-07 の追記）。名前は sha256 なので中身が変わらず、長く覚えさせてよい。
  // 種類は中身で決め直し、万一 HTML として読まれても動かないよう添付と同じ sandbox の CSP を付ける
  app.get('/api/link-cards/images/:sha', (c) => {
    const image = core.linkCards.readImage(c.req.param('sha'))
    if (!image) throw new SynapstorError('NOT_FOUND', '画像が見つかりません', 'The image may have been pruned. Refresh the link cards of the node.')
    return c.body(new Uint8Array(image.bytes), 200, {
      'content-type': image.mime,
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
      'cache-control': 'private, max-age=86400, immutable',
      'x-content-type-options': 'nosniff',
    })
  })
  // 動画（X の投稿の動画・GIF、§48 の 2026-12-08 の追記）。iPhone の Safari は Range（206）が無いと再生しないので添付と同じく受ける
  const serveVideo = (c: Context<AppEnv>) => {
    const sha = c.req.param('sha') ?? ''
    const file = core.linkCards.videoFile(sha)
    if (!file) throw new SynapstorError('NOT_FOUND', '動画が見つかりません', 'The video may have been pruned. Refresh the link cards of the node.')
    const etag = `"${sha}"`
    const headers: Record<string, string> = {
      'content-type': 'video/mp4',
      'content-security-policy': "default-src 'none'; media-src 'self'; sandbox; frame-ancestors 'none'",
      'cache-control': 'private, max-age=86400, immutable',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      etag,
      'accept-ranges': 'bytes',
    }
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers)
    const ifRange = c.req.header('if-range')
    const rangeHeader = ifRange === undefined || ifRange === etag ? c.req.header('range') : undefined
    const range = rangeHeader ? parseRange(rangeHeader, file.size) : null
    if (range === 'unsatisfiable') return c.body(null, 416, { ...headers, 'content-range': `bytes */${file.size}` })
    const isHead = c.req.method === 'HEAD'
    if (range) {
      const partial = { ...headers, 'content-range': `bytes ${range.start}-${range.end}/${file.size}`, 'content-length': String(range.end - range.start + 1) }
      if (isHead) return c.body(null, 206, partial)
      return new Response(Readable.toWeb(createReadStream(file.path, range)) as ReadableStream, { status: 206, headers: partial })
    }
    const full = { ...headers, 'content-length': String(file.size) }
    if (isHead) return c.body(null, 200, full)
    return new Response(Readable.toWeb(createReadStream(file.path)) as ReadableStream, { status: 200, headers: full })
  }
  app.on(['GET', 'HEAD'], '/api/link-cards/videos/:sha', serveVideo)
  app.post('/api/link-cards/refresh', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const body = (await readJson(c)) as { node_id?: unknown } | null
    if (typeof body?.node_id !== 'string' || body.node_id === '') {
      throw new SynapstorError('VALIDATION_FAILED', 'node_id を指定してください', 'Send {"node_id": "<ULID or path>"}.')
    }
    return c.json(core.refreshLinkCards(auth.principal, body.node_id))
  })
}
