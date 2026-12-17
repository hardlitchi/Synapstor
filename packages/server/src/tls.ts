import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { createServer as createHttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https'
import type { TLSSocket } from 'node:tls'
import type { TlsFiles } from './config-env.js'
import { ConfigError } from './config.js'

/**
 * =============================================================================
 * serve 自身での TLS 終端・mTLS（docs/guide/docker.md「プロキシが別拠点のとき」）
 * =============================================================================
 * リバースプロキシと serve が別の拠点にあり、その間がインターネットを渡るとき、上流を平文の
 * HTTP にすると Bearer トークンや Cookie が経路上で読める。そこで serve が自分で TLS を終端し、
 * さらにクライアント証明書（mTLS）でプロキシだけを受け付けられるようにする。
 *
 * クライアント証明書の検査を TLS の握手（rejectUnauthorized）ではなく要求ごとに行うのは、
 * 同じコンテナの中（ループバック）からの要求 ― healthcheck の /healthz と
 * `docker compose exec synapstor synapstor login-url` ― を証明書なしで通すため。握手で断ると
 * それらにもクライアント鍵を持たせる必要があり、鍵の置き場が増える。ループバックに届くのは
 * コンテナの中のプロセスだけ（公開ポートへの外からの接続は送信元 IP のまま届く）で、
 * そこからでも /api と /mcp にはトークンが要る。
 * ループバック以外からは、証明書が検証できない限り /healthz を含めてすべて断る。
 */

export interface TlsServerSetup {
  createServer: typeof createHttpsServer
  serverOptions: HttpsServerOptions
  mutual: boolean
  clientCns?: string[]
}

export function loadTlsServerOptions(files: TlsFiles): TlsServerSetup {
  const read = (label: string, path: string) => {
    try {
      return readFileSync(path)
    } catch (error) {
      throw new ConfigError(`${label} を読めません: ${path}（${(error as Error).message}）`)
    }
  }
  const serverOptions: HttpsServerOptions = {
    cert: read('TLS の証明書', files.certPath),
    key: read('TLS の秘密鍵', files.keyPath),
    minVersion: 'TLSv1.2',
  }
  if (files.clientCaPath) {
    serverOptions.ca = read('クライアント証明書の CA', files.clientCaPath)
    serverOptions.requestCert = true
    // 握手では断らず、requireClientCert で要求ごとに判定する（上の説明）
    serverOptions.rejectUnauthorized = false
  }
  return { createServer: createHttpsServer, serverOptions, mutual: Boolean(files.clientCaPath), ...(files.clientCns ? { clientCns: files.clientCns } : {}) }
}

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const CLIENT_AUTH_OID = '1.3.6.1.5.5.7.3.2'

/**
 * 検証済みの証明書が「クライアントとして使ってよいもの」か。
 * Node は握手で EKU を見ないので、同じ CA が出したサーバー証明書（serverAuth だけ）を
 * クライアントとして出されても authorized になる。上流のサーバー証明書の鍵は Synapstor の
 * ホストにあるので、それを持ち出されてもプロキシに化けられないよう、EKU があれば clientAuth を求める。
 */
function acceptableClientCert(socket: TLSSocket, allowedCns: string[] | undefined): boolean {
  const cert = socket.getPeerCertificate?.()
  if (!cert || Object.keys(cert).length === 0) return false
  const eku = (cert as { ext_key_usage?: string[] }).ext_key_usage
  if (eku && !eku.includes(CLIENT_AUTH_OID)) return false
  if (!allowedCns || allowedCns.length === 0) return true
  const cn = cert.subject?.CN
  const names = Array.isArray(cn) ? cn : cn ? [cn] : []
  return names.some((name) => allowedCns.includes(name))
}

/**
 * mTLS のときに fetch を包む。検証済みのクライアント証明書が無い要求は 403 で断る。
 * allowedCns があれば、その CN の証明書だけを通す。
 * 例外はループバック（同じコンテナ・同じホストのプロセス）からの要求だけ。
 */
export function requireClientCert<A extends unknown[]>(
  fetch: (request: Request, ...rest: A) => Response | Promise<Response>,
  allowedCns?: string[],
): (request: Request, ...rest: A) => Response | Promise<Response> {
  return (request, ...rest) => {
    const incoming = (rest[0] as { incoming?: IncomingMessage } | undefined)?.incoming
    const socket = incoming?.socket as TLSSocket | undefined
    if (socket?.authorized === true && acceptableClientCert(socket, allowedCns)) return fetch(request, ...rest)
    if (LOOPBACK_ADDRESSES.has(socket?.remoteAddress ?? '')) return fetch(request, ...rest)
    return new Response('client certificate required\n', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', connection: 'close' } })
  }
}
