/**
 * 「すべて展開」の進めかた（DOM にも store にも触らない）。
 *
 * 木は段ごとの遅延読みなので、全部開くには下を持つ段を 1 つずつ読むしかない。
 * 幅優先にするのは、上の段から順に開けば途中で止まっても浅いところが全部見えるため。
 * 同時に読む数を絞るのは、数百の段を一度に投げるとサーバーと接続を使い切るため。
 * 上限で止めるのは、数万ノードの木を開いて画面が描き切れなくなるのを避けるため。
 */

export const EXPAND_MAX_LEVELS = 300
export const EXPAND_CONCURRENCY = 4

export interface ExpandOutcome {
  /** 開けた段の数。 */
  opened: number
  /** 上限で止めた（まだ開いていない段が残っている）。 */
  truncated: boolean
}

/**
 * roots（下を持つ段のパス）から幅優先で開く。loadChildren は段を読んで「その下の、下を持つ段」を返す。
 * onOpened は読めた段ごとに呼ぶ（画面に少しずつ見せるため）。isCancelled が true を返したら、
 * 新しい読みを始めずに止める（絞り込みの変更・すべて閉じるに道を譲る）。
 */
export function expandBreadthFirst(options: {
  roots: readonly string[]
  loadChildren: (path: string) => Promise<readonly string[]>
  onOpened: (path: string) => void
  isCancelled?: () => boolean
  max?: number
  concurrency?: number
}): Promise<ExpandOutcome> {
  const max = options.max ?? EXPAND_MAX_LEVELS
  const concurrency = options.concurrency ?? EXPAND_CONCURRENCY
  const queue = [...options.roots]
  let cursor = 0
  let started = 0
  let opened = 0
  let inflight = 0
  let stopped = false
  let failure: unknown = null

  return new Promise<ExpandOutcome>((resolve, reject) => {
    const pump = (): void => {
      while (!stopped && inflight < concurrency && cursor < queue.length) {
        if (options.isCancelled?.() || started >= max) {
          stopped = true
          break
        }
        const path = queue[cursor++]!
        started++
        inflight++
        options
          .loadChildren(path)
          .then((children) => {
            if (options.isCancelled?.()) {
              stopped = true
              return
            }
            opened++
            options.onOpened(path)
            queue.push(...children)
          })
          .catch((error: unknown) => {
            stopped = true
            failure ??= error
          })
          .finally(() => {
            inflight--
            pump()
          })
      }
      if (inflight === 0) {
        if (failure !== null) reject(failure)
        else resolve({ opened, truncated: started >= max && cursor < queue.length })
      }
    }
    pump()
  })
}
