// リンクカードの取得の列（decisions §48）。書き込みの後に change_log の続きを読み、head の本文のカードの URL を取りに行く。
// 書き込みのトランザクションには外への通信を入れない（遅い相手で書き込みを待たせない・失敗で書き込みを戻さない）。
import { extractCardUrls } from '@synapstor/markdown-core'
import type { LinkCardView } from '@synapstor/shared'

import type { LinkCardRow, Repositories } from '../repositories.js'
import type { Clock } from '../util/clock.js'
import { urlKey } from './clean.js'
import { fetchCard, type Fetcher } from './fetch-card.js'
import { LinkCardImageStore, type StoredImage } from './images.js'
import { LinkCardVideoStore } from './videos.js'
import { sniff } from '../files/sniff.js'
import { safeFetch } from '../net/safe-fetch.js'

export interface LinkCardOptions {
  /** 既定 true。false なら取りに行かない（画面はドメインだけのカード）。 */
  enabled?: boolean
  /** 取りに行かないホスト名（自分の公開名・VPS など。サブドメインも）。 */
  denyHosts?: string[]
  /** テストで差し替える。 */
  fetcher?: Fetcher
  /** 画像の置き場（serve は DB の隣の link-card-images）。無ければ画像を取らない。 */
  imageDir?: string
  /** 動画の置き場（serve は DB の隣の link-card-videos、X の動画だけ）。無ければ動画は表紙だけ。 */
  videoDir?: string
}

/** 控えの images 列の 1 つ（JSON）。video は表紙の動画の sha256（X の投稿の動画・GIF、2026-12-08 の追記）。 */
interface StoredMedia extends StoredImage {
  video?: string
  loop?: boolean
}

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
/** 期限。成功は 7 日、失敗は 1 日（一時的な失敗をいつまでも引きずらない）、LAN 宛ては 7 日。 */
const TTL = { ok: 7 * DAY, failed: DAY, blocked: 7 * DAY } as const
/** 期限が切れてからこの日数が経った控えは消す（URL に秘密が混ざりうる。ノードを完全に消した後に残し続けない）。 */
const PRUNE_AFTER = 7 * DAY
/** 列の長さ。取り込みなどで溢れた分は捨てる（人の「取り直す」か、次の書き込みで拾う）。 */
const QUEUE_MAX = 200
/** 同時に取りに行く数・1 分あたりの数。同じホストへは同時に 1 本。自宅の回線から外へ一斉に出ないように。 */
const CONCURRENCY = 2
const PER_MINUTE = 30
/** 書き込みとして読む change_log の種類（提案はまだ head ではないので取りに行かない。承認されたら approved が来る）。 */
const HEAD_KINDS = new Set(['created', 'updated', 'moved', 'approved'])

export class LinkCardService {
  readonly enabled: boolean
  readonly images: LinkCardImageStore | null
  readonly videos: LinkCardVideoStore | null
  private cursor: number | null = null
  private readonly queue = new Map<string, string>()
  private readonly inflightHosts = new Set<string>()
  private inflight = 0
  private started: number[] = []
  private lastPrune = 0
  private waiter: NodeJS.Timeout | null = null
  private idle: Array<() => void> = []

  constructor(
    private readonly repos: Repositories,
    private readonly clock: Clock,
    private readonly options: LinkCardOptions = {},
  ) {
    this.enabled = options.enabled !== false
    this.images = options.imageDir ? new LinkCardImageStore(options.imageDir) : null
    this.videos = options.videoDir ? new LinkCardVideoStore(options.videoDir) : null
  }

  /** 配る動画のファイル（MP4 だけ。中身を読み直して確かめる）。 */
  videoFile(sha256: string): { path: string; size: number } | null {
    return this.videos?.pathOf(sha256) ?? null
  }

  /** 配る画像。中身で種類を決め直す（置き場のファイルを信じきらない）。 */
  readImage(sha256: string): { bytes: Buffer; mime: string } | null {
    const bytes = this.images?.read(sha256) ?? null
    if (!bytes) return null
    const sniffed = sniff(bytes.subarray(0, 4096))
    if (!sniffed.ok || !['image/jpeg', 'image/png', 'image/webp'].includes(sniffed.mime)) return null
    return { bytes, mime: sniffed.mime }
  }

  /** 控えを返す（取りに行かない）。期限切れでも返す（古い中身でも、無いよりよい。次の書き込みで取り直す）。 */
  list(urls: string[]): LinkCardView[] {
    const keys = new Map<string, string>()
    for (const url of urls) {
      const key = urlKey(url)
      if (key) keys.set(key, url)
    }
    return this.repos.linkCards.getMany([...keys.keys()]).map((row) => ({
      url: keys.get(row.url_key) ?? row.url,
      state: row.state,
      provider: row.provider,
      site_name: row.site_name,
      title: row.title,
      description: row.description,
      author: row.author,
      fetched_at: row.fetched_at,
      images: imagesOf(row.images).map((image) => ({
        url: `/api/link-cards/images/${image.sha256}`,
        width: image.width,
        height: image.height,
        video_url: image.video ? `/api/link-cards/videos/${image.video}` : null,
        loop: image.video ? image.loop === true : false,
      })),
      media: row.media,
    }))
  }

  /**
   * change_log の続きを読み、反映された書き込みのノードの URL を列に積む。最初の呼び出しは位置を決めるだけ
   * （起動前の書き込みを一斉に取りに行かない）。積んだ数。
   */
  collect(): number {
    if (!this.enabled) return 0
    if (this.cursor === null) {
      this.cursor = this.repos.changeLog.latestSeq()
      return 0
    }
    const entries = this.repos.changeLog.listSince(this.cursor, 500)
    const nodes = new Set<string>()
    for (const entry of entries) {
      this.cursor = Math.max(this.cursor, entry.seq)
      if (HEAD_KINDS.has(entry.kind)) nodes.add(entry.node_id)
    }
    let queued = 0
    for (const id of nodes) queued += this.enqueueNode(id, false)
    this.prune()
    return queued
  }

