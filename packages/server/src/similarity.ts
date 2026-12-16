import type { SynapstorCore } from '@synapstor/core'

/**
 * 内容の近さの重い計算を、書き込みの後に間を置いてまとめて回す（decisions §27、ミラーのスケジューラと同じ考え方）。
 *
 * - 字面（lexical）の全組・地図は同期の計算で、数百件で 1 秒弱。人が地図を開いたときに待たせないよう先に作っておく。
 *   エージェントが続けて書いている間は回さず、静かになってから 1 回だけ
 * - 埋め込み API（semantic）は、足りない分を小分けに計算する。失敗したら間を延ばして続ける（書き込みは止めない）
 *
 * 起動直後には走らせない（listen を遅らせると compose のヘルスチェックや Blue-Green の切り替えが切れるため）。
 * start() は listen の後で呼ぶ。
 */
export class SimilarityScheduler {
  private warmTimer: NodeJS.Timeout | null = null
  private semanticTimer: NodeJS.Timeout | null = null
  private semanticRunning = false
  private stopped = false
  private failures = 0

  constructor(
    private readonly core: SynapstorCore,
    private readonly options: {
      warmDelayMs?: number
      onError?: (error: unknown) => void
      /** 全組の計算に掛かった時間。同期の計算で、その間は MCP・Web が待つ。worker に逃がすかどうかを実測で決めるため */
      onWarm?: (ms: number) => void
    } = {},
  ) {}

  start(): void {
    this.schedule(this.options.warmDelayMs ?? 3000)
  }

  /** 書き込みの後に呼ぶ。続けて呼ばれても、静かになってから 1 回だけ回す。 */
  schedule(delayMs = this.options.warmDelayMs ?? 5000): void {
    if (this.stopped) return
    if (this.warmTimer) clearTimeout(this.warmTimer)
    this.warmTimer = setTimeout(() => {
      this.warmTimer = null
      try {
        const started = performance.now()
        this.core.similarity.warm()
        this.options.onWarm?.(performance.now() - started)
      } catch (error) {
        this.options.onError?.(error)
      }
      this.kickSemantic(0)
    }, delayMs)
    this.warmTimer.unref()
  }

  stop(): void {
    this.stopped = true
    if (this.warmTimer) clearTimeout(this.warmTimer)
    if (this.semanticTimer) clearTimeout(this.semanticTimer)
  }

  private kickSemantic(delayMs: number): void {
    if (this.stopped || this.semanticRunning || this.semanticTimer) return
    this.semanticTimer = setTimeout(() => {
      this.semanticTimer = null
      void this.runSemantic()
    }, delayMs)
    this.semanticTimer.unref()
  }

  private async runSemantic(): Promise<void> {
    if (this.stopped) return
    this.semanticRunning = true
    try {
      const result = await this.core.similarity.syncSemantic()
      if (result.error) {
        this.failures++
        // 1 分 → 2 分 → … 最大 30 分。送り先が落ちている間に API を叩き続けない
        this.semanticRunning = false
        this.kickSemantic(Math.min(30, 2 ** (this.failures - 1)) * 60_000)
        return
      }
      this.failures = 0
      this.semanticRunning = false
      // 残りがあれば少し間を置いて続ける（serve の CPU を食い潰さず、Web・MCP の応答を先に通す）
      if (result.remaining > 0) this.kickSemantic(1000)
    } catch (error) {
      this.semanticRunning = false
      this.options.onError?.(error)
    }
  }
}
