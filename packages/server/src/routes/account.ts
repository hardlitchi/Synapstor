// 接続中のアプリ（OAuth の許可の一覧・取り消し）・認証の記録（auth_events）・自分が誰か（/api/auth/me）。
// /api の認証の後に載せる。一覧と取り消しは人の Web（Cookie）だけ。
import { SynapstorError, type AuthEventItem, type AuthMeResponse, type ListAuthEventsResponse, type ListOAuthGrantsResponse } from '@synapstor/shared'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { requireHumanCookie, requireUlid } from './common.js'

export function mountAccount(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, oauth, audit } = ctx
  app.get('/api/oauth/grants', (c) => {
    requireHumanCookie(c.get('auth'))
    const items = core.repos.oauth.listActiveGrants(core.clock.now().toISOString()).map((g) => ({
      id: g.id,
      client_id: g.client_id,
      client_name: g.client_name,
      redirect_hosts: [...new Set(g.redirect_uris.map((u) => new URL(u).host))],
      actor: g.actor,
      scopes: g.scope.split(' ').filter(Boolean),
      approved_by: g.approved_by,
      created_at: g.created_at,
      last_used_at: g.last_used_at,
      expires_at: g.expires_at,
    }))
    return c.json<ListOAuthGrantsResponse>({ enabled: oauth !== null, items })
  })

  app.post('/api/oauth/grants/:id/revoke', (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const id = requireUlid(c.req.param('id'), '接続')
    if (!core.repos.oauth.findGrant(id)) {
      throw new SynapstorError('NOT_FOUND', `接続「${id}」が見つかりません`, 'Reload the list of connected apps.', { did_you_mean: [] })
    }
    if (oauth) oauth.revokeGrantByHuman(id, auth.principal, audit(c))
    else core.repos.oauth.revokeGrant(id, core.clock.now().toISOString(), `revoked by ${auth.principal.actor}`)
    return c.body(null, 204)
  })

  app.get('/api/auth/events', (c) => {
    requireHumanCookie(c.get('auth'))
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 200)
    const beforeRaw = c.req.query('before')
    const before = beforeRaw !== undefined && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined
    const rows = core.repos.oauth.listEvents({ limit: limit + 1, before })
    const items: AuthEventItem[] = rows.slice(0, limit)
    return c.json<ListAuthEventsResponse>({ items, next_before: rows.length > limit ? items[items.length - 1]!.seq : null })
  })

  app.get('/api/auth/me', (c) => {
    const { principal, via, session } = c.get('auth')
    const user = principal.role === 'human' ? core.repos.users.findByActor(principal.actor) : null
    const handoff = session?.scope === 'enroll' ? { handoff_available: core.repos.webauthn.countActiveByActor(principal.actor) === 0 } : {}
    return c.json<AuthMeResponse>({
      actor: principal.actor,
      role: principal.role,
      via,
      ...(user ? { display_name: user.display_name, user_role: user.role } : {}),
      ...(principal.isOwner !== undefined ? { is_owner: principal.isOwner } : {}),
      ...(principal.sponsor !== undefined ? { sponsor: principal.sponsor } : {}),
      ...(session ? { scope: session.scope } : {}),
      ...handoff,
    })
  })
}
