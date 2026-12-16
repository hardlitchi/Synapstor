import { z } from 'zod'

/**
 * 操作者（principal）。`human:<name>` か `agent:<name>`。
 *
 * 作者はツール引数では受け取らず、接続トークンから決める（decisions §8）。
 * ここで形を固定しておくのは、トークン発行・revisions.author・画面表示が
 * 同じ文字列を同じ規則で扱うため。名前に `:` や空白を許さないのは、
 * search_index の 1 行出力やログで区切り文字と衝突させないため。
 */
export const ACTOR_PATTERN = /^(human|agent):[a-z0-9][a-z0-9._-]{0,63}$/

export const RoleSchema = z.enum(['human', 'agent'])
export type Role = z.infer<typeof RoleSchema>

export const ActorSchema = z
  .string()
  .regex(ACTOR_PATTERN, '`human:<name>` か `agent:<name>` の形にしてください（name は小文字英数と . _ -）')
export type Actor = `${Role}:${string}`

export interface Principal {
  actor: Actor
  role: Role
  /**
   * 責任主体（スポンサーの人間、`human:<name>`）。
   * 人間自身なら本人の actor、エージェントならトークンを発行・承認した人間の actor（decisions §30）。
   * 0017 より前のトークンや単体テストで未指定なら undefined / null。
   */
  sponsor?: Actor | null
  /** メンバーの招待・停止・再開を行えるオーナー（`users.role = 'owner'`）か。 */
  isOwner?: boolean
}

export const USER_ROLES = ['owner', 'member'] as const
export const UserRoleSchema = z.enum(USER_ROLES)
export type UserRole = z.infer<typeof UserRoleSchema>

export const USER_STATUSES = ['active', 'suspended'] as const
export const UserStatusSchema = z.enum(USER_STATUSES)
export type UserStatus = z.infer<typeof UserStatusSchema>

export const HumanActorSchema = ActorSchema.refine((value): value is `human:${string}` => value.startsWith('human:'), '`human:<name>` の形にしてください')

/**
 * チームメンバーの台帳（0017_multi_user.sql、decisions §30）。
 * パスワードや TOTP は持たず、外からのログインはパスキー（webauthn_credentials）で行う。
 * 物理削除はせず、離脱・権限剥奪は status = 'suspended' で表す。
 */
export const UserRecordSchema = z.object({
  actor: HumanActorSchema,
  display_name: z.string().trim().min(1).max(64),
  role: UserRoleSchema,
  status: UserStatusSchema,
  created_at: z.string(),
  created_by: HumanActorSchema,
  suspended_at: z.string().nullable(),
})
export interface UserRecord {
  actor: Actor
  display_name: string
  role: UserRole
  status: UserStatus
  created_at: string
  created_by: Actor
  suspended_at: string | null
}

/** 役割は actor の接頭辞から決まる。別の列に持つと食い違いうるので、導出だけにする。 */
export function roleOf(actor: Actor): Role {
  return actor.startsWith('human:') ? 'human' : 'agent'
}

export function parseActor(value: string, options?: { sponsor?: Actor | null; isOwner?: boolean }): Principal {
  const actor = ActorSchema.parse(value) as Actor
  const role = roleOf(actor)
  const principal: Principal = { actor, role }
  if (options?.sponsor !== undefined) principal.sponsor = options.sponsor
  if (options?.isOwner !== undefined) principal.isOwner = options.isOwner
  return principal
}

/**
 * Principal から責任主体（`human:<name>`）を導く。
 * 人間なら常に自分自身、エージェントなら明示された sponsor（無ければ null）。
 */
export function sponsorOf(principal: Principal): Actor | null {
  if (principal.role === 'human') return principal.actor
  return principal.sponsor ?? null
}

/**
 * エージェントごとの活用方法の取り決めの置き場所（decisions §44）: `/users/<持ち主>/agents/<agent: を除いた名前>`。
 * actor の名前に使える文字はパスの段にも使えるので、そのまま段にする。エージェントでなければ null。
 */
export function agreementPathFor(ownerSlug: string, agentActor: string): string | null {
  if (!agentActor.startsWith('agent:')) return null
  return `/users/${ownerSlug}/agents/${agentActor.slice('agent:'.length)}`
}

/** `human:alice` から `alice` を取り出す。human でなければ null。 */
export function humanSlugOf(actor: string | null | undefined): string | null {
  if (!actor || !actor.startsWith('human:')) return null
  const slug = actor.slice('human:'.length)
  return slug.length > 0 ? slug : null
}

/**
 * Actor の一部として使える小文字英数と `._-` に正規化し、指定長で切り詰める。
 * 先頭は英数字、末尾の区切り文字は落とす。
 */
function normalizeActorPart(raw: string, maxLen: number): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, maxLen)
    .replace(/[._-]+$/, '')
  return cleaned || 'x'
}

/**
 * `/oauth/connect` 等で発行するエージェントの既定 Actor 名（decisions §30）。
 * `agent:<user_16>.<client_16>.<host_28>`（host が無ければ `agent:<user_16>.<client_16>`）の形にし、
 * `:` の後ろが最大 62 文字（<= 64 文字の ACTOR_PATTERN 上限）に必ず収まるようにする。
 */
export function formatAgentActor(userActorOrSlug: string, client: string, host?: string | null): Actor {
  const rawUser = userActorOrSlug.startsWith('human:') ? userActorOrSlug.slice('human:'.length) : userActorOrSlug
  const u = normalizeActorPart(rawUser, 16)
  const c = normalizeActorPart(client, 16)
  const h = host ? normalizeActorPart(host, 28) : null
  const name = h ? `${u}.${c}.${h}` : `${u}.${c}`
  return `agent:${name}` as Actor
}
