// ピン（decisions §45）の入口。Web の client は GET / POST だけを使うので、外すのも POST（…/unpin）。
// 置く・外すは人の Web（Cookie）だけ。エージェントのトークンからは読むだけ（常に空）。
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { requireHumanCookie } from './common.js'

export function mountPins(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/pins', (c) => c.json(core.listPins(c.get('auth').principal)))
  app.post('/api/pins/:id', (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    return c.json(core.pinNode(auth.principal, c.req.param('id')))
  })
  app.post('/api/pins/:id/unpin', (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    return c.json(core.unpinNode(auth.principal, c.req.param('id')))
  })
}
