import { sanitizeMarkdownHtml } from '@/composables/useSanitize'
import { markdownToHtml, type LinkContext } from './markdownHtml'

/**
 * 本文を画面に流し込める HTML にする。返り値はそのまま v-html してよい。
 *
 * markdown-core の renderHtml は組み立てた時点でエスケープ済みだが、生の HTML（`<details>` など）を
 * 効かせるために素通ししているので、最後に必ず DOMPurify の許可リスト（useSanitize）を通す。
 */
export function renderMarkdown(body: string, links: LinkContext): string {
  return sanitizeMarkdownHtml(markdownToHtml(body, links))
}

export type { LinkContext }
export { MISSING_LINK_PREFIX } from './markdownHtml'
