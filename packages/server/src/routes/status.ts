// 状況の入口: セッション・ダッシュボード・作業コピー・フォージの取り込み直し・グラフ。/api の認証の後に載せる。
// 構成図（旧 flows.ts）は decisions §46 で引退した。
import { SynapstorError, WORKTREE_ID_PATTERN } from '@synapstor/shared'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { requireHumanCookie } from './common.js'

export function mountStatus(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/sessions', (c) => c.json(core.listSessions(c.get('auth').principal, c.req.query())))
  app.get('/api/dashboard', (c) => c.json(core.dashboardSummary(c.get('auth').principal)))
  // 作業コピー（decisions §29）。片付け済みにするのは人の Web だけ（端末の報告を人の判断で隠すため）
  app.get('/api/worktrees', (c) => c.json(core.listWorktrees(c.get('auth').principal, c.req.query())))
  app.post('/api/worktrees/:id/gone', (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const id = c.req.param('id')
    if (!WORKTREE_ID_PATTERN.test(id)) throw new SynapstorError('VALIDATION_FAILED', '作業コピーの id の形が違います', 'Reload the repositories page.')
    return c.json(core.markWorktreeGone(auth.principal, id))
  })
  // フォージの取り込みをいま回す（人の Web だけ）。フォージのレート制限を守るため 1 分に 1 回まで
  let forgeRefreshedAt = 0
  app.post('/api/forge/refresh', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    if (!core.forge.configured) throw new SynapstorError('VALIDATION_FAILED', 'フォージの取り込みを設定していません', 'Set SYNAPSTOR_FORGES_FILE on the server (docs/guide/docker.md).')
    const now = core.clock.now().getTime()
    const wait = Math.ceil((forgeRefreshedAt + 60_000 - now) / 1000)
    if (wait > 0) throw new SynapstorError('RATE_LIMITED', '取り込み直しは 1 分に 1 回までです', 'Wait a minute and retry.', { retry_after_s: wait })
    forgeRefreshedAt = now
    return c.json(await core.forge.syncAll())
  })
  app.get('/api/graph', (c) => c.json(core.graphForWeb(c.get('auth').principal, c.req.query())))
}
