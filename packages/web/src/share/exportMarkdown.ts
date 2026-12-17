import type { ExportPreviewNode } from '@synapstor/shared'

import { api } from '@/api'
import { exportTitle } from '@/render/share'
import { buildCombinedMarkdown } from '@/render/shareMarkdown'

import { mapLimit, type ExportHtmlProgress } from './exportHtml'

/**
 * Markdown（1 ファイルにまとめる・読む用。docs/design/sharing.md §4）— 本文を読む部分。
 * HTML と同じく preview の一覧の id で GET /api/nodes/:id を読み、組み立ては render/shareMarkdown.ts に任せる。
 * 本文は書き換えない（画面の描画を通さない。読み手が Markdown のまま読み、必要なら自分で直せるように）。
 */

/** 同時に読むノードの数（HTML と同じ）。 */
const FETCH_CONCURRENCY = 4

export async function buildExportMarkdown(options: {
  nodes: ExportPreviewNode[]
  exportedBy: string
  onProgress?: (progress: ExportHtmlProgress) => void
  signal?: AbortSignal
}): Promise<{ text: string; title: string }> {
  let fetched = 0
  const loaded = await mapLimit(options.nodes, FETCH_CONCURRENCY, async (node) => {
    if (options.signal?.aborted) throw new DOMException('中止しました', 'AbortError')
    const response = await api().getNode(node.id)
    fetched += 1
    options.onProgress?.({ done: fetched, total: options.nodes.length })
    return response
  })
  const title = exportTitle(options.nodes)
  const text = buildCombinedMarkdown({
    title,
    exportedBy: options.exportedBy,
    exportedAt: new Date(),
    sections: loaded.map(({ node, body }) => ({ path: node.path, title: node.title ?? null, tldr: node.tldr, body })),
  })
  return { text, title }
}
