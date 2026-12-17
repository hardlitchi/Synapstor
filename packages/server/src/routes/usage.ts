// 読まれ方（decisions §57）の入口。読んだことの記録（POST …/read）は人の Web（Cookie）がノードを開いたときだけ。
// エージェントの読みは MCP の fetch_node の中で数えるので、ここからは数えさせない（トークンで水増しできないように）。
import { UsageQuery } from '@synapstor/shared'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { parseQuery, requireHuman, requireHumanCookie, requireUlid } from './common.js'

export function mountUsage(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  // 見るのは人だけ（人のトークンでも読める。CLI で月に 1 回数えるような使い方を塞がない）
  app.get('/api/usage', (c) => {
    const auth = c.get('auth')
    requireHuman(auth)
    return c.json(core.usageReport(auth.principal, parseQuery(UsageQuery, c.req.query())))
  })
  app.get('/api/nodes/:id/usage', (c) => {
    requireHuman(c.get('auth'))
    const id = requireUlid(c.req.param('id'), 'ノード')
    return c.json(core.nodeUsage(c.get('auth').principal, id, parseQuery(UsageQuery, c.req.query())))
  })
  app.post('/api/nodes/:id/read', (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const id = requireUlid(c.req.param('id'), 'ノード')
    return c.json(core.recordWebRead(auth.principal, id))
  })
}
