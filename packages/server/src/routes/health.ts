// 整理の点検（KB の健康診断、decisions §50）の入口。読むだけなので /api の認証の後ろに置き、エージェントのトークンでも読める
// （CLI の `synapstor health` を CI や定期実行から呼ぶため）。直すのは各ノードのふつうの書き込み・提案で、ここには書く道を作らない。
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'

export function mountHealth(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/health', (c) => c.json(core.healthReport(c.get('auth').principal, c.req.query())))
}
