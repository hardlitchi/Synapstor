// PUT /oauth/upload: attach_file が出した札で、ファイルの中身をそのまま受ける（decisions §63）。
// /oauth/ の下に置くのは /oauth/connect と同じ理由: EXPOSE=connector やプロキシの mTLS の除外（/mcp・/oauth/・/.well-known/）と
// 同じ扱いで、MCP につながるエージェントなら必ず届くようにするため。/api の認証は通らず、札だけが鍵になる。
import type { FileStore } from '@synapstor/core'
import { SynapstorError } from '@synapstor/shared'
import type { Hono } from 'hono'

import { rateLimitedAuth, type AppContext, type AppEnv } from '../context.js'
import { uploadPrincipal } from '../upload-tickets.js'

export const UPLOAD_PATH = '/oauth/upload'

/** mountOAuth より前に載せること。後だと /oauth/* の本文の上限（フォーム用の 64KB）が先に掛かる。 */
export function mountUpload(app: Hono<AppEnv>, ctx: AppContext, store: FileStore): void {
  const { core, peer, uploadTickets, recordAudit, tooManyFailures, countAuthFailure } = ctx
  app.put(UPLOAD_PATH, async (c) => {
    // 札は URL でなくヘッダーで受ける。URL はプロキシのアクセスログに残るため
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '')?.[1]
    const entry = uploadTickets.find(presented)
    const principal = entry ? uploadPrincipal(core, entry) : null
    if (!entry || !principal) {
      if (presented) {
        if (tooManyFailures(c, peer(c))) throw rateLimitedAuth()
        countAuthFailure(c)
      }
      if (entry) {
        uploadTickets.discard(entry)
        recordAudit(c, { kind: 'upload.ticket', outcome: 'fail', actor: entry.principal.actor, detail: 'connection revoked or user suspended' })
      }
      throw new SynapstorError(
        'UNAUTHENTICATED',
        'アップロードの札が無いか、使用済みか、期限が切れています',
        'Call the MCP tool attach_file with only name again to get a new upload command. If the file was already uploaded, the retry returns the same attachment.',
      )
    }
    if (entry.busy) {
      throw new SynapstorError('RATE_LIMITED', 'この札のアップロードが進行中です', 'This upload is already in progress. Wait for it to finish.', { retry_after_s: 5 })
    }
    const body = c.req.raw.body
    if (!body) throw new SynapstorError('VALIDATION_FAILED', 'ファイルが空です', 'Send the file contents as the request body (curl -T <file>).')
    const length = Number(c.req.header('content-length'))
    entry.busy = true
    try {
      const result = await core.receiveUpload(principal, entry.name, body as unknown as AsyncIterable<Uint8Array>, Number.isFinite(length) && length > 0 ? length : undefined, store)
      uploadTickets.discard(entry)
      return c.json(result, 201)
    } finally {
      entry.busy = false
    }
  })
}
