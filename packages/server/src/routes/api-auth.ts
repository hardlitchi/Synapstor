// /api の認証のミドルウェア（authenticateRequest と、Cookie での書き込みに Origin を求める検査）。
// これより前に載せた /api は未認証で開き、後に載せた /api は認証が要る。createApp の 2 つの塊の境目。
import { SynapstorError } from '@synapstor/shared'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { SAFE_METHODS } from './common.js'

export function mountApiAuth(app: Hono<AppEnv>, ctx: AppContext): void {
  const { authenticateRequest, afterWrite } = ctx
  app.use('/api/*', async (c, next) => {
    const auth = authenticateRequest(c)
    // Cookie での書き込みは Origin を必須にする。SameSite=Strict に加え、Origin を付けない
    // 古いブラウザや拡張機能経由の CSRF も通さないため（Bearer は自動では付かないので不要）
    if (auth.via === 'cookie' && !SAFE_METHODS.has(c.req.method) && !c.req.header('origin')) {
      throw new SynapstorError('FORBIDDEN', 'Cookie での書き込みには Origin ヘッダが必要です', 'Send the request from the Synapstor web UI.')
    }
    c.set('auth', auth)
    await next()
    // 書けたら SSE とミラーへ知らせる（読み取りでは何もしない）
    if (!SAFE_METHODS.has(c.req.method) && c.res.status < 400) afterWrite()
  })
}
