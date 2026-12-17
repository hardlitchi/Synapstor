// @synapstor/core — repository / サービス / ガバナンス / ミラー / プラグインホスト。
// server・MCP・CLI は SynapstorCore だけを呼ぶ。repository は差し替え（Postgres、テスト）のために公開している。
export * from './db/driver.js'
export * from './db/migrate.js'
export * from './db/connection.js'
export * from './db/maintenance.js'
export { createSqliteRepositories, openSqliteRepositories, type SqliteRepositories } from './db/sqlite-repositories.js'
export type * from './repositories.js'

export * from './util/clock.js'
export { createUlidGenerator, type IdGenerator } from './util/ulid.js'

export * from './markdown/analyzer.js'

export * from './plugins/host.js'
export { builtinKindsPlugin } from './plugins/builtin.js'
export { builtinNotationsPlugin, validateTex, summarizeMermaid } from './plugins/notations.js'

export * from './service/core.js'
export * from './service/types.js'
export * from './service/governance.js'
export type { ManualSyncMode, ManualSyncReport, ManualItemAction } from './service/domains/manual.js'
export { MANUAL_ACTOR, MANUAL_ROOT, MANUAL_TAG, type ManualPage } from './manual/build.js'
export { MANUAL_PAGES, MANUAL_VERSION } from './manual/pages.generated.js'
export { WriteRateLimiter, type RateLimitOptions } from './service/rate-limit.js'
export { TLDR_LARGE_CHANGE_RATIO, isLargeChange } from './service/tldr.js'
export { CONFLICT_DIFF_MAX_CHARS, changeRatio, unifiedDiff } from './service/ops.js'

export * from './mirror/exporter.js'

export { SimilarityService, type SimilarityOptions } from './similarity/service.js'
export { OpenAICompatibleProvider, checkEmbeddingUrl, isPrivateHost, EmbeddingConfigError, type EmbeddingProvider, type OpenAICompatibleOptions } from './similarity/provider.js'
export { LEXICAL_MODEL } from './similarity/lexical.js'

export { ForgeSync, type ForgeSyncResult } from './forge/sync.js'
export { LinkCardService, type LinkCardOptions } from './link-cards/service.js'
export { safeFetch, checkTarget, SafeFetchError, type SafeFetchOptions, type SafeFetchResult } from './net/safe-fetch.js'
export { parseForgeConfigs, forgeForRepoKey, pullUrl, ForgeConfigError, type ForgeConfig } from './forge/config.js'
export { safeGetJson, isPublicAddress, ForgeHttpError, type SafeGet, type SafeGetOptions, type SafeGetResult } from './forge/http.js'
export { fetchPulls, type FetchedPulls, type PullInput } from './forge/adapters.js'

export * from './files/store.js'
export { sniff, imageSize, type Sniffed, type StripFormat } from './files/sniff.js'
export { stripMetadata, StripError } from './files/strip.js'

export { estimateTokens } from './util/tokens.js'
export { BRIEFING_TOKEN_BUDGET, briefingText, extractBriefCard, fitBriefing } from './service/domains/briefing.js'

export { ZipReader, writeZip, collect as collectStream, bufferSource, fileSource, DEFAULT_ZIP_LIMITS, type ZipEntry, type ZipInput, type ZipLimits, type ZipSource } from './bundle/zip.js'
export { BundleExporter, renderBundleNode, commonRoot, type BundleExporterDeps, type ExportSelection } from './bundle/exporter.js'
export { DirectoryBundleReader, writeBundleDirectory, BUNDLE_README_MARK, type BundleEntry, type BundleEntryReader, type WriteDirectoryReport } from './bundle/directory.js'
export { BundleImporter, type BundleImporterDeps, type BundleImportOptions, type ImportInputFile } from './bundle/importer.js'
export { prepareMarkdown, derivePath, normalizeImportPrefix, type PreparedMarkdown } from './bundle/markdown-file.js'

import { openSqliteRepositories } from './db/sqlite-repositories.js'
import type { OpenOptions } from './db/connection.js'
import { SynapstorCore, type SynapstorCoreOptions } from './service/core.js'

/** DB を開いて SynapstorCore を作る（serve と CLI の入口用）。 */
export function openSynapstorCore(dbPath: string, options: Omit<SynapstorCoreOptions, 'repos'> & { db?: OpenOptions } = {}): SynapstorCore {
  const { db, ...rest } = options
  return new SynapstorCore({ ...rest, repos: openSqliteRepositories(dbPath, db) })
}
