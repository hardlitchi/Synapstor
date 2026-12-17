import { internalLinkTarget, parseBody, renderHtml, type MarkdownHost } from '@synapstor/markdown-core'

/**
 * =============================================================================
 * 本文の Markdown → HTML（サニタイズの前まで）
 * =============================================================================
 * 解析と組み立ては @synapstor/markdown-core（decisions §1）。サーバーの fetch_node の outline・
 * replace_section と同じ解析器なので、画面の見出しのアンカー（MetaPane の目次）とエージェントが
 * 指す節の名前が食い違わない。
 *
 * ここは DOM を使わない（vitest を node で回せるように）。画面に出すときは必ず renderMarkdown.ts の
 * renderMarkdown（DOMPurify の許可リストを通す）を使うこと。生の HTML はここでは素通しにしていて、
 * 最後の DOMPurify にまとめて任せる。文中の `<b>` と `</b>` は別々の部品として来るので、部品ごとに
 * サニタイズすると開きと閉じが対にならず壊れるため。
 *
 * 差し込み口（RenderedMarkdown.vue が描画部品を載せる場所。markdown-core の出力のまま）:
 *   ```mermaid           → <pre class="mermaid">原文</pre>
 *   $$ … $$ / ```math    → <div class="math math-display">TeX</div>
 *   $…$ / $`…`$          → <span class="math math-inline">TeX</span>
 */

/** リンクの宛先を画面の URL にするための材料。 */
export interface LinkContext {
  /** ノードのパス → id。読み込み済みのノードの一覧から引く。無ければ null。 */
  nodeIdForPath(path: string): string | null
  /** 本文を書いたノードのパス（相対リンクの起点）。編集中の新規ノードなどで分からなければ省略。 */
  basePath?: string
}

/** 解決できなかったノードへのリンクの印。RenderedMarkdown がクリックを止め、CSS が点線で示す。 */
export const MISSING_LINK_PREFIX = '#missing:'

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/

/** GitHub Alert の見出し。画面の文言は日本語（CLAUDE.md）。 */
const ALERT_TITLES: Record<string, string> = {
  note: '補足',
  tip: 'ヒント',
  important: '重要',
  warning: '注意',
  caution: '警告',
}

/** ノードへのリンク → `/n/<id>`。ルートの定義（router/index.ts）と揃える。 */
function nodeUrl(id: string, anchor?: string): string {
  return `/n/${encodeURIComponent(id)}${anchor ? `#${encodeURIComponent(anchor)}` : ''}`
}

export function linkHost(links: LinkContext): MarkdownHost {
  return {
    alertTitle: (type) => ALERT_TITLES[type],
    renderRawHtml: (html) => html,
    resolveLink(href, { kind }) {
      // ULID だけを書いたリンク（`[x](01J…)`）は id として扱う（core の relations と同じ規則）
      if (kind === 'md' && ULID.test(href)) return nodeUrl(href)
      const target = internalLinkTarget(href, kind, links.basePath ?? '/')
      if (!target) return href
      if (target.kind === 'node') return nodeUrl(target.value)
      const id = links.nodeIdForPath(target.value)
      if (id) return nodeUrl(id, target.anchor)
      // まだ無いノード（後から作られる予定のもの）。外部のリンクと区別して見せる
      return `${MISSING_LINK_PREFIX}${target.value}`
    },
  }
}

/**
 * 本文を HTML にする。front matter は切り出さない（Synapstor の本文には front matter が無く、
 * メタデータは列にある。サーバーの outline も本文全体を解析するので、それと同じ範囲を描く）。
 */
export function markdownToHtml(body: string, links: LinkContext): string {
  return renderHtml(parseBody(body).blocks, linkHost(links))
}
