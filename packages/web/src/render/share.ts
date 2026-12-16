import { sharedPrefixFor, slugSegment, type ExportRequest } from '@synapstor/shared'

/**
 * =============================================================================
 * 共有（書き出し・取り込み）の DOM を使わない部分（docs/design/sharing.md §2・§3）
 * =============================================================================
 * 選んだもの → POST /api/export の本文、送り手の表示名 → 取り込み先の prefix、保存するファイルの名前。
 * vitest を node で回せるよう、ここは画面にも DOM にも触らない。
 */

/**
 * 書き出す範囲。ids は 1 件ずつ選んだノード、prefixes は「その下全部」を選んだ段（自分も含む）。
 * depth は各段からの深さ（ノード画面の「このノード以下」の深さ）。段を 2 つ以上選んだときも、それぞれの段に同じ深さを当てる。
 * 1 件ずつ選んだ ids には当てない。
 */
export interface ShareScope {
  ids: string[]
  prefixes: string[]
  depth?: number
}

export const EMPTY_SCOPE: ShareScope = { ids: [], prefixes: [] }

/** path が、選んだ段のどれかの下（その段自身を含む）にあるか。木のチェックを「選ばれている」に見せるのに使う。 */
export function coveredBy(path: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (path === prefix || path.startsWith(`${prefix}/`)) return prefix
  }
  return null
}

/**
 * 木のチェックを 1 つ切り替える。段を選んだら、その下で個別に選んでいたもの（ids と下の段）を外す
 * （和集合なので残しても結果は同じだが、選んだ数が二重に数えられ、外すときに下が残って驚かせるため）。
 * paths は ids → path の写し（木から引ける分だけ。分からない id は残す）。
 */
export function toggleScope(
  scope: ShareScope,
  target: { kind: 'node'; id: string } | { kind: 'prefix'; path: string },
  pathOf: (id: string) => string | undefined,
): ShareScope {
  if (target.kind === 'node') {
    const ids = scope.ids.includes(target.id) ? scope.ids.filter((id) => id !== target.id) : [...scope.ids, target.id]
    return { ...scope, ids }
  }
  if (scope.prefixes.includes(target.path)) {
    return { ...scope, prefixes: scope.prefixes.filter((prefix) => prefix !== target.path) }
  }
  const prefixes = [...scope.prefixes.filter((prefix) => !coveredBy(prefix, [target.path])), target.path]
  const ids = scope.ids.filter((id) => {
    const path = pathOf(id)
    return path === undefined || !coveredBy(path, [target.path])
  })
  return { ...scope, ids, prefixes }
}

export function scopeIsEmpty(scope: ShareScope): boolean {
  return scope.ids.length === 0 && scope.prefixes.length === 0
}

/**
 * 範囲を POST /api/export の本文に直す。REST の prefix は 1 つだけなので、段を 2 つ以上選んだときは
 * 1 つ目だけを prefix にし、残りは呼び手が一覧（GET /api/nodes?path_prefix=）で id に開いて ids に足す。
 * サーバーの和集合（§2）に任せられる分は任せ、画面で数え直さないため。
 */
export function exportRequestOf(
  scope: ShareScope,
  options: { format: ExportRequest['format']; includeDrafts: boolean; exportedBy: string },
): { request: Omit<ExportRequest, 'preview'>; expand: string[] } {
  const [first, ...rest] = scope.prefixes
  const name = options.exportedBy.trim()
  const request: Omit<ExportRequest, 'preview'> = {
    format: options.format,
    include_drafts: options.includeDrafts,
    ...(scope.ids.length > 0 ? { ids: [...scope.ids] } : {}),
    ...(first !== undefined ? { prefix: first } : {}),
    // 深さは各段に当てる。1 つ目は serve が、残りは呼び手が開くときに withinDepth で同じ深さに絞る
    ...(first !== undefined && scope.depth !== undefined ? { depth: scope.depth } : {}),
    ...(name ? { exported_by: name } : {}),
  }
  return { request, expand: rest }
}

/** path が prefix から depth 段以内か（prefix 自身は 0 段）。depth が無ければ下は全部。serve の select と同じ数えかた。 */
export function withinDepth(path: string, prefix: string, depth: number | undefined): boolean {
  if (!coveredBy(path, [prefix])) return false
  return depth === undefined || path.split('/').length - prefix.split('/').length <= depth
}

// 表示名 → パスの 1 段は CLI（synapstor import）と同じ規則にするため shared に置いている
export { slugSegment }

/** 取り込み先の既定（§3）。送り手が分からない .md だけのときは `/shared` に置く。 */
export function defaultImportPrefix(exportedBy: string | null): string {
  return sharedPrefixFor(exportedBy) ?? '/shared'
}

/** 保存するファイルの名前。OS で使えない文字を落とし、長すぎる表題は切る。 */
export function exportFileName(title: string, extension: string, at: Date = new Date()): string {
  const stamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, '0')}${String(at.getDate()).padStart(2, '0')}`
  const base = [...title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim()].slice(0, 60).join('') || 'synapstor'
  return `${base}-${stamp}.${extension}`
}

/** 書き出しの表題。1 件ならそのノードの表題、複数なら共通の根（無ければ件数）。 */
export function exportTitle(nodes: readonly { path: string; title: string | null }[]): string {
  if (nodes.length === 1) return nodes[0]?.title ?? nodes[0]?.path ?? 'Synapstor'
  const root = commonRoot(nodes.map((node) => node.path))
  return root === '/' ? `Synapstor のナレッジ ${nodes.length} 件` : `${root}（${nodes.length} 件）`
}

/** パスの共通の根（`/a/b/c` と `/a/b/d` → `/a/b`）。無ければ `/`。 */
export function commonRoot(paths: readonly string[]): string {
  if (paths.length === 0) return '/'
  const split = paths.map((path) => path.split('/').filter(Boolean))
  const first = split[0] ?? []
  let depth = 0
  while (depth < first.length && split.every((segments) => segments[depth] === first[depth])) depth += 1
  // 1 件だけ・全部が同じパスのときは、そのパスの親を根にする（自分を根と呼ぶと表題が名前だけになる）
  if (paths.length > 1 && split.every((segments) => segments.length === depth)) depth -= 1
  return depth <= 0 ? '/' : `/${first.slice(0, depth).join('/')}`
}
