// 本文に書かれた任意の URL をサーバーが取りに行くための GET（リンクカード、decisions §48）。SSRF の守りをここに集める。
// フォージの取得（forge/http.ts）と違い、宛先は書き手（エージェントを含む）が決めるので、より厳しく絞る。
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'

import { isPublicAddress } from './address.js'

/*
 * 守ること（2026-12-06 のチーム検討。Synapstor は自宅 LAN の中にいるので、ここが破れると LAN の機器に届く）:
 * - GET だけ。http(s) だけ。ポートは 80 / 443 だけ（LAN の管理画面は 8080 などに多い）。URL の認証情報は断る。
 * - ホスト名に IP を直に書いた URL は断る（名前解決を通らず、表記の揺れで判定をすり抜けやすい）。
 *   ドットの無い名前・.local・.lan・.internal・.home.arpa・localhost は断る（LAN の名前）。設定で足した名前も断る。
 * - 名前解決は IPv4 だけ。家庭の IPv6 は NAS なども公開のアドレスを持ち、形で内外を分けられないため。
 *   解決した IP を接続そのものに使う lookup の中で確かめる（確かめてからつなぐまでに DNS を差し替える rebinding が効かない）。
 * - リダイレクトは 3 回まで追い、そのたびに上の検査をやり直す。https から http への格下げは断る。
 * - 全体で 5 秒（無通信の時間ではなく、最初から数える。1 バイトずつ垂らされても終わる）。本文は 256KB まで。
 * - Cookie・認証ヘッダは送らない。User-Agent にインスタンスや人の名前を出さない。
 * - エラー文に応答の本文を入れない。
 */

export interface SafeFetchOptions {
  /** 断るホスト名（自分の公開名など）。小文字で比べ、そのサブドメインも断る。 */
  denyHosts?: readonly string[]
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
  accept?: string
  /** これが出たら読むのをやめる（HTML の </head>）。 */
  stopAt?: RegExp
  /** テストだけが使う（ループバックの試験用サーバーにつなぐため）。設定からは渡さない。 */
  testAllowLoopback?: boolean
}

export interface SafeFetchResult {
  status: number
  /** リダイレクトを追った後の URL。 */
  url: string
  contentType: string
  body: Buffer
}

/** 取りに行かなかった・行けなかった理由。blocked は宛先そのものが許されないもの（再試行しても同じ）。 */
export class SafeFetchError extends Error {
  constructor(
    readonly code: 'blocked' | 'timeout' | 'too_large' | 'redirect' | 'network' | 'bad_url',
    message: string,
  ) {
    super(message)
    this.name = 'SafeFetchError'
  }
}

const LAN_SUFFIXES = ['.local', '.lan', '.internal', '.home.arpa', '.localhost', '.intranet', '.corp', '.home']
const USER_AGENT = 'Mozilla/5.0 (compatible; LinkCardBot/1.0)'

/** 宛先の URL を確かめる。だめなら SafeFetchError を投げる。 */
export function checkTarget(raw: string, options: SafeFetchOptions = {}): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new SafeFetchError('bad_url', 'URL が読めません')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new SafeFetchError('blocked', 'http と https だけを取りに行きます')
  if (url.username || url.password) throw new SafeFetchError('blocked', 'URL に認証情報が入っています')
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(host)) {
    if (!(options.testAllowLoopback && host === '127.0.0.1')) throw new SafeFetchError('blocked', 'IP アドレスを直に書いた URL は取りに行きません')
  } else {
    if (!host.includes('.') || host === 'localhost' || LAN_SUFFIXES.some((s) => host.endsWith(s))) throw new SafeFetchError('blocked', `${host} は LAN の名前です`)
    for (const deny of options.denyHosts ?? []) {
      const d = deny.toLowerCase()
      if (d && (host === d || host.endsWith(`.${d}`))) throw new SafeFetchError('blocked', `${host} は取りに行かない宛先です`)
    }
  }
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
  if (port !== 80 && port !== 443 && !options.testAllowLoopback) throw new SafeFetchError('blocked', `ポート ${port} へは取りに行きません`)
  return url
}

function guardedLookup(): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, family: 4, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0)
      const list = (addresses as unknown as LookupAddress[]).filter((a) => a.family === 4 && isPublicAddress(a.address))
      if (list.length === 0) return callback(new SafeFetchError('blocked', `${hostname} は LAN などのアドレスを指しています`), '', 0)
      if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list)
      callback(null, list[0]!.address, 4)
    })
  }
}

function getOnce(url: URL, options: SafeFetchOptions, deadline: number): Promise<{ res: IncomingMessage; body: Buffer | null; location: string | null }> {
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return reject(new SafeFetchError('timeout', '時間内に応答がありませんでした'))
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const fail = (e: SafeFetchError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.destroy()
      reject(e)
    }
    const req = send(
      url,
      {
        method: 'GET',
        headers: { 'user-agent': USER_AGENT, accept: options.accept ?? 'text/html,application/xhtml+xml', 'accept-language': 'ja,en;q=0.8' },
        ...(options.testAllowLoopback && url.hostname === '127.0.0.1' ? {} : { lookup: guardedLookup() }),
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) {
          res.resume()
          settled = true
          clearTimeout(timer)
          return resolve({ res, body: null, location: typeof res.headers.location === 'string' ? res.headers.location : null })
        }
        const maxBytes = options.maxBytes ?? 256 * 1024
        const chunks: Buffer[] = []
        let size = 0
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve({ res, body: Buffer.concat(chunks), location: null })
        }
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          const room = maxBytes - size
          if (room <= 0) return
          const part = chunk.length > room ? chunk.subarray(0, room) : chunk
          chunks.push(part)
          size += part.length
          // 上限か </head> に届いたら、それまでで足りる（OGP は head にある）。残りは読まずに切る
          if (size >= maxBytes || (options.stopAt && options.stopAt.test(part.toString('latin1')))) {
            finish()
            res.destroy()
          }
        })
        res.on('end', finish)
        res.on('error', () => fail(new SafeFetchError('network', '応答の途中で切れました')))
      },
    )
    const timer = setTimeout(() => fail(new SafeFetchError('timeout', '時間内に応答がありませんでした')), remaining)
    req.on('error', (error) => fail(error instanceof SafeFetchError ? error : new SafeFetchError('network', `接続できません（${(error as NodeJS.ErrnoException).code ?? 'error'}）`)))
    req.end()
  })
}

/** 安全な GET。リダイレクトを追い、そのたびに宛先を確かめ直す。 */
export async function safeFetch(raw: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const deadline = Date.now() + (options.timeoutMs ?? 5000)
  let url = checkTarget(raw, options)
  const maxRedirects = options.maxRedirects ?? 3
  for (let hop = 0; ; hop++) {
    const { res, body, location } = await getOnce(url, options, deadline)
    if (body !== null) {
      return { status: res.statusCode ?? 0, url: url.toString(), contentType: String(res.headers['content-type'] ?? ''), body }
    }
    if (location === null) throw new SafeFetchError('redirect', 'リダイレクト先がありません')
    if (hop >= maxRedirects) throw new SafeFetchError('redirect', 'リダイレクトが多すぎます')
    let next: URL
    try {
      next = new URL(location, url)
    } catch {
      throw new SafeFetchError('redirect', 'リダイレクト先が読めません')
    }
    if (url.protocol === 'https:' && next.protocol === 'http:') throw new SafeFetchError('blocked', 'https から http へのリダイレクトは追いません')
    url = checkTarget(next.toString(), options)
  }
}
