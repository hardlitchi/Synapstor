// 版・差分の入口（版の一覧・1 つの版・2 つの版の差分）。読むだけ。/api の認証の後に載せる。
import { DiffQuery, ListRevisionsQuery } from '@synapstor/shared'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { parseQuery, requireUlid } from './common.js'

export function mountRevisions(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/nodes/:id/revisions', (c) => {
    const id = requireUlid(c.req.param('id'), 'ノード')
    const query = parseQuery(ListRevisionsQuery, c.req.query())
    return c.json(core.listRevisions(c.get('auth').principal, { ref: id, state: query.state, before_rev: query.before_rev, limit: query.limit }))
  })

  app.get('/api/revisions/:id', (c) => {
    const id = requireUlid(c.req.param('id'), '版')
    return c.json(core.getRevision(c.get('auth').principal, id))
  })

  app.get('/api/nodes/:id/diff', (c) => {
    const id = requireUlid(c.req.param('id'), 'ノード')
    const query = parseQuery(DiffQuery, c.req.query())
    return c.json(core.diffRevisions(c.get('auth').principal, { ref: id, from: query.from, to: query.to }))
  })
}
