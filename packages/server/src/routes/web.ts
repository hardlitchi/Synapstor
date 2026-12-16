// Web 配信（画面のビルドの静的ファイルと SPA の殻）と、どれにも当たらなかった要求の 404。
// createApp の最後に載せる（app.get('*') より後ろの経路には届かないため）。
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { notFoundRoute } from '../errors.js'

export function mountWeb(app: Hono<AppEnv>, ctx: AppContext): void {
  const { site } = ctx
  app.get('*', (c) => {
    const response = site?.serve(new URL(c.req.url).pathname, (c.req.header('accept') ?? '').includes('text/html'))
    if (response) return response
    if (!site && new URL(c.req.url).pathname === '/') {
      // 画面を build していないときに真っ白や JSON の 404 を見せず、何をすればよいかを示す
      return c.html(
        '<!doctype html><meta charset="utf-8"><title>Synapstor</title>' +
          '<p>Web 画面がビルドされていません。<code>npm run build -w @synapstor/web</code> を実行してから serve を起動し直してください。</p>',
        404,
      )
    }
    throw notFoundRoute(new URL(c.req.url).pathname)
  })
  app.all('*', (c) => {
    throw notFoundRoute(new URL(c.req.url).pathname)
  })
}
