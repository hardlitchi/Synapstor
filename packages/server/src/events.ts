import type { SynapstorCore } from '@synapstor/core'
import { sessionLiveness, type ChangeEntry, type SessionView } from '@synapstor/shared'

/**
 * =============================================================================
 * 変更の配信元（SSE /api/events）
 * =============================================================================
 * change_log を seq の続きから読み、購読者に配る。core の書き込みに直接フックせず、
 * DB を短い間隔で見に行く方式にしたのは、CLI（token / export）など serve 以外の書き込みも
 * 同じ経路で拾えるのと、core に「書いたら知らせる」口を足さずに済むため。
 * serve 内の書き込みの後は poke() で即座に見に行くので、画面の反映は待たせない。
 *
 * セッション（report_status）は版を作らず change_log にも載らないので、sessions の
 * last_seen_at / state の変化を別に見て `session` イベントとして配る。
 *
 * 購読者がいないときはタイマーを止める（テストや CLI からの利用で常駐させない）。
 */

export type FeedEvent = { type: 'change'; entry: ChangeEntry } | { type: 'session'; session: SessionView }

export type FeedListener = (event: FeedEvent) => void

export class ChangeFeed {
  private readonly listeners = new Set<FeedListener>()
  private timer: NodeJS.Timeout | null = null
  private cursor: number
  private sessionMarks: Map<string, string> | null = null

  constructor(
    private readonly core: SynapstorCore,
    private readonly intervalMs = 1000,
  ) {
    this.cursor = core.repos.changeLog.latestSeq()
  }

  get latestSeq(): number {
    return this.cursor
  }

  subscribe(listener: FeedListener): () => void {
    if (this.listeners.size === 0) {
      // 止まっていた間の変更は購読者がいないので配らない（再接続側が Last-Event-ID で取り直す）
      this.cursor = this.core.repos.changeLog.latestSeq()
      this.sessionMarks = null
      this.markSessions()
    }
    this.listeners.add(listener)
    this.ensureTimer()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.stop()
    }
  }

  /** seq より後ろを古い順に（Last-Event-ID からの再送用）。 */
  replaySince(seq: number, limit = 500): ChangeEntry[] {
    return this.core.repos.changeLog.listSince(seq, limit)
  }

  /** serve 内で書いた直後に呼ぶ。次の周期を待たずに配る。 */
  poke(): void {
    if (this.listeners.size > 0) this.poll()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private ensureTimer(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.poll(), this.intervalMs)
    // 配信のためだけにプロセスを生かし続けない
    this.timer.unref()
  }

  private poll(): void {
    try {
      for (;;) {
        const entries = this.core.repos.changeLog.listSince(this.cursor, 200)
        if (entries.length === 0) break
        for (const entry of entries) this.emit({ type: 'change', entry })
        this.cursor = entries[entries.length - 1]!.seq
        if (entries.length < 200) break
      }
      this.markSessions()
    } catch (error) {
      // DB が一時的にロックされていても配信を止めない。次の周期でやり直す
      console.error('[synapstor] change feed poll failed:', error)
    }
  }

  private markSessions(): void {
    const sessions = this.core.repos.sessions.list({ limit: 100 })
    const now = this.core.clock.now()
    const next = new Map<string, string>()
    for (const session of sessions) {
      const mark = `${session.state}|${session.last_seen_at}`
      next.set(session.id, mark)
      if (this.sessionMarks && this.sessionMarks.get(session.id) !== mark) {
        this.emit({
          type: 'session',
          session: {
            ...session,
            liveness: sessionLiveness(session, now),
            last_event: this.core.repos.sessions.lastEvent(session.id),
          },
        })
      }
    }
    this.sessionMarks = next
  }

  private emit(event: FeedEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[synapstor] event listener failed:', error)
      }
    }
  }
}
