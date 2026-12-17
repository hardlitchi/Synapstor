import { TREE_STATUSES, type TreeStatus } from '@synapstor/shared'

/**
 * 木の「表示」メニューの組み立て（DOM に触らない）。
 *
 * 内部は「見せる status の集合」（空は不可）だけを持つ。引退と下書きを別々の 3 択（表示・だけ・隠す）で
 * 持つと「引退だけ + 下書きを隠す」のような組み合わせが食い違うため、メニューの 2 行は集合から導き、
 * 行を押したら集合へ畳み直す。現役（active）は「だけ」を選んでいないかぎり常に出る。
 * 「だけ」を両方選ぶと下書きと引退の両方を出す（どちらかを選ぶ操作が何も出さない木にならないように）。
 */

export type RowChoice = 'show' | 'only' | 'hide'
export type FilterRow = 'draft' | 'deprecated'

export const ALL_STATUSES: readonly TreeStatus[] = TREE_STATUSES

const ORDER = new Map<TreeStatus, number>(TREE_STATUSES.map((status, index) => [status, index]))

/** 並びを固定して重複を除く。同じ集合を同じ配列にして、変更なしの判定を安定させるため。 */
export function normalizeStatuses(statuses: Iterable<TreeStatus>): TreeStatus[] {
  return [...new Set(statuses)].sort((a, b) => (ORDER.get(a) ?? 0) - (ORDER.get(b) ?? 0))
}

export function isAllStatuses(statuses: readonly TreeStatus[]): boolean {
  return statuses.length === ALL_STATUSES.length
}

/** 集合から 2 行の選択を導く。現役を含まない集合は「だけ」の組み合わせ。 */
export function choicesOf(statuses: readonly TreeStatus[]): Record<FilterRow, RowChoice> {
  const has = (status: TreeStatus) => statuses.includes(status)
  if (has('active')) return { draft: has('draft') ? 'show' : 'hide', deprecated: has('deprecated') ? 'show' : 'hide' }
  return { draft: has('draft') ? 'only' : 'hide', deprecated: has('deprecated') ? 'only' : 'hide' }
}

/** 2 行の選択から集合へ。「だけ」が 1 つでもあれば、だけを選んだ行の status だけを見せる。 */
export function statusesOf(choices: Record<FilterRow, RowChoice>): TreeStatus[] {
  const picked: TreeStatus[] = []
  if (choices.draft === 'only' || choices.deprecated === 'only') {
    if (choices.draft === 'only') picked.push('draft')
    if (choices.deprecated === 'only') picked.push('deprecated')
  } else {
    picked.push('active')
    if (choices.draft === 'show') picked.push('draft')
    if (choices.deprecated === 'show') picked.push('deprecated')
  }
  return normalizeStatuses(picked)
}

/** 1 行を押したあとの集合。もう片方の行は今の集合から導いた値のまま。 */
export function applyChoice(statuses: readonly TreeStatus[], row: FilterRow, choice: RowChoice): TreeStatus[] {
  return statusesOf({ ...choicesOf(statuses), [row]: choice })
}

/** 木の上に出す「いま何を見せているか」。すべて見せているときは null。 */
export function describeFilter(statuses: readonly TreeStatus[]): string | null {
  if (isAllStatuses(statuses)) return null
  const { draft, deprecated } = choicesOf(statuses)
  if (draft === 'only' && deprecated === 'only') return '下書きと引退だけを表示中'
  if (draft === 'only') return '下書きだけを表示中'
  if (deprecated === 'only') return '引退だけを表示中'
  if (draft === 'hide' && deprecated === 'hide') return '下書きと引退を隠しています'
  return draft === 'hide' ? '下書きを隠しています' : '引退を隠しています'
}

/**
 * 保存しておいた値を読む。壊れた値・知らない status・空・archived は既定（すべて）に戻す。
 * 一部だけ拾うと、手で書き換えた値が思わぬ絞り込みに化けるため。
 */
export function parseStoredStatuses(raw: string | null): TreeStatus[] {
  if (raw === null) return [...ALL_STATUSES]
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value) || value.length === 0) return [...ALL_STATUSES]
    const valid = value.filter((item): item is TreeStatus => TREE_STATUSES.includes(item as TreeStatus))
    return valid.length === value.length ? normalizeStatuses(valid) : [...ALL_STATUSES]
  } catch {
    return [...ALL_STATUSES]
  }
}
