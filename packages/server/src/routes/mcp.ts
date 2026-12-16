// /mcp（Streamable HTTP、ステートレス）。Bearer だけを受け（Cookie は受けない）、要求ごとに MCP サーバーと transport を作る。
// /api の認証とは別の入口なので、自前で認証する（OAuth のアクセストークンか、静的な接続トークン）。
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { FileStore } from '@synapstor/core'
import { MCP_TEXT_ONLY_HEADER, parseTextOnlyFlag } from '@synapstor/shared'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'

import { authenticateBearer, presentsBearer, vendorFromToken, type AuthContext } from '../auth.js'
import { BODY_LIMIT_BYTES, rateLimitedAuth, type AppContext, type AppEnv } from '../context.js'
import { errorBody, unauthenticated } from '../errors.js'
import { loadCreateMcpServer } from '../mcp-bridge.js'
import { ACCESS_TOKEN_PREFIX, SCOPE_WRITE } from '../oauth/service.js'

export function mountMcp(app: Hono<AppEnv>, ctx: AppContext, fileStore: FileStore | null): void {
  const { options, core, peer, oauth, tooManyFailures, countAuthFailure, rejectRemoteHumanToken, afterWrite } = ctx
  app.use('/mcp', bodyLimit({ maxSize: BODY_LIMIT_BYTES }))
  app.all('/mcp', async (c) => {
    const info = peer(c)
    // MCP は Bearer だけ。Cookie を受けると、ブラウザで開いている別サイトから叩かれうるため
    const header = c.req.header('authorization')
    const auth = authenticateMcp(header)
    if (!auth) {
      // Bearer の無い要求は数えない。Claude などは OAuth を始める前にまず無しで叩き、
      // 401 の WWW-Authenticate から認可サーバーを知るので、それは当て推量ではない。
      // 期限だけが切れた OAuth のアクセストークンも数えない（更新し忘れで、401 を受け取れば更新できるため。isExpiredAccessToken）
      const presented = presentsBearer(header)
      const expiredOAuth = presented && oauth !== null && oauth.isExpiredAccessToken(/^Bearer\s+(\S+)/i.exec(header!)?.[1] ?? '')
      if (presented && !expiredOAuth) {
        if (tooManyFailures(c, info)) throw rateLimitedAuth()
        countAuthFailure(c)
      }
      // OAuth が有効なら、どこで認可を受ければよいか（保護リソースのメタデータ）を示す。Claude はこれで接続を始める
      return c.json(errorBody(unauthenticated()), 401, {
        'www-authenticate': oauth ? oauth.wwwAuthenticate(presented) : 'Bearer realm="synapstor"',
      })
    }
    rejectRemoteHumanToken(c, auth, info)
    if (c.req.method !== 'POST') {
      // ステートレスなので、GET（サーバーからの通知の流れ）と DELETE（セッション終了）は持たない
      return c.json(jsonRpcError(-32000, 'Method not allowed: this server is stateless; use POST.'), 405, { allow: 'POST' })
    }
    const factory = options.createMcpServer ?? (await loadCreateMcpServer())
    if (!factory) return c.json(jsonRpcError(-32603, 'MCP tools are not available in this build of @synapstor/mcp.'), 501)

    // リクエストごとにサーバーと transport を作る。トークンごとに principal が違い、
    // セッションを持たないので、使い回す理由がない（使い回すと principal を取り違える危険だけが残る）
    const server = factory(core, auth.principal, {
      vendor: vendorFromToken(auth.principal.actor, auth.token?.label ?? auth.oauth?.clientName ?? null),
      host: auth.token?.host ?? null,
      // OAuth で読み取りだけを許された接続には、書き込みのツールを見せない
      readOnly: auth.oauth ? !auth.oauth.scopes.includes(SCOPE_WRITE) : false,
      // `synapstor hook` が付ける印。セッションの始めかたのラベルにだけ使う（偽っても権限は変わらない）
      viaHook: c.req.header('x-synapstor-hook') === '1',
      files: fileStore,
      rulesRef: ctx.options.config.rulesRef,
      // 接続ごとのヘッダー（1 / 0）がインスタンスの既定（SYNAPSTOR_MCP_TEXT_ONLY）より勝つ（decisions §54）。
      // 応答の形を変えるだけで権限に関わらないので、誰が付けてもよい。読めない値は無いものとして既定に従う
      textOnly: parseTextOnlyFlag(c.req.header(MCP_TEXT_ONLY_HEADER)) ?? ctx.options.config.mcpTextOnly === true,
    })
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    try {
      await server.connect(transport)
      const response = await transport.handleRequest(c.req.raw)
      afterWrite()
      return response
    } finally {
      void server.close().catch(() => undefined)
    }
  })

  /** /mcp の Bearer: OAuth のアクセストークン（syn_at_）か、静的な接続トークン（syn_）。 */
  function authenticateMcp(header: string | undefined): AuthContext | null {
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '')?.[1]
    if (oauth && presented?.startsWith(ACCESS_TOKEN_PREFIX)) {
      const result = oauth.authenticateAccessToken(presented)
      if (result) {
        const client = core.repos.oauth.findClient(result.grant.client_id)
        return {
          principal: result.principal,
          via: 'bearer',
          token: null,
          oauth: { grantId: result.grant.id, clientId: result.grant.client_id, clientName: client?.client_name ?? null, scopes: result.scopes },
        }
      }
    }
    // 静的トークンがたまたま syn_at_ で始まることもあるので、OAuth で見つからなければこちらも見る
    return authenticateBearer(core, header)
  }
}

function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0' as const, error: { code, message }, id: null }
}
