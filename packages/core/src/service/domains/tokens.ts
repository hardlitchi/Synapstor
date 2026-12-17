// 接続トークン（api_tokens）の一覧と所有者の設定・変更（decisions §30）。
// 所有者（issued_by）はエージェントのスポンサーとして認証・権限判定・停止時の一括失効に効く。
import {
  ACTOR_PATTERN,
  UpdateTokenOwnerRequest,
  type Actor,
  type ApiTokenSummary,
  type ListApiTokensResponse,
  type Principal,
  type UpdateTokenOwnerResponse,
} from '@synapstor/shared'
import { z } from 'zod'
import type { ApiTokenRecord } from '../../repositories.js'
import { forbidden, notFound, parseInput, validationFailed } from '../errors.js'
import { assertPrincipal } from '../helpers.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { assertOwner } from './users.js'

/** 平文はもちろんハッシュ（token_sha256）も外に出さないよう、画面に必要な項目だけを抜く。 */
function toSummary(record: ApiTokenRecord): ApiTokenSummary {
  return {
    id: record.id,
    actor: record.actor,
    role: record.role,
    label: record.label,
    host: record.host,
    issued_by: record.issued_by ?? null,
    created_at: record.created_at,
    last_used_at: record.last_used_at,
  }
}

/** GET /api/tokens。有効な（取り消されていない）接続トークンの一覧を返す。 */
export function listTokens(k: CoreKernel, principal: Principal): ListApiTokensResponse {
  assertPrincipal(principal)
  if (principal.role !== 'human') {
    throw forbidden('接続トークンの一覧は人だけが見られます', 'Open the Synapstor web UI as a human.')
  }
  // 未設定（issued_by が null）のエージェントトークンを見落としにくくするため新しい順にはせず、
  // repository の登録順（created_at, id）を保つ。画面は一覧からそのまま設定・変更できる
  const items = k.repos.tokens
    .list()
    .filter((token) => token.revoked_at === null)
    .map(toSummary)
  return { items }
}

/**
 * POST /api/tokens/:id/owner（オーナー限定）。
 * エージェントトークンの所有者（issued_by）を登録済みの有効な人間メンバーに設定・変更する。
 *
 * オーナー限定にするのは、一般メンバーが他メンバーのエージェントを自分や他人へ付け替えると、
 * `/users/<x>/` や agent_owned ノードの直接書き込み権限・停止時の一括失効（decisions §30）を
 * 操作できてしまうため。過去の版の sponsor は追記専用の原則どおり変えない。
 */
export function updateTokenOwner(
  k: CoreKernel,
  principal: Principal,
  tokenId: string,
  input: z.input<typeof UpdateTokenOwnerRequest>,
): UpdateTokenOwnerResponse {
  assertOwner(k, principal, 'トークン所有者の変更')
  const parsed = parseInput(UpdateTokenOwnerRequest, input, 'update_token_owner')
  const raw = parsed.owner.trim()
  const owner = (raw.startsWith('human:') ? raw : `human:${raw}`) as Actor
  if (!ACTOR_PATTERN.test(owner) || !owner.startsWith('human:')) {
    throw validationFailed(
      '所有者の名前が規則に合いません',
      [{ path: 'owner', message: 'must match human:<name> (lowercase alphanumeric and . _ -)' }],
      'Pass an active member actor like "human:alice" or "alice".',
    )
  }

  return k.repos.transaction((repos) => {
    const existing = repos.tokens.findById(tokenId)
    if (!existing || existing.revoked_at !== null) {
      throw notFound('接続トークン', tokenId, [])
    }
    // 人のトークンは actor 本人が所有者のため付け替えられない（suspend 時の失効条件とも整合させる）
    if (existing.role !== 'agent') {
      throw validationFailed(
        '人のトークンの所有者は変更できません',
        [{ path: 'id', message: 'only agent tokens can change owner' }],
        'Only agent tokens have an assignable owner.',
      )
    }
    const targetUser = repos.users.findByActor(owner)
    if (!targetUser) {
      throw validationFailed(
        `メンバー ${owner} が見つかりません`,
        [{ path: 'owner', message: 'unknown member' }],
        'Choose an active registered member.',
      )
    }
    if (targetUser.status !== 'active') {
      throw validationFailed(
        `停止中のメンバー ${owner} は所有者に設定できません`,
        [{ path: 'owner', message: 'member is suspended' }],
        'Activate the member first or choose another active member.',
      )
    }

    const previous = existing.issued_by ?? null
    if (previous === owner) {
      return { token: toSummary(existing) }
    }

    if (!repos.tokens.updateIssuedBy(tokenId, owner)) {
      throw notFound('接続トークン', tokenId, [])
    }
    repos.oauth.appendEvent({
      at: nowIso(k),
      kind: 'token.owner_changed',
      outcome: 'ok',
      actor: principal.actor,
      detail: `${existing.actor} (${existing.id}): ${previous ?? '(none)'} -> ${owner}`,
    })
    return { token: toSummary(repos.tokens.findById(tokenId)!) }
  })
}
