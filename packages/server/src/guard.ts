/**
 * =============================================================================
 * Host / Origin の検証（DNS rebinding 対策、decisions §14）
 * =============================================================================
 * 127.0.0.1 で待ち受けていても、攻撃者のドメインを 127.0.0.1 に向け直せば、ブラウザは
 * そのドメインの「同じ origin」として serve に話しかけられる（DNS rebinding）。
 * Host ヘッダは向け直した側のドメイン名のままなので、許可したホスト名以外を拒めば防げる。
 *
 * Origin も見るのは、別サイトの画面からの POST（CSRF）を Cookie の SameSite に加えて
 * もう一段止めるため。Origin を送らないクライアント（CLI・エージェント）は通す。
 * ポートは比べない。rebinding で偽れるのはホスト名で、ポートは攻撃の成否に関わらないため。
 */

/** 待ち受け先に関わらず、常に許可するループバックのホスト名。 */
export const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1']

export function buildHostAllowlist(bindHost: string, extra: string[]): Set<string> {
  const hosts = new Set(LOOPBACK_HOSTS)
  // 0.0.0.0 / :: は「全部のアドレスで待つ」意味で、ホスト名としては来ない
  if (bindHost !== '0.0.0.0' && bindHost !== '::') hosts.add(normalizeHostname(bindHost))
  for (const host of extra) {
    const normalized = normalizeHostname(host)
    if (normalized) hosts.add(normalized)
  }
  return hosts
}

/** `Host` ヘッダの値（`name:port` / `[v6]:port`）からホスト名だけを取り出す。 */
export function hostnameOf(hostHeader: string): string | null {
  const value = hostHeader.trim().toLowerCase()
  if (!value) return null
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end < 0) return null
    return value.slice(1, end)
  }
  // コロンが 2 つ以上なら括弧なしの IPv6（Host としては不正だが、名前の比較には使える）
  const colons = value.split(':').length - 1
  if (colons > 1) return value
  return value.split(':')[0] ?? null
}

function normalizeHostname(host: string): string {
  const value = host.trim().toLowerCase()
  if (value.startsWith('[')) return hostnameOf(value) ?? ''
  // 設定には `100.64.0.1` も `100.64.0.1:7777` も書けるようにする
  return hostnameOf(value) ?? ''
}

export type GuardResult = { ok: true } | { ok: false; reason: string }

export interface GuardOptions {
  /**
   * 外向きの origin（publicUrl）。Origin のホスト名がこれと同じなら、scheme とポートまで完全に一致することを求める
   * （同じホスト名の http の別ポートなど、外向きの画面を名乗る別の origin を通さないため）。
   */
  publicOrigin?: string
  /**
   * Origin を見ない。Cookie を受け付けない入口（/mcp、OAuth のトークン・登録、/.well-known）だけで使う。
   * そこは claude.ai のような別の origin から正当に呼ばれ、Cookie による CSRF の心配も無いため。Host は常に見る。
   */
  skipOrigin?: boolean
}

export function checkHostAndOrigin(allow: Set<string>, host: string | undefined, origin: string | undefined, options: GuardOptions = {}): GuardResult {
  const hostname = host ? hostnameOf(host) : null
  if (!hostname || !allow.has(hostname)) {
    return { ok: false, reason: `Host "${host ?? ''}" is not allowed` }
  }
  if (origin !== undefined && !options.skipOrigin) {
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      // `Origin: null`（file:// やサンドボックスの iframe）もここで落とす
      return { ok: false, reason: `Origin "${origin}" is not allowed` }
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !allow.has(hostnameOf(parsed.host) ?? '')) {
      return { ok: false, reason: `Origin "${origin}" is not allowed` }
    }
    if (options.publicOrigin) {
      const pub = new URL(options.publicOrigin)
      if (pub.hostname === parsed.hostname && pub.origin !== parsed.origin) return { ok: false, reason: `Origin "${origin}" is not allowed` }
    }
  }
  return { ok: true }
}
