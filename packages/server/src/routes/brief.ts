// 開始時のブリーフィング（decisions §51）を MCP の外から読む入口（decisions §53）。読むだけで、セッションも project も作らない。
// 規約の起動カードは SYNAPSTOR_RULES_REF（§49）から。エージェントのトークンでも読める（CLI の `synapstor brief` とフックの環境のため）。
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'

export function mountBrief(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/brief', (c) => c.json(core.briefReport(c.get('auth').principal, c.req.query(), ctx.options.config.rulesRef ?? null)))
}
