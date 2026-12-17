/**
 * 接続元 IP ごとのレート制限（トークンバケツ）。公開した serve の入口（ログイン・OAuth・無効な資格情報の繰り返し）を
 * 総当たりや登録の乱発から守る。アカウントのロックはしない（攻撃者が持ち主を締め出せてしまうため）。
 * serve は 1 プロセスなのでメモリで足りる。再起動で満タンに戻るのは許容。
 */
export class IpRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>()
  private readonly perMs: number

  constructor(
    private readonly capacity: number,
    windowMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.perMs = capacity / windowMs
  }

  /** 1 つ消費する。空なら待つ秒数を返し、消費しない。 */
  take(key: string): { ok: true } | { ok: false; retryAfterS: number } {
    const result = this.peek(key)
    if (!result.ok) return result
    const bucket = this.buckets.get(key)!
    bucket.tokens -= 1
    return { ok: true }
  }

  /** 消費せずに、いま 1 つ使えるかだけを見る（認証の失敗の回数で入口を閉じるときに使う）。 */
  peek(key: string): { ok: true } | { ok: false; retryAfterS: number } {
    const now = this.now()
    if (this.buckets.size > 10_000) this.sweep(now)
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now }
    bucket.tokens = Math.min(this.capacity, bucket.tokens + (now - bucket.updatedAt) * this.perMs)
    bucket.updatedAt = now
    this.buckets.set(key, bucket)
    if (bucket.tokens < 1) return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - bucket.tokens) / this.perMs / 1000)) }
    return { ok: true }
  }

  /** 満タンに戻ったものを捨てる（覚えている IP が際限なく増えないように）。 */
  private sweep(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + (now - bucket.updatedAt) * this.perMs >= this.capacity) this.buckets.delete(key)
    }
  }
}
