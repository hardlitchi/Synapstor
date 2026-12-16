// 端末をつなぐ（synapstor connect）: 画面で出したコードを接続トークンに換える POST /oauth/connect と、
// synapstor コマンドを入れない端末向けの軽量フックの配布。どちらも /api の認証より前に載せる。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ExchangeConnectCodeRequest, formatAgentActor, normalizeHostName, SynapstorError, type ExchangeConnectCodeResponse } from '@synapstor/shared'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

import { isSuspended, issueApiToken } from '../auth.js'
import { rateLimitedAuth, type AppContext, type AppEnv } from '../context.js'
import { invalidRequest, issuesOf, unauthenticated } from '../errors.js'
import { readJson } from './common.js'

/** 軽量フックを配る場所。 */
export const HOOK_SCRIPT_PATH = '/oauth/connect/hook.sh'
/** 軽量フックの中身（src からも dist からも packages/server/assets を指す）。起動時に 1 度だけ読む。 */
export const hookScript = (() => {
  const text = readFileSync(new URL('../../assets/synapstor-hook.sh', import.meta.url), 'utf8')
  return { text, sha256: createHash('sha256').update(text).digest('hex') }
})()

export function mountConnect(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, publicUrl, peer, connectCodes, recordAudit, tooManyFailures, countAuthFailure } = ctx
  /**
   * 端末の CLI が、画面（か、ホストの CLI）で出した 1 回限りのコードを、クライアントごとの接続トークンに換える。
   * Cookie もトークンも持たない端末から呼ぶので /api の認証の外に置き、/oauth/ の下にするのは
   * EXPOSE=connector やプロキシの mTLS の除外（/mcp・/oauth/・/.well-known/）と同じ扱いで外から届くようにするため。
   * 出すのは agent のトークンだけ（人のトークンはホストからしか使えない、上の rejectRemoteHumanToken）。
   */
  // synapstor コマンドを入れない端末のための軽量フック（sh・git・curl だけで動く、decisions §29）。
  // コードと同じく外の端末から落とすので /oauth/ の下に置く。中身は秘密を含まない固定のファイル
  app.get(HOOK_SCRIPT_PATH, (c) => {
    c.header('content-type', 'text/x-shellscript; charset=utf-8')
    c.header('content-disposition', 'attachment; filename="synapstor-hook.sh"')
    c.header('x-content-sha256', hookScript.sha256)
    return c.body(hookScript.text)
  })
  app.use('/oauth/connect', bodyLimit({ maxSize: 4096 }))
  app.post('/oauth/connect', async (c) => {
    const info = peer(c)
    // コードを見る前に止める。コードは約 59 ビットしかなく、この回数制限と合わせて当て推量を現実的でなくしているため。
    // 止めるのは接続元 IP ごとなので、攻撃者と同じ IP（同じ NAT・プロキシ）の後ろにいる人は、正しいコードを持っていても
    // バケツが戻るまで（20 秒に 1 回分ずつ）交換できない。コードを出し直しても同じ IP からなら変わらない。
    // それでも先に止めるのは、正しいコードの人を通すには先にコードを照合するしかなく、それでは当て推量を止められないため。
    // ホストの上（ループバック）からの交換は数えないので、そちらの `synapstor connect` は止まらない
    if (tooManyFailures(c, info)) throw rateLimitedAuth()
    const parsed = ExchangeConnectCodeRequest.safeParse(await readJson(c))
    if (!parsed.success) throw invalidRequest('本文が不正です', issuesOf(parsed.error))
    const requestedHost = normalizeHostName(parsed.data.host)
    // 端末名が決まらない要求は、コードを使わずに断る（打ち直せるように）。決まるかはコードの中身にもよるので覗いてから
    const peeked = connectCodes.peek(parsed.data.code)
    if (peeked && !peeked.host && !requestedHost) {
      throw invalidRequest('端末名が必要です', [{ path: 'host', message: 'lowercase letters, digits, - and _' }])
    }
    const entry = connectCodes.consume(parsed.data.code)
    if (!entry) {
      countAuthFailure(c)
      recordAudit(c, { kind: 'connect.exchange', outcome: 'fail', detail: 'unknown or expired code' })
      throw new SynapstorError('UNAUTHENTICATED', 'コードが違うか、期限が切れています', 'Issue a new code in the web UI (エージェントをつなぐ → 端末をつなぐ) and run synapstor connect again within 10 minutes.')
    }
    if (isSuspended(core.repos.users.findByActor(entry.issuedBy))) {
      recordAudit(c, { kind: 'connect.exchange', outcome: 'fail', actor: entry.issuedBy, detail: 'issuing user is suspended' })
      throw unauthenticated()
    }
    // 画面で端末名を決めて出したコードなら、そちらを優先する（端末の hostname が分かりにくい名前のことがあるため）
    const host = (entry.host ?? requestedHost)!
    // 同じ端末・同じクライアントのつなぎ直しは、前のトークンを取り消して入れ替える。設定ファイルを書き換えたあとも
    // 古いトークンが生きて残り、どれが使われているか分からなくなるのを防ぐため。ただし入れ替えるのは、人がコードを出すときに
    // 端末名を決めたときだけ。端末側が名乗った端末名で取り消せると、漏れたコード 1 つで別の端末の接続を切れてしまう
    // かつ他メンバーのトークンを消さないよう、issued_by の一致も必須にする（decisions §30）。
    const replace = entry.host !== null
    const now = core.clock.now().toISOString()
    let revoked = 0
    const tokens = [...new Set(parsed.data.clients)].map((client) => {
      const actor = formatAgentActor(entry.issuedBy, client, host)
      for (const old of core.repos.tokens.list()) {
        if (replace && old.actor === actor && old.host === host && old.issued_by === entry.issuedBy && old.revoked_at === null && core.repos.tokens.revoke(old.id, now)) revoked += 1
      }
      const issued = issueApiToken(core, { actor, label: `connect ${client}@${host} (by ${entry.issuedBy})`, host, issuedBy: entry.issuedBy })
      return { client, actor: issued.record.actor, token: issued.token, id: issued.record.id }
    })
    recordAudit(c, {
      kind: 'connect.exchange',
      outcome: 'ok',
      actor: entry.issuedBy,
      detail: `${host}: ${tokens.map((t) => t.actor).join(', ')}${revoked > 0 ? ` (replaced ${revoked})` : ''}`,
    })
    const mcpUrl = new URL('/mcp', publicUrl ?? new URL(c.req.url).origin).toString()
    return c.json<ExchangeConnectCodeResponse>({ mcp_url: mcpUrl, host, tokens, revoked }, 201)
  })
}
