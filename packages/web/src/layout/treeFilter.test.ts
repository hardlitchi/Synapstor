import { describe, expect, it } from 'vitest'

import { expandBreadthFirst } from './treeExpand.js'
import { applyChoice, choicesOf, describeFilter, parseStoredStatuses, statusesOf, type RowChoice } from './treeFilter.js'

describe('表示メニューは集合から導き、どの組み合わせも空にならない', () => {
  const choices: RowChoice[] = ['show', 'only', 'hide']
  it('9 通りの押し方すべてが空でない集合になり、導いた選択を畳み直すと同じ集合に戻る', () => {
    for (const draft of choices) {
      for (const deprecated of choices) {
        const set = statusesOf({ draft, deprecated })
        expect(set.length).toBeGreaterThan(0)
        expect(statusesOf(choicesOf(set))).toEqual(set)
      }
    }
  })

  it('だけを両方選ぶと下書きと引退の両方を出す', () => {
    expect(statusesOf({ draft: 'only', deprecated: 'only' })).toEqual(['draft', 'deprecated'])
  })

  it('だけを選ぶと、もう片方の「表示」は消える（食い違わない）', () => {
    const all = statusesOf({ draft: 'show', deprecated: 'show' })
    expect(all).toEqual(['draft', 'active', 'deprecated'])
    const next = applyChoice(all, 'deprecated', 'only')
    expect(next).toEqual(['deprecated'])
    expect(choicesOf(next)).toEqual({ draft: 'hide', deprecated: 'only' })
    expect(applyChoice(next, 'draft', 'only')).toEqual(['draft', 'deprecated'])
    // だけから「表示」に戻すと現役が戻る
    expect(applyChoice(next, 'deprecated', 'show')).toEqual(['active', 'deprecated'])
    expect(applyChoice(['active'], 'draft', 'show')).toEqual(['draft', 'active'])
  })

  it('いま何を見せているかを言葉にする。すべてなら出さない', () => {
    expect(describeFilter(['draft', 'active', 'deprecated'])).toBeNull()
    expect(describeFilter(['deprecated'])).toBe('引退だけを表示中')
    expect(describeFilter(['draft'])).toBe('下書きだけを表示中')
    expect(describeFilter(['draft', 'deprecated'])).toBe('下書きと引退だけを表示中')
    expect(describeFilter(['active'])).toBe('下書きと引退を隠しています')
    expect(describeFilter(['draft', 'active'])).toBe('引退を隠しています')
    expect(describeFilter(['active', 'deprecated'])).toBe('下書きを隠しています')
  })
})

describe('保存値の読み戻し', () => {
  const all = ['draft', 'active', 'deprecated']
  it('壊れた値・空・archived・知らない値は既定に戻す', () => {
    for (const raw of [null, '', '[]', '{', '"draft"', '["archived"]', '["draft","nope"]', '[1]']) {
      expect(parseStoredStatuses(raw)).toEqual(all)
    }
  })
  it('正しい値は並びを揃えて読む', () => {
    expect(parseStoredStatuses('["deprecated","draft","draft"]')).toEqual(['draft', 'deprecated'])
  })
})

describe('expandBreadthFirst', () => {
  /** パスの長さが depth になるまで 2 本ずつ枝を持つ木（'a' → 'a0','a1' …）。 */
  const binary = (depth: number) => async (path: string) => (path.length < depth ? [`${path}0`, `${path}1`] : [])

  it('浅い段から順に開き、全部開けたら truncated にしない', async () => {
    const order: string[] = []
    const outcome = await expandBreadthFirst({ roots: ['a'], loadChildren: binary(3), onOpened: (path) => order.push(path), concurrency: 1 })
    expect(order).toEqual(['a', 'a0', 'a1', 'a00', 'a01', 'a10', 'a11'])
    expect(outcome).toEqual({ opened: 7, truncated: false })
  })

  it('上限で止め、残りがあれば truncated にする', async () => {
    const opened: string[] = []
    const outcome = await expandBreadthFirst({ roots: ['a'], loadChildren: binary(10), onOpened: (path) => opened.push(path), max: 5 })
    expect(outcome).toEqual({ opened: 5, truncated: true })
    expect(opened).toHaveLength(5)
  })

  it('上限ちょうどで尽きたら truncated にしない', async () => {
    const outcome = await expandBreadthFirst({ roots: ['a', 'b'], loadChildren: async () => [], onOpened: () => {}, max: 2 })
    expect(outcome).toEqual({ opened: 2, truncated: false })
  })

  it('同時に読む数を絞る', async () => {
    let inflight = 0
    let peak = 0
    const roots = Array.from({ length: 20 }, (_, i) => `/r${i}`)
    await expandBreadthFirst({
      roots,
      loadChildren: async () => {
        inflight++
        peak = Math.max(peak, inflight)
        await new Promise((resolve) => setTimeout(resolve, 1))
        inflight--
        return []
      },
      onOpened: () => {},
      concurrency: 4,
    })
    expect(peak).toBe(4)
  })

  it('取り消されたら新しい読みを始めず、開いたことにもしない', async () => {
    let cancelled = false
    const opened: string[] = []
    const outcome = await expandBreadthFirst({
      roots: ['a', 'b', 'c'],
      loadChildren: async (path) => {
        if (path === 'a') cancelled = true
        return []
      },
      onOpened: (path) => opened.push(path),
      isCancelled: () => cancelled,
      concurrency: 1,
    })
    expect(opened).toEqual([])
    expect(outcome.opened).toBe(0)
  })

  it('読み込みの失敗は呼び手へ返す', async () => {
    await expect(expandBreadthFirst({ roots: ['a'], loadChildren: () => Promise.reject(new Error('だめ')), onOpened: () => {} })).rejects.toThrow('だめ')
  })
})
