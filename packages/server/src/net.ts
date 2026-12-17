import { isIP } from 'node:net'
import type { Context } from 'hono'
import { hostnameOf } from './guard.js'

/**
 * =============================================================================
 * 接続元の判定（リバースプロキシの内側で動くとき）
 * =============================================================================
 * TLS をリバースプロキシで終端すると、serve から見た接続元はいつもプロキシになる。そこで、
 * 直接の接続元（ソケットの相手）が設定で信頼したプロキシの IP のときだけ X-Forwarded-For を読み、
 * ログとレート制限の IP に使う。X-Forwarded-Host / -Proto は読まない。URL（issuer・ログイン URL・
 * Cookie の Secure）は publicUrl の設定だけから作り、ヘッダを偽っても変わらないようにするため。
 */

export interface PeerInfo {
  /** ソケットの相手。app.request()（テスト・同じプロセス内）では無い。 */
  peer: string | null
  /** 信頼するプロキシを考慮した接続元。ログとレート制限のキー。 */
  clientIp: string
  /** ループバックから、プロキシを経由せずに来た要求か（人の静的トークンを受けてよいか）。 */
  local: boolean
}

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1'])

/** `::ffff:10.0.0.1` のような IPv4 射影を素の IPv4 にそろえる（設定と比べるため）。 */
export function normalizeIp(ip: string): string {
  const value = ip.trim().toLowerCase()
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value)
  return mapped ? mapped[1]! : value
}

export function isLoopbackIp(ip: string): boolean {
  const value = normalizeIp(ip)
  return LOOPBACK_IPS.has(value) || value.startsWith('127.')
}

/** @hono/node-server は c.env.incoming に Node の IncomingMessage を入れる。 */
function socketPeer(c: Context): string | null {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  const address = env?.incoming?.socket?.remoteAddress
  return address ? normalizeIp(address) : null
}

const FORWARDING_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host']

export interface PeerOptions {
  trustProxy: ReadonlySet<string>
  /** 外向きの origin。そのホスト名宛ての要求はプロキシ経由とみなす（ループバックの publicUrl は除く）。 */
  publicUrl?: string
}

export function peerInfo(c: Context, options: PeerOptions): PeerInfo {
  const peer = socketPeer(c)
  let clientIp = peer ?? 'local'
  if (peer && options.trustProxy.has(peer)) {
    // 右から読み、信頼したプロキシを飛ばした最初のものを接続元とする。左側はクライアントが自由に書けるため
    const chain = (c.req.header('x-forwarded-for') ?? '')
      .split(',')
      .map((v) => normalizeIp(v))
      .filter((v) => isIP(v) !== 0)
    for (let i = chain.length - 1; i >= 0; i--) {
      if (!options.trustProxy.has(chain[i]!)) {
        clientIp = chain[i]!
        break
      }
    }
  }
  return { peer, clientIp, local: isLocal(c, peer, options) }
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1'])

/**
 * 「この端末から直接来た」とみなせるか。次の 3 つが全部そろったときだけ内側とする（迷ったら外側に倒す）:
 *   - ソケットの相手がループバック（app.request() のようにソケットが無い同じプロセス内の呼び出しも含む）
 *   - 転送のヘッダ（X-Forwarded-For など）が無い。同じ端末のプロキシが外からの要求を中継していることがあるため
 *   - Host がループバックの名前（localhost / 127.0.0.1 / ::1、ポートは問わない）。直接ポートに届いた要求が
 *     任意の Host を名乗っても内側にならないように、「公開のホスト名ではない」ではなく「ループバックの名前である」で決める
 * 外とみなして困るのは、人の静的トークンを外から使えないことだけ。
 */
function isLocal(c: Context, peer: string | null, _options: PeerOptions): boolean {
  if (peer !== null && !isLoopbackIp(peer)) return false
  if (FORWARDING_HEADERS.some((name) => c.req.header(name) !== undefined)) return false
  const host = hostnameOf(c.req.header('host') ?? new URL(c.req.url).host)
  return host !== null && LOOPBACK_HOSTNAMES.has(host)
}
