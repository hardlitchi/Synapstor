import { LIMITS } from './limits.js'
import type { NodeMeta } from './node.js'

/**
 * search_index の 1 件 = 1 行の出力（decisions §11, §12）。
 *
 *   id|kind|path|status|r<rev>|tags|tldr
 *
 * JSON ではなく TSV 風にしているのは、キー名の繰り返しが 1 件あたり数十トークンになり、
 * 10 件で 1,500 トークンの予算に収まらないため。tldr を最後の欄にしているので、
 * tldr に `|` が含まれていても先頭から 6 つ目までの `|` で切れば正しく読める。
 * 他の欄（id・kind・path・タグ）はスキーマで `|` と空白を禁じている。
 */
export type SearchLineItem = Pick<NodeMeta, 'id' | 'kind' | 'path' | 'status' | 'rev' | 'tags' | 'tldr'>

export function formatSearchLine(item: SearchLineItem): string {
  return [
    item.id,
    item.kind,
    item.path,
    item.status,
    `r${item.rev}`,
    formatTags(item.tags),
    truncateChars(oneLine(item.tldr), LIMITS.searchTldrMaxChars),
  ].join('|')
}

/**
 * 表示の優先順。読む・読まないの判断に効く名前空間を先に、path から分かる project: は後ろに回す。
 * 表示の並びだけで、保存順・API の tags は変えない。表示 5 個に収まらない分は `+n` に落ちるので、
 * 先頭に何を置くかで、判断に必要なタグ（lifecycle: や state:）が見えるかが決まる。
 */
const TAG_DISPLAY_FIRST = ['lifecycle:', 'state:', 'assignee:', 'type:', 'doc:', 'decided-by:']
const TAG_DISPLAY_LAST = ['project:']

function tagDisplayRank(tag: string): number {
  const first = TAG_DISPLAY_FIRST.findIndex((prefix) => tag.startsWith(prefix))
  if (first >= 0) return first
  if (TAG_DISPLAY_LAST.some((prefix) => tag.startsWith(prefix))) return TAG_DISPLAY_FIRST.length + 1
  return TAG_DISPLAY_FIRST.length
}

/** タグは先頭 5 個まで（判断に効く名前空間を先に）、残りは `+n`。タグが無いときは `-`（空欄だと区切りが詰まって読みにくいため）。 */
export function formatTags(tags: readonly string[]): string {
  if (tags.length === 0) return '-'
  // sort は安定なので、同じ段の中は保存順のまま
  const ordered = tags.map((tag, i) => ({ tag, i, rank: tagDisplayRank(tag) })).sort((a, b) => a.rank - b.rank || a.i - b.i).map((x) => x.tag)
  const shown = ordered.slice(0, LIMITS.searchTagsShown)
  const rest = tags.length - shown.length
  return rest > 0 ? `${shown.join(',')},+${rest}` : shown.join(',')
}

/**
 * 文字数（コードポイント）で切り、切ったときは末尾を `…` にして合計を max 文字に収める。
 * UTF-16 の length で切ると、絵文字や一部の漢字がサロゲートの片割れで切れて文字化けするため。
 */
export function truncateChars(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, max - 1).join('')}…`
}

/** 改行やタブは 1 行出力を壊すので空白 1 つに畳む。 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}
