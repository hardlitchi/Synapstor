// 内容の近さ（decisions §27）の入口と、スキーマの説明（/api/schema）。ベクトルそのものは返さない（座標・類似度・id だけ）。
// /api の認証の後に載せる。dismiss と merge は人の Web（Cookie）だけ。
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { readJson, requireHumanCookie } from './common.js'

export function mountSimilar(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/similar/status', (c) => c.json(core.similarityStatus(c.get('auth').principal)))
  app.get('/api/similar/pairs', (c) => c.json(core.similarPairs(c.get('auth').principal, c.req.query())))
  app.get('/api/similar/map', (c) => c.json(core.similarMap(c.get('auth').principal, c.req.query())))
  app.get('/api/similar', (c) => c.json(core.similarNodes(c.get('auth').principal, c.req.query() as never)))
  app.post('/api/similar/dismiss', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    return c.json(core.dismissSimilarPair(auth.principal, (await readJson(c)) as never))
  })
  app.post('/api/similar/merge', async (c) => {
    const auth = c.get('auth')
    // まとめる操作は相手を保管する。人の判断なので Web（Cookie）からだけ受ける（人のトークンでも外からは使えない）
    requireHumanCookie(auth)
    return c.json(core.mergeNodes(auth.principal, (await readJson(c)) as never))
  })
  app.get('/api/schema', (c) => c.json(core.describeSchema(c.get('auth').principal, c.req.query())))
}
