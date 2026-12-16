// 接続トークン（api_tokens）の一覧と所有者の設定・変更（decisions §30）。
// /api の認証の後に載せる。人の Web（Cookie）だけ。所有者の変更はオーナーだけ（core が見る）。
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { readJson, requireHumanCookie, requireUlid } from './common.js'

export function mountTokens(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx

  app.get('/api/tokens', (c) => {
    const auth = requireHumanCookie(c.get('auth'))
    return c.json(core.listTokens(auth.principal))
  })

  app.post('/api/tokens/:id/owner', async (c) => {
    const auth = requireHumanCookie(c.get('auth'))
    const id = requireUlid(c.req.param('id'), '接続トークン')
    return c.json(core.updateTokenOwner(auth.principal, id, (await readJson(c)) as never))
  })
}
