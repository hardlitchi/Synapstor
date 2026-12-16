/**
 * 時計。
 *
 * サービス・レート制限・セッションの生死判定・ULID の採番がすべて同じ時計を見るよう、
 * ここで 1 つの口にしている。テストで「16 分経った」「1 分待った」を実時間を待たずに
 * 再現するため、`Date.now()` を直接呼ばずにこれを差し込む。
 */
export interface Clock {
  now(): Date
}

export const systemClock: Clock = { now: () => new Date() }

/** テスト用。`advance()` で進める。 */
export class ManualClock implements Clock {
  private current: number

  constructor(start: Date | string = '2026-10-29T10:00:00.000Z') {
    this.current = typeof start === 'string' ? Date.parse(start) : start.getTime()
  }

  now(): Date {
    return new Date(this.current)
  }

  advance(ms: number): void {
    this.current += ms
  }

  set(at: Date | string): void {
    this.current = typeof at === 'string' ? Date.parse(at) : at.getTime()
  }
}
