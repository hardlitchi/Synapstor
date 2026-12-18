// @synapstor/markdown-core — vellum の Markdown 解析を Vue・API・ストアから切り離して持つ場所（decisions §1）。
// コピー元の commit と直した点は VELLUM.md に記録している。Node とブラウザの両方で動くよう、
// DOM や node: の API に依存しないこと（依存してよいのは yaml だけ）。
import { parseBody } from './analyze.js'
import { joinFrontmatter, splitFrontmatter, type Frontmatter, type FrontmatterFormat } from './frontmatter.js'
import { serializeBlocks } from './serialize.js'
import type { Block } from './types.js'

export const MARKDOWN_CORE_VERSION = '0.1.0'

export interface ParseResult {
  /** front matter（無ければ null）。 */
  frontmatter: Frontmatter | null
  /** front matter を除いた本文（改行は LF にそろえたもの）。 */
  body: string
  blocks: Block[]
  /** 最後の段の後ろの改行の数。serialize に渡すと本文の終わりまで元どおりになる。 */
  tail: number
  /** 本文の 1 行目が文書全体の何行目か（0 始まり）。Block.line は本文の先頭から数える。 */
  bodyLine: number
}

/** 文書を front matter・本文・段に分ける。 */
export function parse(markdown: string): ParseResult {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n')
  const { frontmatter, body, bodyLine } = splitFrontmatter(normalized)
  const { blocks, tail } = parseBody(body)
  return { frontmatter, body, blocks, tail, bodyLine }
}

export interface SerializeOptions {
  /** 最後の段の後ろに置く改行の数。既定 1（本文は改行で終える）。 */
  tail?: number
}

/** 段を本文の Markdown にする（front matter は付けない）。 */
export function serialize(blocks: Block[], opts: SerializeOptions = {}): string {
  return serializeBlocks(blocks, opts.tail ?? 1)
}

/**
 * parse の結果（を編集したもの）を文書に戻す。
 * front matter の data が変わっていなければ原文のまま、変わっていれば keyOrder の順で書き直す。
 */
export function serializeDocument(
  doc: Pick<ParseResult, 'frontmatter' | 'blocks'> & { tail?: number },
  format: FrontmatterFormat = {},
): string {
  return joinFrontmatter(doc.frontmatter, serializeBlocks(doc.blocks, doc.tail ?? 1), format)
}

export * from './types.js'
export { parseInline, serializeInline, partsToText, normalizeLabel, parseDestination, formatDestination, decodeEntity } from './inline.js'
export { parseBlockLines, collectDefinitions, splitTableRow } from './block.js'
export { serializeBlocks } from './serialize.js'
export { splitFrontmatter, serializeFrontmatter, joinFrontmatter } from './frontmatter.js'
export type { Frontmatter, FrontmatterFormat, SplitResult } from './frontmatter.js'
export { isRoundTripSafe, describeRoundTripLoss, rebuildMarkdown } from './roundtrip.js'
export {
  outline,
  section,
  replaceSection,
  extractLinks,
  extractEmbeds,
  embedPath,
  codeBlocks,
  toPlainText,
  collapseBlocks,
  validateFences,
  locateSection,
  inlineMath,
  headingAnchors,
  walkBlocks,
  parseBody,
} from './analyze.js'
export type { OutlineItem, ExtractedLink, ExtractedEmbed, CodeBlockInfo, CollapseOptions, ParsedBody, SectionLocation, InlineMathInfo } from './analyze.js'
export { renderHtml, safeUrl } from './html.js'
export { styleMarks } from './style-marks.js'
export type { StyleMark } from './style-marks.js'
export { cardUrlOfBlock, cardBlocks, extractCardUrls, LINK_CARD_CLASS, LINK_CARD_MAX_PER_BODY } from './link-card.js'
export { STYLE_NAME_PATTERN, STYLE_MARK_PATTERN, STYLE_MARK_LOOSE_PATTERN, STYLE_CLASS_PREFIX, STYLED_CLASS } from './spec/style.js'
export type { MarkdownHost } from './html.js'
export { registerFence, unregisterFence, getFence, listFences, clearFences } from './fences.js'
export type { FenceHandler, FenceIssue } from './fences.js'
export { slugify, Slugger } from './slug.js'
export {
  parseWireframe,
  walkWireframe,
  summarizeWireframe,
  WIREFRAME_LIMITS,
  WIREFRAME_HINT,
  WIRE_CONTAINERS,
  WIRE_LEAVES,
  WIRE_FLAGS,
  WIRE_KEYS,
  WIRE_DEVICES,
} from './wireframe.js'
export type { WireNode, WireframeDoc, WireKind, WireDevice } from './wireframe.js'
export {
  parseChartSpec,
  parseCsv,
  parseNumber,
  parseFileUrl,
  buildChartModel,
  validateChart,
  summarizeChart,
  CHART_LIMITS,
  CHART_TYPES,
  CHART_KEYS,
  CHART_HINT,
} from './chart.js'
export type { ChartType, ChartSpec, ChartSource, ChartIssue, CsvTable, ChartSeries, ChartModel } from './chart.js'
export { applyPatch, createTwoFilesPatch, diffArrays, diffLines, parsePatch } from './text-diff.js'
export type { Change, Hunk, ParsedPatch } from './text-diff.js'
export { relativePath, resolvePath, resolveWikiPath, escapeHtml, internalLinkTarget } from './path.js'
export type { WikiResolution, InternalLinkTarget } from './path.js'
export * as syntax from './spec/index.js'
export { rewriteLinks } from './rewrite.js'
export type { LinkRewriteMap, LinkRewriter, RewriteResult } from './rewrite.js'
export { countFileReferences, removeFileReferences, replaceFileReferences } from './attachment-refs.js'
export type { FileRefResult, FileReplacement } from './attachment-refs.js'
export { parseGherkin, summarizeGherkin, GHERKIN_HINT } from './gherkin.js'
export type { GherkinDoc, GherkinIssue, GherkinScenario } from './gherkin.js'
