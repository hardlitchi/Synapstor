import { MirrorExporter, type MirrorReport, type SynapstorCore } from '@synapstor/core'

/**
 * ミラーの書き出しを書き込みの後にまとめて走らせる（decisions §18）。
 * 書き込みのたびに即座に回さず間を置くのは、エージェントが続けて数件書いたときに
 * 同じファイルを何度も書き直さず、1 回の sync で済ませるため。
 * sync は change_log の続きだけを見るので、空振りしても安い。
 */
export class MirrorScheduler {
  private readonly exporter: MirrorExporter
  private timer: NodeJS.Timeout | null = null
  private running = false

  constructor(
    core: SynapstorCore,
    options: { dir: string; includeDrafts?: boolean },
    private readonly debounceMs = 500,
    private readonly onError: (error: unknown) => void = (error) => console.error('[synapstor] mirror sync failed:', error),
  ) {
    this.exporter = new MirrorExporter({ repos: core.repos, mirrorDir: options.dir, includeDrafts: options.includeDrafts })
  }

  schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.syncNow()
    }, this.debounceMs)
    this.timer.unref()
  }

  /** 失敗しても serve は止めない。ミラーは写しで、正は DB にあるため。 */
  syncNow(): MirrorReport | null {
    if (this.running) return null
    this.running = true
    try {
      return this.exporter.sync()
    } catch (error) {
      this.onError(error)
      return null
    } finally {
      this.running = false
    }
  }

  /** 終了時。予約済みの書き出しがあれば、その場で済ませてから止める。 */
  flush(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
    this.syncNow()
  }
}
