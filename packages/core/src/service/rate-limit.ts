import { SynapstorError } from '@synapstor/shared'
import type { Clock } from '../util/clock.js'

/**
 * 書き込みのレート制限（principal ごとのトークンバケツ）。
 *
 * 暴走したエージェントがループで create_node を叩き続けると、revisions は追記のみで
 * 消せないため履歴が取り返しのつかない量に膨らむ。そこで書き込みだけを principal 単位で絞る。
 * 読み取りは絞らない（検索を繰り返すのは正当な使い方で、DB も膨らまない）。
 *
 * 単一プロセス（serve が唯一の書き手、decisions §4）なのでメモリに持てば足りる。再起動で満タンに戻るのは許容。
 */
export interface RateLimitOptions {
  /** 1 分あたりの補充量。既定 30。 */
  writesPerMinute: number
  /** 貯められる上限（連続で書ける数）。既定は writesPerMinute と同じ。 */
  burst?: number
}

export class WriteRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>()
  private readonly capacity: number
  private readonly perMs: number

  constructor(
    private readonly clock: Clock,
    options: RateLimitOptions = { writesPerMinute: 30 },
  ) {
    this.capacity = options.burst ?? options.writesPerMinute
    this.perMs = options.writesPerMinute / 60_000
  }

  /** 1 つ消費する。空なら RATE_LIMITED を投げる。 */
  take(key: string): void {
    const now = this.clock.now().getTime()
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now }
    const refilled = Math.min(this.capacity, bucket.tokens + (now - bucket.updatedAt) * this.perMs)
    if (refilled < 1) {
      const waitMs = (1 - refilled) / this.perMs
      this.buckets.set(key, { tokens: refilled, updatedAt: now })
      const retry = Math.max(1, Math.ceil(waitMs / 1000))
      throw new SynapstorError('RATE_LIMITED', '書き込みが多すぎます', `Wait ${retry}s before writing again. Batch changes into one propose_mutation with several ops.`, {
        retry_after_s: retry,
      })
    }
    this.buckets.set(key, { tokens: refilled - 1, updatedAt: now })
  }
}
