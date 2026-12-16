// リンクカードの動画（X の投稿の動画・GIF、decisions §48 の 2026-12-08 の追記。利用者の選択「動画もその場で再生」）。
// 画像と同じく、ブラウザに video.twimg.com を直に読ませない（閲覧者の IP が X に漏れ、CSP の media-src も緩めることになる）。
// サーバーが書き込みの後に取り、中身が MP4 であることを確かめ、自分の origin から Range つきで配る（iPhone の Safari は Range が無いと再生しない）。
// MP4 のメタデータは剥がさない（X が配り直すために符号化し直したもので、撮影端末の位置情報は残っていない。剥がす実装も持っていない）。
import { closeSync, openSync, readSync } from 'node:fs'

import { LINK_CARD_VIDEO_MAX_BYTES } from '@synapstor/shared'

import { sniff } from '../files/sniff.js'
import type { SafeFetchOptions } from '../net/safe-fetch.js'
import type { Fetcher } from './fetch-card.js'
import { ShaFileStore } from './sha-store.js'

/** 置き場の合計の上限（25MB の動画で 40 本分。超えたら新しい動画は取らず、表紙だけのカードにする）。 */
const DEFAULT_TOTAL_MAX_BYTES = 1024 * 1024 * 1024
/** 25MB を家庭の上りでなく下りで取るので 5 秒では足りない。列は同時 2 本なので、長く掛かっても他の取得は止まらない。 */
const VIDEO_TIMEOUT_MS = 60_000

export class LinkCardVideoStore {
  private readonly files: ShaFileStore

  constructor(
    readonly dir: string,
    totalMaxBytes = DEFAULT_TOTAL_MAX_BYTES,
  ) {
    this.files = new ShaFileStore(dir, totalMaxBytes)
  }

  /** 候補の URL を順に試し、最初に取れて確かめられたものを置く。sha256 か null。 */
  async fetchAndStore(urls: readonly string[], fetcher: Fetcher, options: SafeFetchOptions): Promise<string | null> {
    const { stopAt: _stopAt, ...rest } = options
    for (const url of urls) {
      let result
      try {
        result = await fetcher(url, { ...rest, accept: 'video/mp4', maxBytes: LINK_CARD_VIDEO_MAX_BYTES + 1, timeoutMs: VIDEO_TIMEOUT_MS })
      } catch {
        continue // 時間切れなど。次の（軽い）候補へ
      }
      if (result.status < 200 || result.status >= 300 || result.body.length === 0) continue
      // 上限を超えたものは切れているので捨て、次の（低い画質の）候補へ
      if (result.body.length > LINK_CARD_VIDEO_MAX_BYTES) continue
      const sha = this.save(new Uint8Array(result.body))
      if (sha) return sha
    }
    return null
  }

  /** 中身が MP4 なら置く（QuickTime・WebM・ほかは断る。配る種類を 1 つに絞る）。 */
  save(bytes: Uint8Array): string | null {
    if (bytes.length === 0 || bytes.length > LINK_CARD_VIDEO_MAX_BYTES) return null
    const sniffed = sniff(bytes.subarray(0, 4096))
    if (!sniffed.ok || sniffed.mime !== 'video/mp4') return null
    return this.files.put(bytes)
  }

  /** 配るときのファイル。種類は先頭を読み直して確かめる（置き場のファイルを信じきらない）。 */
  pathOf(sha256: string): { path: string; size: number } | null {
    const found = this.files.pathOf(sha256)
    if (!found) return null
    const head = Buffer.alloc(Math.min(4096, found.size))
    try {
      const fd = openSync(found.path, 'r')
      try {
        readSync(fd, head, 0, head.length, 0)
      } finally {
        closeSync(fd)
      }
    } catch {
      return null
    }
    const sniffed = sniff(head)
    return sniffed.ok && sniffed.mime === 'video/mp4' ? found : null
  }

  prune(referenced: ReadonlySet<string>): number {
    return this.files.prune(referenced)
  }
}