  /** そのノードの head のカードを列に積む。force なら期限内のものも取り直す。積んだ数。 */
  enqueueNode(nodeId: string, force: boolean): number {
    if (!this.enabled) return 0
    const node = this.repos.nodes.findById(nodeId)
    if (!node || node.status === 'archived') return 0
    const urls = extractCardUrls(node.body)
    const now = this.clock.now().toISOString()
    const fresh = new Set(force ? [] : this.repos.linkCards.getMany(urls.map((u) => urlKey(u) ?? '')).filter((r) => r.expires_at > now).map((r) => r.url_key))
    let queued = 0
    for (const url of urls) {
      const key = urlKey(url)
      if (!key || fresh.has(key) || this.queue.has(key)) continue
      if (this.queue.size >= QUEUE_MAX) break
      this.queue.set(key, url)
      queued++
    }
    this.pump()
    return queued
  }

  /** 列が空になり、取得中のものが無くなるまで待つ（テストと終了用）。 */
  drain(): Promise<void> {
    if (this.queue.size === 0 && this.inflight === 0) return Promise.resolve()
    return new Promise((resolve) => this.idle.push(resolve))
  }

  stop(): void {
    this.queue.clear()
    if (this.waiter) clearTimeout(this.waiter)
    this.waiter = null
  }

  private prune(): void {
    const now = this.clock.now().getTime()
    if (now - this.lastPrune < HOUR) return
    this.lastPrune = now
    this.repos.linkCards.deleteExpiredBefore(new Date(now - PRUNE_AFTER).toISOString())
    // 控えから指されなくなった画像を消す（書き直しで別の画像になった分・消した控えの分）
    const referenced = this.repos.linkCards.referencedMedia()
    this.images?.prune(referenced.images)
    this.videos?.prune(referenced.videos)
  }

  private pump(): void {
    const nowMs = Date.now()
    this.started = this.started.filter((t) => nowMs - t < 60_000)
    while (this.inflight < CONCURRENCY && this.queue.size > 0) {
      if (this.started.length >= PER_MINUTE) {
        // 1 分の枠を使い切った。いちばん古い 1 本が枠から出たら続ける
        if (!this.waiter) {
          this.waiter = setTimeout(() => {
            this.waiter = null
            this.pump()
          }, 60_000 - (nowMs - this.started[0]!) + 10)
          this.waiter.unref?.()
        }
        return
      }
      const next = [...this.queue.entries()].find(([key]) => !this.inflightHosts.has(new URL(key).hostname))
      if (!next) return
      const [key, url] = next
      this.queue.delete(key)
      const host = new URL(key).hostname
      this.inflight++
      this.inflightHosts.add(host)
      this.started.push(nowMs)
      void this.fetchOne(key, url).finally(() => {
        this.inflight--
        this.inflightHosts.delete(host)
        this.pump()
        if (this.queue.size === 0 && this.inflight === 0) for (const resolve of this.idle.splice(0)) resolve()
      })
    }
    if (this.queue.size === 0 && this.inflight === 0) for (const resolve of this.idle.splice(0)) resolve()
  }

  private async fetchOne(key: string, url: string): Promise<void> {
    const fetchOptions = { denyHosts: this.options.denyHosts ?? [] }
    const fetcher = this.options.fetcher ?? safeFetch
    const { image_urls: imageUrls, video_urls: videoUrls, ...card } = await fetchCard(key, fetchOptions, fetcher)
    // 画像は 1 枚ずつ順に（同じホストへ並べて投げない）。取れなかった画像は飛ばし、カードは文字だけでも出す。
    // 動画は表紙が取れたものだけ取りに行く（表紙の無い動画は画面に置き場所が無い）。取れなければ表紙に ▶ のまま
    const stored: StoredMedia[] = []
    if (this.images && card.state === 'ok') {
      for (const [i, imageUrl] of imageUrls.entries()) {
        const image = await this.images.fetchAndStore(imageUrl, fetcher, fetchOptions)
        if (!image) continue
        const candidates = videoUrls[i]
        const video = candidates && this.videos ? await this.videos.fetchAndStore(candidates.urls, fetcher, fetchOptions) : null
        stored.push(video ? { ...image, video, loop: candidates!.loop } : image)
      }
    }
    const at = this.clock.now()
    const row: LinkCardRow = {
      url_key: key,
      url,
      ...card,
      media: stored.length > 0 ? card.media : null,
      images: stored.length > 0 ? JSON.stringify(stored) : null,
      fetched_at: at.toISOString(),
      expires_at: new Date(at.getTime() + TTL[card.state]).toISOString(),
    }
    try {
      this.repos.linkCards.upsert(row)
    } catch {
      // DB を閉じた後に返ってきた取得などは捨てる（控えなので、次の書き込みで取り直せる）
    }
  }
}

function imagesOf(json: string | null): StoredMedia[] {
  if (!json) return []
  try {
    const value = JSON.parse(json) as unknown
    if (!Array.isArray(value)) return []
    return value.filter(
      (v): v is StoredMedia =>
        v !== null &&
        typeof v === 'object' &&
        /^[0-9a-f]{64}$/.test(String((v as StoredMedia).sha256)) &&
        Number.isFinite((v as StoredMedia).width) &&
        Number.isFinite((v as StoredMedia).height),
    ).map((v) => (v.video !== undefined && !/^[0-9a-f]{64}$/.test(String(v.video)) ? { ...v, video: undefined } : v))
  } catch {
    return []
  }
}
