// サーバーから外へつなぐ前に、相手の IP が「インターネットの公開アドレス」かを判定する（SSRF の関所）。
// フォージの取得（forge/http.ts）とリンクカードの取得（net/safe-fetch.ts）が共用する。
import { BlockList, isIP } from 'node:net'

/*
 * 以前は文字列の先頭を見て判定していたが、Node の URL は `[::ffff:127.0.0.1]` を `[::ffff:7f00:1]` に
 * 書き換えるため、16 進の IPv4 射影・NAT64・6to4 に埋めた LAN の IPv4 が「公開」と判定されていた
 * （2026-12-06 の OGP カードの検討で発見）。ここでは IPv6 を 16 バイトに展開し、IPv4 を埋め込む形式は
 * 中の IPv4 を取り出して同じ規則で見る。範囲の照合は node:net の BlockList に任せる。
 */

const V4_DENY = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], // 「この網」
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // リンクローカル・クラウドのメタデータ
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF 予約
  ['192.0.2.0', 24], // 文書用
  ['192.88.99.0', 24], // 6to4 中継
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // 機器の試験用（LAN で使われることがある）
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3], // マルチキャスト・予約・ブロードキャスト
] as const) V4_DENY.addSubnet(net, prefix, 'ipv4')

const V6_DENY = new BlockList()
for (const [net, prefix] of [
  ['::', 96], // 未指定・ループバック・IPv4 互換（廃止）
  ['100::', 64], // 捨てる宛先
  ['2001::', 32], // Teredo（中の IPv4 を確かめにくいので断る）
  ['2001:db8::', 32], // 文書用
  ['fc00::', 7], // ULA
  ['fe80::', 10], // リンクローカル
  ['fec0::', 10], // サイトローカル（廃止だが動く機器がある）
  ['ff00::', 8], // マルチキャスト
] as const) V6_DENY.addSubnet(net, prefix, 'ipv6')

/** IPv6 のゾーン識別子（`%eth0` 等）を線形走査で外す。 */
function stripZoneId(address: string): string {
  const at = address.indexOf('%')
  return at === -1 ? address : address.slice(0, at)
}

/** IPv6 の文字列を 16 バイトに展開する。読めなければ null。 */
export function expandIpv6(address: string): number[] | null {
  let text = stripZoneId(address.toLowerCase())
  // 末尾がドット表記の IPv4 なら 16 進 2 語に直す（最後の `:` より後ろだけを見てバックトラックを避ける）
  const tailStart = text.lastIndexOf(':') + 1
  const tailPart = text.slice(tailStart)
  if (tailPart.includes('.')) {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tailPart) || isIP(tailPart) !== 4) return null
    const [a, b, c, d] = tailPart.split('.').map(Number) as [number, number, number, number]
    text = text.slice(0, tailStart) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null
  const words = [...head, ...Array<string>(fill).fill('0'), ...tail]
  if (words.length !== 8) return null
  const bytes: number[] = []
  for (const w of words) {
    if (!/^[0-9a-f]{1,4}$/.test(w)) return null
    const n = parseInt(w, 16)
    bytes.push(n >> 8, n & 0xff)
  }
  return bytes
}

/** IPv6 の中に IPv4 を埋め込む形式（射影・NAT64・6to4）なら、その IPv4 を返す。 */
function embeddedIpv4(bytes: number[]): string | null {
  const isZero = (from: number, to: number) => bytes.slice(from, to).every((b) => b === 0)
  // ::ffff:a.b.c.d（IPv4 射影）
  if (isZero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12, 16).join('.')
  // 64:ff9b::a.b.c.d（NAT64 の既定）と 64:ff9b:1::/48（ローカルの NAT64。中の位置は末尾 32 ビットとみなす）
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) return bytes.slice(12, 16).join('.')
  // 2002:aabb:ccdd::（6to4）
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return bytes.slice(2, 6).join('.')
  return null
}

/** この IP へつないでよいか（インターネットの公開アドレスか）。読めない文字列は false。 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !V4_DENY.check(address, 'ipv4')
  if (family !== 6) return false
  const bytes = expandIpv6(address)
  if (!bytes) return false
  const v4 = embeddedIpv4(bytes)
  if (v4) return isPublicAddress(v4)
  return !V6_DENY.check(stripZoneId(address), 'ipv6')
}
