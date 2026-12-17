import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'

import { isPublicAddress } from '../net/address.js'

/**
 * フォージの API を読むための GET（decisions §29 の第 2 段）。
 *
 * サーバーから外へ出る通信なので、次を守る（SSRF・DNS rebinding・トークンの漏れを防ぐ）:
 * - GET だけ。リダイレクトは追わない（3xx は失敗。別のホストへトークン付きで飛ばされないように）。
 * - 名前解決した IP を、接続そのものに使う lookup の中で確かめる（確かめた IP にそのままつなぐので、
 *   確かめてからつなぐまでに DNS の答えを差し替えられても効かない）。公開のフォージでは
 *   ループバック・プライベート・リンクローカル・CGNAT・メタデータ用の範囲を断る。LAN の Forgejo などは
 *   設定で allowPrivate を明示したときだけ通す。
 * - http は allowPrivate のときだけ（LAN の内側）。公開のホストへは https だけ。
 * - 10 秒で切り、応答は 1 MB まで。エラー文に応答の本文・トークン・クエリを入れない。
 */

export interface SafeGetOptions {
  headers: Record<string, string>
  allowPrivate: boolean
  timeoutMs?: number
  maxBytes?: number
}

export interface SafeGetResult {
  status: number
  body: unknown
}

export type SafeGet = (url: string, options: SafeGetOptions) => Promise<SafeGetResult>

export class ForgeHttpError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ForgeHttpError'
  }
}

// 判定は net/address.ts に移した（リンクカードの取得と共用。既存の import を壊さないよう再輸出する）
export { isPublicAddress } from '../net/address.js'

/** 接続に使う lookup。答えの IP を確かめ、だめなら接続そのものを失敗させる。 */
function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0)
      const list = (addresses as unknown as LookupAddress[]).filter((a) => allowPrivate || isPublicAddress(a.address))
      if (list.length === 0) return callback(new ForgeHttpError(`${hostname} はプライベートなアドレスを指しています（LAN のフォージなら allow_private を設定）`), '', 0)
      if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list)
      callback(null, list[0]!.address, list[0]!.family)
    })
  }
}

export const safeGetJson: SafeGet = (raw, options) =>
  new Promise((resolve, reject) => {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return reject(new ForgeHttpError('URL が読めません'))
    }
    if (url.username || url.password) return reject(new ForgeHttpError('URL に認証情報を入れないでください'))
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && options.allowPrivate)) {
      return reject(new ForgeHttpError('公開のフォージへは https で接続してください'))
    }
    // IP を直に書いた URL は lookup を通らないので、ここで確かめる
    const literal = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(literal) && !options.allowPrivate && !isPublicAddress(literal)) return reject(new ForgeHttpError(`${literal} はプライベートなアドレスです`))
    const maxBytes = options.maxBytes ?? 1024 * 1024
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = send(
      url,
      {
        method: 'GET',
        headers: { 'user-agent': 'synapstor', accept: 'application/json', ...options.headers },
        lookup: guardedLookup(options.allowPrivate),
        timeout: options.timeoutMs ?? 10_000,
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) {
          res.resume()
          return reject(new ForgeHttpError(`リダイレクトは追いません（${status}）`))
        }
        const chunks: Buffer[] = []
        let size = 0
        let tooBig = false
        res.on('data', (chunk: Buffer) => {
          if (tooBig) return
          size += chunk.length
          if (size > maxBytes) {
            // 応答を受け始めた後の destroy(err) は req の error に届かないので、ここで断ってから切る
            tooBig = true
            reject(new ForgeHttpError('応答が大きすぎます'))
            res.destroy()
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          if (tooBig) return
          const text = Buffer.concat(chunks).toString('utf8')
          let body: unknown = null
          try {
            body = text === '' ? null : JSON.parse(text)
          } catch {
            // 本文は返さない（エラーの画面などがトークンを反射していることがあるため）
            body = null
          }
          resolve({ status, body })
        })
        res.on('error', () => reject(new ForgeHttpError('応答の途中で切れました')))
      },
    )
    req.on('timeout', () => req.destroy(new ForgeHttpError('時間内に応答がありませんでした')))
    req.on('error', (error) => reject(error instanceof ForgeHttpError ? error : new ForgeHttpError(`接続できません（${(error as NodeJS.ErrnoException).code ?? 'error'}）`)))
    req.end()
  })
