// デザイン（名前付きの見た目の設定、decisions §42）の一覧。/api の認証の後に載せる（ROUTE_POLICY では auth）。
// 書き込みは既存の /api/nodes（`/ops/design/<name>` のノード）を使い、ここには足さない（検査は core の書き込みの核が持つ）。
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'

export function mountDesigns(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core } = ctx
  app.get('/api/designs', (c) => c.json(core.listDesigns(c.get('auth').principal)))
}
