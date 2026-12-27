// MCP の attach_file が出す、1 回限りの上げ先の札（decisions §63）。
// 中身を MCP の引数に載せられない大きなファイル（PNG・ZIP）を、エージェントがシェルの curl で直接送るため。
import type { SynapstorCore } from '@synapstor/core'
import type { Principal } from '@synapstor/shared'

import { isSuspended, randomSecret, resolvePrincipal, safeEqual, sha256, type AuthContext } from './auth.js'

export const UPLOAD_TICKET_PREFIX = 'syu_'
/** 札の寿命。何十個もまとめて札を取ってから順に送れる長さで、会話の記録から漏れても使い道がほぼ無い短さ。 */
export const UPLOAD_TICKET_TTL_MS = 15 * 60 * 1000
/** 1 人が使わずに持てる札の数。壊れたループで取り続けても、メモリに溜めないため。 */
export const UPLOAD_TICKET_MAX_PENDING = 50

export interface UploadTicket {
  name: string
  principal: Principal
  /** 札を出した接続。使うときに、まだ生きているかを確かめ直す。 */
  tokenId: string | null
  grantId: string | null
  expiresAt: number
  /** 送っている最中か。同じ札で並べて送り、2 つ作れないように。 */
  busy: boolean
}

/**
 * LoginTicketStore と同じくメモリにだけ、ハッシュで持つ（serve を再起動すると全て無効。取り直せば済む）。
 * 違うのは、成功したときにだけ消すこと。回線の切断や「ほかのアップロードの終わり待ち」で失敗するたびに
 * 札を取り直させると、数十個を送る途中で手順が崩れるため。失敗しても何も保存されないので、増えるものは無い。
 */
export class UploadTicketStore {
  private readonly tickets = new Map<string, UploadTicket>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = UPLOAD_TICKET_TTL_MS,
  ) {}

  /** 出しすぎなら null。 */
  issue(auth: AuthContext, name: string): { ticket: string; expiresAt: Date } | null {
    this.sweep()
    const actor = auth.principal.actor
    let pending = 0
    for (const entry of this.tickets.values()) if (entry.principal.actor === actor) pending += 1
    if (pending >= UPLOAD_TICKET_MAX_PENDING) return null
    const ticket = `${UPLOAD_TICKET_PREFIX}${randomSecret(32)}`
    const expiresAt = this.now() + this.ttlMs
    this.tickets.set(sha256(ticket), {
      name,
      principal: auth.principal,
      tokenId: auth.token?.id ?? null,
      grantId: auth.oauth?.grantId ?? null,
      expiresAt,
      busy: false,
    })
    return { ticket, expiresAt: new Date(expiresAt) }
  }

  find(ticket: string | undefined): UploadTicket | null {
    this.sweep()
    if (!ticket || !ticket.startsWith(UPLOAD_TICKET_PREFIX) || ticket.length > 200) return null
    const hash = sha256(ticket)
    for (const [key, entry] of this.tickets) if (safeEqual(key, hash)) return entry
    return null
  }

  /** 使い終わった札を消す。 */
  discard(entry: UploadTicket): void {
    for (const [key, value] of this.tickets) if (value === entry) this.tickets.delete(key)
  }

  private sweep(): void {
    const now = this.now()
    // 送っている最中の札は残す（遅い回線で期限をまたいでも、busy を外す相手を見失わないように）
    for (const [key, entry] of this.tickets) if (entry.expiresAt <= now && !entry.busy) this.tickets.delete(key)
  }
}

/**
 * 札を使う時点での書き手。札を出したあとで接続が取り消された・メンバーが停止された・同意が切れたなら null。
 * 札だけを見て通すと、取り消したはずの相手が残りの寿命のあいだ書けてしまうため。
 */
export function uploadPrincipal(core: SynapstorCore, entry: UploadTicket): Principal | null {
  if (entry.tokenId) {
    const token = core.repos.tokens.findById(entry.tokenId)
    if (!token || token.revoked_at !== null) return null
    return resolvePrincipal(core, token.actor, token.issued_by ?? null)
  }
  if (entry.grantId) {
    const grant = core.repos.oauth.findGrant(entry.grantId)
    if (!grant || grant.revoked_at !== null || Date.parse(grant.expires_at) <= core.clock.now().getTime()) return null
    return isSuspended(core.repos.users.findByActor(grant.approved_by)) ? null : entry.principal
  }
  return null
}
