// 提案の入口（一覧・承認したときの見込み・承認・却下）。/api の認証の後に載せる。承認・却下は人の Web（Cookie）だけ。
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { isObject, readJson, requireHumanCookie, requireUlid } from './common.js'

export function mountProposals(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/proposals', (c) => c.json(core.listProposals(c.get('auth').principal, c.req.query())))
  // 承認する前に「承認したら head がどうなるか」を見せる（decisions §33）。読むだけなので経路は問わない
  app.get('/api/proposals/:revisionId/merge-preview', (c) =>
    c.json(core.mergePreview(c.get('auth').principal, requireUlid(c.req.param('revisionId'), '提案'))),
  )

  for (const decision of ['approve', 'reject'] as const) {
    app.post(`/api/proposals/:revisionId/${decision}`, async (c) => {
      const auth = c.get('auth')
      // 承認は Web（Cookie）からだけ受ける（decisions §7, §14）。人のトークンが漏れても、
      // それだけでは提案を通せないようにするため
      requireHumanCookie(auth, { message: '提案の承認・却下は Web 画面からだけできます', hint: 'Open the Synapstor web UI and review the proposal there.' })
      const revisionId = requireUlid(c.req.param('revisionId'), '提案')
      const body = await readJson(c, true)
      return c.json(core.reviewProposal(auth.principal, revisionId, decision, (isObject(body) ? body : {}) as never))
    })
  }
}
