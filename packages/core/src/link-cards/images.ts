// リンクカードの画像（OGP 画像・X の写真・動画の表紙・YouTube のサムネイル、decisions §48 の 2026-12-07 の追記）。
// 外の画像はブラウザに直に読ませない（閲覧者の IP・既読が先方に漏れ、CSP も緩めることになる）。サーバーが書き込みの後に取り、
// 種類を中身で決め、位置情報などを剥がし、寸法を確かめてから、自分の origin で配る。添付（files）とは別の置き場にする
// （files の行は消せず容量にも数わる。こちらは作り直せる控えなので、使われなくなったら消してよい）。
import { imageSize, sniff } from '../files/sniff.js'
import { stripMetadata } from '../files/strip.js'
import type { SafeFetchOptions } from '../net/safe-fetch.js'
import type { Fetcher } from './fetch-card.js'
import { ShaFileStore } from './sha-store.js'

export interface StoredImage {
  sha256: string
  mime: string
  width: number
  height: number
}

/** 1 枚の上限。カードの画像はサムネイルなので小さく抑える（X の写真の large でも 1MB 前後）。 */
export const LINK_CARD_IMAGE_MAX_BYTES = 3 * 1024 * 1024
/** 寸法の上限。小さなファイルで巨大な画像を作り、開いた端末のタブを落とすのを防ぐ。 */
const MAX_SIDE = 8192
const MAX_PIXELS = 40_000_000
/** 置き場の合計の上限（超えたら新しい画像は取らない。古い控えの期限切れで減る）。 */
const DEFAULT_TOTAL_MAX_BYTES = 512 * 1024 * 1024
/** 配る種類。位置情報を剥がせる形式だけ（GIF・AVIF は剥がせないので取らない）。 */
const ACCEPT_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp'])

export class LinkCardImageStore {
  private readonly files: ShaFileStore

  constructor(
    readonly dir: string,
    totalMaxBytes = DEFAULT_TOTAL_MAX_BYTES,
  ) {
    this.files = new ShaFileStore(dir, totalMaxBytes)
  }

  /** url の画像を取り、確かめて置く。だめなら null（カードは画像なしで出る）。 */
  async fetchAndStore(url: string, fetcher: Fetcher, options: SafeFetchOptions): Promise<StoredImage | null> {
    let result
    const { stopAt: _stopAt, ...rest } = options
    try {
      // 上限 + 1 バイトまで読み、超えたら捨てる（safeFetch は上限で黙って切るので、切れた画像を保存しないため）
      result = await fetcher(url, { ...rest, accept: 'image/webp,image/png,image/jpeg', maxBytes: LINK_CARD_IMAGE_MAX_BYTES + 1 })
    } catch {
      return null
    }
    if (result.status < 200 || result.status >= 300 || result.body.length > LINK_CARD_IMAGE_MAX_BYTES || result.body.length === 0) return null
    return this.save(new Uint8Array(result.body))
  }

  /** 中身で種類を決め、メタデータを剥がし、寸法を確かめて置く。 */
  save(input: Uint8Array): StoredImage | null {
    const sniffed = sniff(input.subarray(0, 4096))
    if (!sniffed.ok || !ACCEPT_MIMES.has(sniffed.mime) || sniffed.strip === null) return null
    let bytes: Uint8Array
    try {
      bytes = stripMetadata(sniffed.strip, input)
    } catch {
      return null
    }
    const size = imageSize(sniffed.mime, bytes)
    if (!size || size.width <= 0 || size.height <= 0 || size.width > MAX_SIDE || size.height > MAX_SIDE || size.width * size.height > MAX_PIXELS) return null
    const sha256 = this.files.put(bytes)
    return sha256 ? { sha256, mime: sniffed.mime, width: size.width, height: size.height } : null
  }

  read(sha256: string): Buffer | null {
    return this.files.read(sha256)
  }

  /** どの控えからも指されていない画像を消す。消した数。 */
  prune(referenced: ReadonlySet<string>): number {
    return this.files.prune(referenced)
  }
}
