// 変更の通知（SSE、GET /api/events）。ChangeFeed（../events.ts）を購読して、change・session・心拍を流す。
// /api の認証の後に載せる。心拍ごとに資格情報を確かめ直し、終わっていたら閉じる。
import type { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'

import { authenticateBearer, webSessionActive } from '../auth.js'
import type { AppContext, AppEnv } from '../context.js'
import type { FeedEvent } from '../events.js'

export function mountEvents(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, sessionLifetime, feed, heartbeatMs } = ctx
  app.get('/api/events', (c) => {
    const auth = c.get('auth')
    const header = c.req.header('authorization')
    /**
     * 開いたままの流れが、まだ同じ資格情報で許されるか。接続のときの認証だけだと、ログアウト・ほかの端末のログアウト・
     * トークンの取り消し・最長の寿命の後も、流れが変更を送り続けてしまう。期限を延ばさない確かめかたにする
     * （開いているだけでセッションが延び続けないように）。
     */
    const stillAuthorized = (): boolean =>
      auth.via === 'cookie'
        ? auth.session !== undefined && webSessionActive(core, auth.session.idSha256, sessionLifetime)
        : authenticateBearer(core, header, { touch: false })?.token?.id === auth.token?.id
    const lastEventId = c.req.header('last-event-id') ?? c.req.query('since')
    const resumeFrom = lastEventId !== undefined && /^\d+$/.test(lastEventId) ? Number(lastEventId) : null
    // nginx はこのヘッダで応答のバッファリングを止める。溜められると通知が届かず、
    // 心拍も止まって見えるため（設定側の proxy_buffering off と二重にしておく）
    c.header('x-accel-buffering', 'no')
    c.header('cache-control', 'no-cache')
    return streamSSE(c, async (stream) => {
      const queue: Array<FeedEvent | 'ping'> = []
      let wake: (() => void) | null = null
      let closed = false
      const push = (item: FeedEvent | 'ping') => {
        queue.push(item)
        wake?.()
      }
      // 先に購読してから再送する。逆だと、再送と購読の間に入った変更を落とすため。重複は seq で捨てる
      const unsubscribe = feed.subscribe(push)
      const heartbeat = setInterval(() => push('ping'), heartbeatMs)
      heartbeat.unref()
      stream.onAbort(() => {
        closed = true
        wake?.()
      })
      let lastSeq = resumeFrom ?? feed.latestSeq
      try {
        await stream.writeSSE({ event: 'ready', data: JSON.stringify({ seq: lastSeq }), retry: 3000 })
        if (resumeFrom !== null) {
          for (const entry of feed.replaySince(resumeFrom)) {
            await stream.writeSSE({ event: 'change', id: String(entry.seq), data: JSON.stringify(entry) })
            lastSeq = Math.max(lastSeq, entry.seq)
          }
        }
        while (!closed) {
          while (queue.length > 0 && !closed) {
            const item = queue.shift()!
            if (item === 'ping') {
              // 心拍ごとに確かめ直す。終わっていたら閉じる（ブラウザは繋ぎ直し、そこで 401 を受けてログインの画面へ移る）
              if (!stillAuthorized()) {
                closed = true
                break
              }
              await stream.write(': ping\n\n')
            } else if (item.type === 'change') {
              if (item.entry.seq <= lastSeq) continue
              lastSeq = item.entry.seq
              await stream.writeSSE({ event: 'change', id: String(item.entry.seq), data: JSON.stringify(item.entry) })
            } else {
              await stream.writeSSE({ event: 'session', data: JSON.stringify(item.session) })
            }
          }
          if (closed) break
          await new Promise<void>((resolve) => {
            wake = resolve
          })
          wake = null
        }
      } finally {
        clearInterval(heartbeat)
        unsubscribe()
      }
    })
  })
}
