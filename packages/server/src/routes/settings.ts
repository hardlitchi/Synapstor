// インスタンスの設定（decisions §62）。人の Web（Cookie）だけ。変えるのはオーナーだけ（core が見る）。
import type { FileStore } from '@synapstor/core'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { readJson, requireHumanCookie } from './common.js'

export function mountSettings(app: Hono<AppEnv>, ctx: AppContext, fileStore: FileStore | null): void {
  const { core } = ctx

  app.get('/api/settings/uploads', (c) => {
    const auth = requireHumanCookie(c.get('auth'))
    return c.json(core.getUploadSettings(auth.principal, fileStore))
  })

  app.post('/api/settings/uploads', async (c) => {
    const auth = requireHumanCookie(c.get('auth'))
    return c.json(core.updateUploadSettings(auth.principal, await readJson(c), fileStore))
  })
}
