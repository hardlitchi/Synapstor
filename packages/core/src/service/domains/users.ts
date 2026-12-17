// チームメンバー管理（decisions §30、0017_multi_user.sql）。
import {
  ACTOR_PATTERN,
  CreateUserRequest,
  humanSlugOf,
  type Actor,
  type ListUsersResponse,
  type SuspendUserResponse,
  type UserRecord,
  type UserSummary,
  type Principal,
} from '@synapstor/shared'
import { z } from 'zod'
import { forbidden, notFound, parseInput, validationFailed } from '../errors.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { assertPrincipal } from '../helpers.js'

/**
 * 設定の初期オーナー（`humanName`）を `users` 台帳に `role = 'owner', status = 'active'` で確実に登録する。
 * 単一ユーザーで動かしていた既存環境の完全後方互換のため、起動時に自動で呼ばれる。
 */
export function ensureOwner(k: CoreKernel, humanNameOrActor: string, displayName?: string): UserRecord {
  const raw = humanNameOrActor.trim()
  const actor = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
  if (!ACTOR_PATTERN.test(actor) || !actor.startsWith('human:')) {
    throw validationFailed('オーナーの actor が不正です', [{ path: 'actor', message: 'must be human:<name>' }])
  }
  const slug = humanSlugOf(actor) ?? raw
  return k.repos.users.ensureOwner(actor, (displayName?.trim() || slug).slice(0, 64), nowIso(k))
}

/**
 * メンバー管理の操作者がオーナー（`users.role = 'owner'` かつ `status = 'active'`）かを判定する。
 * Principal.isOwner が明示されていればそれに従い、未指定なら DB の users 台帳を見る。
 */
export function isOwner(k: CoreKernel, principal: Principal): boolean {
  if (principal.role !== 'human') return false
  if (principal.isOwner === true) return true
  if (principal.isOwner === false) return false
  return k.repos.users.isOwner(principal.actor)
}

export function assertOwner(k: CoreKernel, principal: Principal, actionLabel: string): void {
  assertPrincipal(principal)
  if (!isOwner(k, principal)) {
    throw forbidden(`${actionLabel}はオーナーだけができます`, 'Ask a team owner to perform this member management action.')
  }
}

/** GET /api/users。チームメンバー一覧と各メンバーの認証状態集計を返す。 */
export function listUsers(k: CoreKernel, principal: Principal): ListUsersResponse {
  assertPrincipal(principal)
  const now = nowIso(k)
  const items: UserSummary[] = k.repos.users.list().map((user) => ({
    ...user,
    passkeys: k.repos.webauthn.countActiveByActor(user.actor),
    active_sessions: k.repos.tokens.countActiveWebSessionsByActor(user.actor, now),
    active_tokens: k.repos.tokens.countActiveForUser(user.actor),
    active_grants: k.repos.oauth.countActiveGrantsByApprover(user.actor, now),
  }))
  return { items }
}

/** POST /api/users（オーナー限定）。新しい人間メンバーを台帳に登録する。 */
export function registerUser(k: CoreKernel, principal: Principal, input: z.input<typeof CreateUserRequest>): UserRecord {
  assertOwner(k, principal, 'メンバーの追加')
  const parsed = parseInput(CreateUserRequest, input, 'register_user')
  const raw = parsed.actor.trim()
  const actor = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
  if (!ACTOR_PATTERN.test(actor) || !actor.startsWith('human:')) {
    throw validationFailed(
      'メンバーの名前が規則に合いません',
      [{ path: 'actor', message: 'must match human:<name> (lowercase alphanumeric and . _ -)' }],
      'Pass a lowercase name like "alice" or "human:alice".',
    )
  }
  const slug = humanSlugOf(actor)!
  const displayName = (parsed.display_name?.trim() || slug).slice(0, 64)
  const role = parsed.role ?? 'member'
  return k.repos.transaction((repos) => {
    const existing = repos.users.findByActor(actor)
    if (existing) {
      throw validationFailed(
        `メンバー ${actor} は既に登録されています`,
        [{ path: 'actor', message: 'already registered' }],
        'Use the existing member or reactivate them if suspended.',
      )
    }
    const now = nowIso(k)
    const record: UserRecord = {
      actor,
      display_name: displayName,
      role,
      status: 'active',
      created_at: now,
      created_by: principal.actor,
      suspended_at: null,
    }
    repos.users.insert(record)
    repos.oauth.appendEvent({
      at: now,
      kind: 'user.register',
      outcome: 'ok',
      actor: principal.actor,
      detail: `${actor} (${role})`,
    })
    return record
  })
}

/**
 * POST /api/users/:actor/suspend（オーナー限定）。
 * 1 トランザクションで対象メンバーを `status = 'suspended'` にし、本人のパスキー・Web セッション・
 * トークンおよび配下エージェントの全トークン・OAuth grant を一括失効させる（一括キルスイッチ、decisions §30）。
 * 最後の active な owner 自身の停止は拒む。
 */
export function suspendUser(k: CoreKernel, principal: Principal, targetActorOrName: string, reason?: string): SuspendUserResponse {
  assertOwner(k, principal, 'メンバーの停止')
  const raw = targetActorOrName.trim()
  const target = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
  if (!ACTOR_PATTERN.test(target) || !target.startsWith('human:')) {
    throw notFound('メンバー', targetActorOrName, [])
  }
  return k.repos.transaction((repos) => {
    const user = repos.users.findByActor(target)
    if (!user) throw notFound('メンバー', target, [])
    if (user.role === 'owner' && user.status === 'active' && repos.users.countActiveOwners() <= 1) {
      throw forbidden('最後のオーナーは停止できません', 'Register or promote another owner before suspending this account.')
    }
    const now = nowIso(k)
    repos.users.setStatus(target, 'suspended', now)
    const passkeys = repos.webauthn.revokeAllByActor(target, now)
    const web_sessions = repos.tokens.deleteAllWebSessionsByActor(target)
    const api_tokens = repos.tokens.revokeAllForUser(target, now)
    const oauth_grants = repos.oauth.revokeGrantsByApprover(target, now, reason ?? `user ${target} suspended by ${principal.actor}`)
    repos.oauth.appendEvent({
      at: now,
      kind: 'user.suspend',
      outcome: 'ok',
      actor: principal.actor,
      detail: `${target} (passkeys:${passkeys} sessions:${web_sessions} tokens:${api_tokens} grants:${oauth_grants})`,
    })
    return {
      user: repos.users.findByActor(target)!,
      revoked: { passkeys, web_sessions, api_tokens, oauth_grants },
    }
  })
}

/** POST /api/users/:actor/activate（オーナー限定）。停止したメンバーを再有効化する（失効したパスキーやトークンは戻らない）。 */
export function activateUser(k: CoreKernel, principal: Principal, targetActorOrName: string): { user: UserRecord } {
  assertOwner(k, principal, 'メンバーの再開')
  const raw = targetActorOrName.trim()
  const target = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
  if (!ACTOR_PATTERN.test(target) || !target.startsWith('human:')) {
    throw notFound('メンバー', targetActorOrName, [])
  }
  return k.repos.transaction((repos) => {
    const user = repos.users.findByActor(target)
    if (!user) throw notFound('メンバー', target, [])
    const now = nowIso(k)
    repos.users.setStatus(target, 'active', now)
    repos.oauth.appendEvent({
      at: now,
      kind: 'user.activate',
      outcome: 'ok',
      actor: principal.actor,
      detail: target,
    })
    return { user: repos.users.findByActor(target)! }
  })
}
