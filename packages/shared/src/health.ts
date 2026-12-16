// 整理の点検（KB の健康診断、decisions §50）の契約: 規則の一覧・設定ノードのスキーマ・REST の型と、規則の判定そのもの。
// 判定を DB に依らない純粋関数にしてここに置くのは、core（本物）と web の見本（mock）が同じ規則で数えるため（todo.ts と同じ考え）。
// 判定は読むだけ。ノードを書き換えず、結果も保存しない（§27「自動でまとめない」・却下した棚卸しワーカーと同じ線）。
import { z } from 'zod'
import { extractSingleFence } from './design.js'
import { LIFECYCLES, LIFECYCLE_TAG_PREFIX, type EdgeType, type NodeStatus } from './node.js'
import { IMPORT_SOURCE_TAG } from './sharing.js'
import { QUICK_MEMO_TAG } from './todo.js'
import { reqTagOf, resolveSpecLevel, SPEC_LEVELS, type SpecLevel } from './spec.js'
import { DOC_STRUCTURE_DEFAULT_SETTINGS, DOC_STRUCTURE_KINDS, isLogHeading, type DocStructureSettings } from './doc-structure.js'

// --- 規則 ---------------------------------------------------------------------

export const HEALTH_SEVERITIES = ['error', 'warn', 'info'] as const
export type HealthSeverity = (typeof HEALTH_SEVERITIES)[number]

/** 規則のコード。並びは画面・CLI で出す順（重いものから）。コードは安定させる（CI の --fail-on や設定の disabledRules が名前で指すため）。 */
export const HEALTH_RULES = [
  'HEALTH_SETTINGS_INVALID',
  'SECRET_SHAPED',
  'PROJECT_NODE_MISSING',
  'INDEX_MISSING',
  'INDEX_DUPLICATE',
  'ROOT_OUT_OF_POLICY',
  'REVIEW_STALE',
  'LINK_BROKEN',
  'LIFECYCLE_MISMATCH',
  'TASK_STATE_MISMATCH',
  'SPEC_REQ_DUPLICATE',
  'SPEC_ACCEPTANCE_MISSING',
  'SPEC_REQ_UNLINKED',
  'DRAFT_ADR_STALE',
  'PENDING_PROPOSALS_HIGH',
  'NODE_UNLISTED',
  'LINK_TO_RETIRED',
  'TAG_UNNAMESPACED',
  'TAG_OUT_OF_VOCABULARY',
  'SPEC_ADR_LOG_HEADING',
] as const
export type HealthRule = (typeof HEALTH_RULES)[number]

export interface HealthRuleInfo {
  rule: HealthRule
  /** 既定の重さ。LIFECYCLE_MISMATCH の lifecycle:ephemeral だけは info に下げて出す。 */
  severity: HealthSeverity
  /** 画面の見出し（日本語）。 */
  title: string
  /** 何を見ているか（日本語、1〜2 文）。 */
  description: string
}

export const HEALTH_RULE_INFO: Record<HealthRule, HealthRuleInfo> = {
  HEALTH_SETTINGS_INVALID: { rule: 'HEALTH_SETTINGS_INVALID', severity: 'error', title: '点検の設定が読めない', description: '/ops/health の synapstor-health ブロックが壊れている。既定の設定で点検した。' },
  SECRET_SHAPED: { rule: 'SECRET_SHAPED', severity: 'error', title: '秘密の形をした文字列', description: '発行元の形で言い切れるトークン・秘密鍵が本文・tldr・題に残っている（書き込みの検査 §32 より前に入ったもの）。' },
  PROJECT_NODE_MISSING: { rule: 'PROJECT_NODE_MISSING', severity: 'warn', title: 'project ノードが無い', description: '/projects/<slug>/ の下か project:<slug> タグがあるのに、/projects/<slug> のノードが無い。' },
  INDEX_MISSING: { rule: 'INDEX_MISSING', severity: 'warn', title: '目次（knowledge/index）が無い', description: '現行のノードが多い、または現行と引退・履歴が混ざっているのに目次が無い。' },
  INDEX_DUPLICATE: { rule: 'INDEX_DUPLICATE', severity: 'warn', title: '目次が 2 つ以上ある', description: '同じプロジェクトに目次の候補（knowledge/index・knowledge・index）が 2 つ以上ある。' },
  ROOT_OUT_OF_POLICY: { rule: 'ROOT_OUT_OF_POLICY', severity: 'warn', title: '決めた根の外', description: '設定の allowedRoots に無い根（パスの最初の区切り）に現行のノードがある。設定が無ければ見ない。' },
  REVIEW_STALE: { rule: 'REVIEW_STALE', severity: 'warn', title: 'レビュー資料の放置', description: 'review:artifact のノードが一定日数更新されていない。消しはしない（利用者が見たか分からないため）。' },
  LINK_BROKEN: { rule: 'LINK_BROKEN', severity: 'warn', title: '切れたリンク', description: '現行のノードの本文・関係が、無いパスか保管済みのノードを指している。' },
  LIFECYCLE_MISMATCH: { rule: 'LIFECYCLE_MISMATCH', severity: 'warn', title: '引退の理由タグと状態の食い違い', description: '引退（deprecated）なのに理由タグが無い、現役なのに lifecycle: タグがある、など。' },
  TASK_STATE_MISMATCH: { rule: 'TASK_STATE_MISMATCH', severity: 'warn', title: 'task の state タグの誤り', description: 'state: タグが無い・2 つ以上・知らない値の task。state:done で現役のままなのは正常（§28）なので出さない。' },
  SPEC_REQ_DUPLICATE: { rule: 'SPEC_REQ_DUPLICATE', severity: 'warn', title: '要件 ID の重複', description: '反映レベルが light 以上の spec で、同じ要件 ID が同じノードの中か、同じプロジェクトの別の spec で定義されている（§55）。' },
  SPEC_ACCEPTANCE_MISSING: { rule: 'SPEC_ACCEPTANCE_MISSING', severity: 'warn', title: '受け入れ条件の無い要件', description: '反映レベルが strict の spec で、要件に受け入れ条件（gherkin・AC: の箇条書き・受け入れ条件の見出し）が無い（§55）。' },
  SPEC_REQ_UNLINKED: { rule: 'SPEC_REQ_UNLINKED', severity: 'warn', title: 'task に紐付かない要件', description: '反映レベルが strict の spec の要件を、req:<id> タグで指す task が無い（§55）。' },
  DRAFT_ADR_STALE: { rule: 'DRAFT_ADR_STALE', severity: 'warn', title: '下書きのまま止まった ADR', description: 'draft の adr が一定日数（既定 30）更新されていない。決めるか、要らなければ引退させる（§56）。' },
  PENDING_PROPOSALS_HIGH: { rule: 'PENDING_PROPOSALS_HIGH', severity: 'warn', title: '承認待ちの提案が多い', description: 'プロジェクトの承認待ちの提案が目安（既定 10 件）を超えている。新しい提案を控え、取り下げ・統合を先にする（§56、運用規約 §9）。' },
  NODE_UNLISTED: { rule: 'NODE_UNLISTED', severity: 'info', title: '目次から辿れない', description: '目次のあるプロジェクトで、knowledge 配下の現行ノードが目次からリンクを辿って届かない。' },
  LINK_TO_RETIRED: { rule: 'LINK_TO_RETIRED', severity: 'info', title: '引退したノードへのリンク', description: '現行のノードが引退したノードを指している（目次からのリンクは除く）。後継があればそちらへ。' },
  TAG_UNNAMESPACED: { rule: 'TAG_UNNAMESPACED', severity: 'info', title: '名前空間の無いタグ', description: '「ns:値」の形でないタグ。設定の bareTagsAllowed にあるものは除く。' },
  TAG_OUT_OF_VOCABULARY: { rule: 'TAG_OUT_OF_VOCABULARY', severity: 'info', title: '語彙の外のタグ', description: '設定の tags（語彙）に無い名前空間・値、使わなくなったタグ、/projects/<slug>/ 配下で project:<slug> が無い・違う。語彙を書いたときだけ見る。' },
  SPEC_ADR_LOG_HEADING: { rule: 'SPEC_ADR_LOG_HEADING', severity: 'info', title: 'spec・adr の中の経過・変更履歴', description: '現行の spec・adr に「経過」「進捗」「変更履歴」などの記録の見出しがある。一括では直さず、次に触るときに経緯を memory・task へ移す（§56）。' },
}

const SEVERITY_ORDER: Record<HealthSeverity, number> = { error: 0, warn: 1, info: 2 }
const RULE_ORDER = new Map<HealthRule, number>(HEALTH_RULES.map((rule, index) => [rule, index]))

// --- 設定（KB ノード `/ops/health`） ----------------------------------------------

/**
 * 設定は KB のノード 1 つに置く（デザイン §42 と同じ: 版・提案・権限がそのまま効き、migration も環境変数も足さない）。
 * `/ops` は人だけが作れ、エージェントの変更は提案になるので、許可リストをエージェントが黙って広げることはない。
 */
export const HEALTH_SETTINGS_PATH = '/ops/health'
export const HEALTH_SETTINGS_FENCE = 'synapstor-health'
export const HEALTH_SETTINGS_JSON_MAX_BYTES = 16384

const SLUG = z.string().min(1).max(100)
const TAG_NS = z.string().regex(/^[^:\s]{1,50}$/, 'a namespace has no ":" or spaces')
// 値・タグに改行や制御文字を入れさせない（message・fix・describe_schema の行にそのまま出るため）
const TAG_VALUE = z.string().min(1).max(100).regex(/^[^\p{Cc}]+$/u, 'no control characters or newlines')
const TAG_FULL = z.string().min(1).max(100).regex(/^[^\p{Cc}]+$/u, 'no control characters or newlines')
const ROOT = z.string().regex(/^[^/\s]{1,100}$/, 'a root is one path segment without "/"')

export const healthSettingsSchema = z
  .object({
    version: z.literal(1),
    /** 許可する根（`projects` `ops` など、先頭の `/` なし）。書かなければ ROOT_OUT_OF_POLICY を見ない（根の決め方は導入先ごとに違うため）。 */
    allowedRoots: z.array(ROOT).max(200).optional(),
    /** project ノードを作らないと決めた slug（PROJECT_NODE_MISSING の許可リスト）。 */
    projectNodeOptional: z.array(SLUG).max(1000).optional(),
    /** 現行のノードがこの数を超えたら目次が要る。既定 25（search_index の 1 頁）。 */
    indexMinCurrent: z.number().int().min(1).max(100000).optional(),
    /** 現行と並んで引退・履歴がこの数以上あれば目次が要る（どれが今のものか分からなくなるため）。既定 5。 */
    indexMinHistory: z.number().int().min(1).max(100000).optional(),
    /** review:artifact を放置とみなす日数。既定 14。 */
    reviewStaleDays: z.number().int().min(1).max(3650).optional(),
    /** 名前空間なしでよいタグ（製品が付ける quick-memo は常に許す）。 */
    bareTagsAllowed: z.array(z.string().min(1).max(100)).max(500).optional(),
    /** 履歴として数えるタグ。既定 `type:historical`（引退した status と `/archive/` の下も履歴に数える）。 */
    historyTags: z.array(z.string().min(1).max(100)).max(100).optional(),
    /**
     * タグの語彙（decisions §52）。書き込み時の warning（create_node / propose_mutation）に使う。書かなければタグは検査しない。
     * 点検（/health）の規則とは別で、ここは「書く前に知らせる」ためだけ。拒否はしない。
     */
    tags: z
      .object({
        /** 許可する名前空間（`type` `project` など、`:` なし）。書くと、これ以外の `ns:値` は TAG_NS_UNKNOWN。 */
        namespaces: z.array(TAG_NS).max(200).optional(),
        /** 名前空間ごとの許可する値（例 `{ "type": ["decision", "howto"] }`）。書いた名前空間だけ TAG_VALUE_UNKNOWN を見る。 */
        values: z.record(TAG_NS, z.array(TAG_VALUE).max(500)).optional(),
        /** 使わなくなったタグ（完全な形、例 `trait:multi-agent` や名前空間なしの `multi-agent`）。値は置き換え先（無ければ null = 削除）。 */
        deprecated: z.record(TAG_FULL, TAG_FULL.nullable()).optional(),
      })
      .strict()
      .optional(),
    /** 仕様の反映レベル（decisions §55）。defaultLevel はタグ（ノード・project ノードの spec:<level>）が無いときの既定。書かなければ off。 */
    spec: z.object({ defaultLevel: z.enum(SPEC_LEVELS).optional() }).strict().optional(),
    /**
     * spec・adr の構造の崩れ（decisions §56）。書かなければ既定で見る（spec・adr だけで、拒否はしないため）。
     * 止めるには disabledRules（点検）か、見出しの一覧を空にする（書き込み時の warning）。
     */
    docStructure: z
      .object({
        /** 記録の見出し（先頭がこれで始まる見出し）。書くと既定を置き換える。空なら SPEC_ADR_LOG_HEADING を見ない。 */
        logHeadings: z.array(z.string().min(1).max(50).regex(/^[^\p{Cc}]+$/u, 'no control characters or newlines')).max(100).optional(),
        /** 消えたら知らせる見出し（この語を含む）。書くと既定を置き換える。空なら PROTECTED_SECTION_DROPPED を見ない。 */
        protectedHeadings: z.array(z.string().min(1).max(50).regex(/^[^\p{Cc}]+$/u, 'no control characters or newlines')).max(100).optional(),
        /** LARGE_BODY_SHRINK を見る前の版の最小の字数。既定 2000。 */
        shrinkMinChars: z.number().int().min(100).max(1000000).optional(),
        /** adr を新しく作るとき、同じプロジェクトの draft adr がこの数以上なら知らせる。既定 5。 */
        draftAdrMax: z.number().int().min(1).max(10000).optional(),
        /** DRAFT_ADR_STALE の日数。既定 30。 */
        draftAdrStaleDays: z.number().int().min(1).max(3650).optional(),
        /** PENDING_PROPOSALS_HIGH の件数（これを超えたら）。既定 10。 */
        pendingProposalsMax: z.number().int().min(1).max(100000).optional(),
      })
      .strict()
      .optional(),
    /** 見ない規則。 */
    disabledRules: z.array(z.enum(HEALTH_RULES)).max(HEALTH_RULES.length).optional(),
  })
  .strict()
export type HealthSettings = z.infer<typeof healthSettingsSchema>

export interface ResolvedHealthSettings {
  allowedRoots: string[] | null
  projectNodeOptional: Set<string>
  indexMinCurrent: number
  indexMinHistory: number
  reviewStaleDays: number
  bareTagsAllowed: Set<string>
  historyTags: Set<string>
  disabledRules: Set<HealthRule>
  /** タグの語彙（§52）。tags を書いていなければ null = 書き込み時にタグを検査しない。 */
  vocabulary: TagVocabulary | null
  /** 仕様の反映レベルの既定（§55）。設定が無ければ null = off。 */
  specDefaultLevel: SpecLevel | null
  /** spec・adr の構造の崩れ（§56）。設定が無くても既定の値で入る。 */
  docStructure: DocStructureSettings
}

export interface TagVocabulary {
  namespaces: Set<string> | null
  values: Map<string, string[]>
  deprecated: Map<string, string | null>
}

export const HEALTH_DEFAULTS = { indexMinCurrent: 25, indexMinHistory: 5, reviewStaleDays: 14, historyTags: ['type:historical'] } as const

export function resolveHealthSettings(settings: HealthSettings | null): ResolvedHealthSettings {
  return {
    allowedRoots: settings?.allowedRoots ?? null,
    projectNodeOptional: new Set(settings?.projectNodeOptional ?? []),
    indexMinCurrent: settings?.indexMinCurrent ?? HEALTH_DEFAULTS.indexMinCurrent,
    indexMinHistory: settings?.indexMinHistory ?? HEALTH_DEFAULTS.indexMinHistory,
    reviewStaleDays: settings?.reviewStaleDays ?? HEALTH_DEFAULTS.reviewStaleDays,
    bareTagsAllowed: new Set([QUICK_MEMO_TAG, ...(settings?.bareTagsAllowed ?? [])]),
    historyTags: new Set(settings?.historyTags ?? HEALTH_DEFAULTS.historyTags),
    disabledRules: new Set(settings?.disabledRules ?? []),
    specDefaultLevel: settings?.spec?.defaultLevel ?? null,
    docStructure: { ...DOC_STRUCTURE_DEFAULT_SETTINGS, ...settings?.docStructure },
    vocabulary: settings?.tags
      ? {
          namespaces: settings.tags.namespaces ? new Set(settings.tags.namespaces) : null,
          values: new Map(Object.entries(settings.tags.values ?? {})),
          deprecated: new Map(Object.entries(settings.tags.deprecated ?? {})),
        }
      : null,
  }
}

/** 設定ノードの本文を読む。誤りは英語の文で返す（エージェントが提案で直すときにそのまま読めるように）。 */
export function parseHealthSettingsBody(body: string): { ok: true; settings: HealthSettings } | { ok: false; errors: string[] } {
  const extracted = extractSingleFence(body, HEALTH_SETTINGS_FENCE)
  if (!extracted.ok) return { ok: false, errors: [extracted.error] }
  if (new TextEncoder().encode(extracted.json).length > HEALTH_SETTINGS_JSON_MAX_BYTES) {
    return { ok: false, errors: [`the ${HEALTH_SETTINGS_FENCE} JSON exceeds ${HEALTH_SETTINGS_JSON_MAX_BYTES} bytes`] }
  }
  let json: unknown
  try {
    json = JSON.parse(extracted.json)
  } catch (error) {
    return { ok: false, errors: [`the ${HEALTH_SETTINGS_FENCE} block is not valid JSON: ${(error as Error).message}`] }
  }
  const parsed = healthSettingsSchema.safeParse(json)
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`) }
  return { ok: true, settings: parsed.data }
}

// --- 判定の入力と結果 ------------------------------------------------------------

/** 判定に渡すノード（archived を除く。本文は渡さない）。 */
export interface HealthNodeInput {
  id: string
  path: string
  kind: string
  status: Exclude<NodeStatus, 'archived'>
  tags: readonly string[]
  updated_at: string
}

/** 関係（relations）の辺。src は生きているノード、dst は保管済みでもよい（そのときは nodes に無い）。 */
export interface HealthEdgeInput {
  src: string
  dst: string
  dst_path: string
  type: EdgeType
}

/** 本文がパスで指している先（link_targets）。解決できたかどうかに関わらず入っている。 */
export interface HealthLinkTargetInput {
  src: string
  path: string
}

/** 秘密の形の当たり（core の secrets.ts が本文を読んで作る。値そのものは入れない）。 */
export interface HealthSecretInput {
  node_id: string
  field: 'title' | 'tldr' | 'body'
  kind: string
}

/** kind spec の本文から抜いた要件（core が本文を読んで作る。spec.ts の extractRequirements の結果）。 */
export interface HealthSpecInput {
  node_id: string
  requirements: ReadonlyArray<{ id: string; acceptance: boolean; group: boolean }>
  duplicates: readonly string[]
}

/** kind spec・adr の見出し（core が本文を読んで作る。どれが記録の見出しかは設定で変わるので、ここで判定する）。 */
export interface HealthHeadingsInput {
  node_id: string
  headings: readonly string[]
}

/** ノードごとの承認待ちの提案の数（0 のノードは入れない）。 */
export interface HealthProposalsInput {
  node_id: string
  count: number
}

export interface HealthInput {
  nodes: readonly HealthNodeInput[]
  edges: readonly HealthEdgeInput[]
  linkTargets: readonly HealthLinkTargetInput[]
  secrets?: readonly HealthSecretInput[]
  specs?: readonly HealthSpecInput[]
  headings?: readonly HealthHeadingsInput[]
  proposals?: readonly HealthProposalsInput[]
}

export interface HealthFinding {
  rule: HealthRule
  severity: HealthSeverity
  /** 直す対象のパス（ノードが無い規則では、作るべきパスやプロジェクトの根）。 */
  path: string
  /** 対象のノードがあればその id。 */
  node_id: string | null
  /** `/projects/<slug>/…` の slug か、無ければ `project:<slug>` タグの slug。 */
  project: string | null
  /** 何が起きているか（日本語、1 文）。 */
  message: string
  /** 直し方（日本語、1 文）。 */
  fix: string
}

// --- REST ----------------------------------------------------------------------

const csv = <T extends z.ZodType<unknown, string>>(item: T) =>
  z
    .string()
    .transform((value) => value.split(',').map((part) => part.trim()).filter(Boolean))
    .pipe(z.array(item))

/** GET /api/health */
export const HealthQuery = z.object({
  /** プロジェクトの slug で絞る。 */
  project: z.string().min(1).max(100).optional(),
  /** 規則で絞る（カンマ区切り）。 */
  rules: csv(z.enum(HEALTH_RULES)).optional(),
  /** 重さで絞る（カンマ区切り）。 */
  severity: csv(z.enum(HEALTH_SEVERITIES)).optional(),
  /** 返す件数の上限（既定 500）。件数（counts・total）は上限に依らない。 */
  limit: z.coerce.number().int().min(1).max(5000).optional(),
})
export type HealthQuery = z.infer<typeof HealthQuery>

export interface HealthRuleCount {
  rule: HealthRule
  /** この規則で出た重さのうち最も重いもの。 */
  severity: HealthSeverity
  count: number
}

export interface HealthResponse {
  /** 計算した時刻（書き込みが続いても数秒は前の計算を使い回すので、少し古いことがある）。 */
  generated_at: string
  /** 見たノードの数（archived を除く）。 */
  nodes: number
  settings: { path: string; source: 'node' | 'default'; errors: string[] }
  /** project で絞った後・rules と severity で絞る前の規則ごとの件数（画面の表と CI の判定に使う）。 */
  counts: HealthRuleCount[]
  /** 結果のあるプロジェクトと件数（絞り込みの候補）。絞る前の数。 */
  projects: Array<{ slug: string; count: number }>
  /** project と rules で絞った後・severity で絞る前の重さごとの件数（CLI の --fail-on が 1 回の問い合わせで判定するため）。 */
  by_severity: Record<HealthSeverity, number>
  /** すべての絞り込みの後の件数（findings が limit で切られても正しい数）。 */
  total: number
  findings: HealthFinding[]
  truncated: boolean
}

// --- 判定 ----------------------------------------------------------------------

const CURRENT: ReadonlySet<string> = new Set(['draft', 'active'])
/** 目次の候補。knowledge/index が正。ほかの 2 つは前からある入口（`/knowledge` など）を数えるため。 */
const INDEX_SUFFIXES = ['/knowledge/index', '/knowledge', '/index'] as const
/** 辿る・切れを見る辺。supersedes は後継から前任への指しで、前任が引退・保管していて当然なので見ない。 */
const FOLLOW: ReadonlySet<EdgeType> = new Set(['link', 'refs', 'depends_on'])
const DAY_MS = 24 * 60 * 60 * 1000
/** 製品に同梱されたマニュアルの印（core の manual/build.ts の MANUAL_TAG と同じ値）。 */
const MANUAL_TAG = 'manual:synapstor'
/**
 * allowedRoots に書かなくても常に許す根。`/ops` は設定ノード `/ops/health` 自身とデザイン（§42）の置き場、
 * `/manual` は同梱のマニュアル（§44）の置き場で、どちらも製品が決めた根なので導入先の規約の外にならない。
 */
const ALWAYS_ALLOWED_ROOTS = ['ops', 'manual'] as const

/** 同梱のマニュアル。利用者はここを直せない（直すと同期の対象から外れる）ので、本文の例が生むリンク切れなどは数えない。 */
function isBundledManual(node: { path: string; tags: readonly string[] }): boolean {
  return node.path.startsWith('/manual/') && node.tags.includes(MANUAL_TAG)
}

/** パスの slug（`/projects/<slug>/…` か `/projects/<slug>`）。 */
export function projectSlugOfPath(path: string): string | null {
  const m = /^\/projects\/([^/]+)(?:\/|$)/.exec(path)
  return m ? m[1]! : null
}

function projectOf(node: { path: string; tags: readonly string[] }): string | null {
  const fromPath = projectSlugOfPath(node.path)
  if (fromPath) return fromPath
  const tag = node.tags.find((t) => t.startsWith('project:'))
  return tag ? tag.slice('project:'.length) || null : null
}

/** 名前空間の無いタグ（QUICK_MEMO_TAG と設定の bareTagsAllowed は除く）。点検の TAG_UNNAMESPACED と書き込み時の warning が同じ判定を使う。 */
export function bareTagsOf(tags: readonly string[], settings: Pick<ResolvedHealthSettings, 'bareTagsAllowed'>): string[] {
  return tags.filter((tag) => !tag.includes(':') && !settings.bareTagsAllowed.has(tag))
}

/** パスの根（`/projects/x` → `projects`）。点検の ROOT_OUT_OF_POLICY と書き込み時の warning が共用する。 */
export function rootOf(path: string): string {
  return path.split('/')[1] ?? ''
}

function isHistory(node: HealthNodeInput, settings: ResolvedHealthSettings): boolean {
  if (node.status === 'deprecated') return true
  if (node.path.split('/').includes('archive')) return true
  return node.tags.some((tag) => settings.historyTags.has(tag))
}

/**
 * 規則をすべて当てる。800〜数千件で 1 回 O(ノード + 辺) に収まるよう、パス・slug の Map を最初に 1 度だけ作り、
 * 規則ごとに全件を読み直さない。結果は重さ → 規則 → パスの順。
 */
export function evaluateHealth(input: HealthInput, settings: ResolvedHealthSettings, now: Date): HealthFinding[] {
  const out: HealthFinding[] = []
  const on = (rule: HealthRule) => !settings.disabledRules.has(rule)
  const push = (rule: HealthRule, node: { path: string; tags: readonly string[]; id?: string }, message: string, fix: string, severity?: HealthSeverity) => {
    out.push({ rule, severity: severity ?? HEALTH_RULE_INFO[rule].severity, path: node.path, node_id: node.id ?? null, project: projectOf(node), message, fix })
  }

  const byId = new Map<string, HealthNodeInput>()
  const byPath = new Map<string, HealthNodeInput>()
  for (const node of input.nodes) {
    byId.set(node.id, node)
    byPath.set(node.path, node)
  }
  const current = input.nodes.filter((node) => CURRENT.has(node.status))

  // プロジェクトごとの集計（パスから。タグは PROJECT_NODE_MISSING だけが見る）
  interface Bucket {
    current: number
    history: number
    indexes: HealthNodeInput[]
  }
  const buckets = new Map<string, Bucket>()
  const bucket = (slug: string): Bucket => {
    let b = buckets.get(slug)
    if (!b) buckets.set(slug, (b = { current: 0, history: 0, indexes: [] }))
    return b
  }
  const indexIds = new Set<string>()
  for (const node of input.nodes) {
    const slug = projectSlugOfPath(node.path)
    if (!slug || node.path === `/projects/${slug}`) continue
    const b = bucket(slug)
    if (CURRENT.has(node.status) && INDEX_SUFFIXES.some((suffix) => node.path === `/projects/${slug}${suffix}`)) {
      b.indexes.push(node)
      indexIds.add(node.id)
      continue
    }
    if (isHistory(node, settings)) b.history++
    else if (CURRENT.has(node.status)) b.current++
  }

  // --- 秘密の形
  if (on('SECRET_SHAPED')) {
    for (const hit of input.secrets ?? []) {
      const node = byId.get(hit.node_id)
      if (!node) continue
      push('SECRET_SHAPED', node, `${hit.field} に ${hit.kind} の形をした文字列がある`, '鍵を発行元で失効させ、本文から外す（版には残るので、失効が先）。置き場所は .env などにする。')
    }
  }

  // --- project ノード
  if (on('PROJECT_NODE_MISSING')) {
    const seen = new Map<string, { paths: number; tags: number }>()
    for (const node of current) {
      const fromPath = projectSlugOfPath(node.path)
      if (fromPath && node.path !== `/projects/${fromPath}`) {
        const s = seen.get(fromPath) ?? { paths: 0, tags: 0 }
        s.paths++
        seen.set(fromPath, s)
      }
      for (const tag of node.tags) {
        if (!tag.startsWith('project:')) continue
        const slug = tag.slice('project:'.length)
        if (!slug || slug.includes('/')) continue
        const s = seen.get(slug) ?? { paths: 0, tags: 0 }
        s.tags++
        seen.set(slug, s)
      }
    }
    for (const [slug, s] of seen) {
      if (settings.projectNodeOptional.has(slug)) continue
      if (byPath.has(`/projects/${slug}`) || byPath.has(`/apps/${slug}`)) continue
      const path = `/projects/${slug}`
      out.push({
        rule: 'PROJECT_NODE_MISSING',
        severity: 'warn',
        path,
        node_id: null,
        project: slug,
        message: `${path} が無い（配下 ${s.paths} 件・project:${slug} タグ ${s.tags} 件）`,
        fix: `${path} に kind project のノードを作る。作らないと決めたなら ${HEALTH_SETTINGS_PATH} の projectNodeOptional に足す。`,
      })
    }
  }

  // --- 目次
  for (const [slug, b] of buckets) {
    const root = `/projects/${slug}`
    if (on('INDEX_DUPLICATE') && b.indexes.length > 1) {
      const sorted = [...b.indexes].sort((x, y) => x.path.localeCompare(y.path))
      const keep = sorted.find((n) => n.path.endsWith('/knowledge/index')) ?? sorted[0]!
      for (const extra of sorted) {
        if (extra === keep) continue
        push('INDEX_DUPLICATE', extra, `${slug} の目次が ${b.indexes.length} つある（${sorted.map((n) => n.path).join('、')}）`, `${keep.path} に一本化し、こちらは中身を移してから引退させる。`)
      }
    }
    if (on('INDEX_MISSING') && b.indexes.length === 0) {
      const tooMany = b.current > settings.indexMinCurrent
      const mixed = b.current >= 1 && b.history >= settings.indexMinHistory
      if (tooMany || mixed) {
        out.push({
          rule: 'INDEX_MISSING',
          severity: 'warn',
          path: `${root}/knowledge/index`,
          node_id: null,
          project: slug,
          message: tooMany ? `${slug} は現行 ${b.current} 件で目次が無い` : `${slug} は現行 ${b.current} 件と引退・履歴 ${b.history} 件が混ざっていて目次が無い`,
          fix: `${root}/knowledge/index を作り、現行のノードと履歴を節に分けて挙げる。`,
        })
      }
    }
  }

  // --- 目次から辿れない（目次のあるプロジェクトの knowledge 配下だけ）
  if (on('NODE_UNLISTED')) {
    const outgoing = new Map<string, string[]>()
    for (const edge of input.edges) {
      if (!FOLLOW.has(edge.type)) continue
      const list = outgoing.get(edge.src)
      if (list) list.push(edge.dst)
      else outgoing.set(edge.src, [edge.dst])
    }
    for (const [slug, b] of buckets) {
      if (b.indexes.length === 0) continue
      const prefix = `/projects/${slug}/`
      const reached = new Set<string>(b.indexes.map((n) => n.id))
      const queue = b.indexes.map((n) => n.id)
      while (queue.length > 0) {
        const id = queue.pop()!
        for (const dst of outgoing.get(id) ?? []) {
          if (reached.has(dst)) continue
          const node = byId.get(dst)
          // プロジェクトの外へは辿らない（他のプロジェクトの目次から届いても、このプロジェクトの目次に載ったことにはならない）
          if (!node || !node.path.startsWith(prefix)) continue
          reached.add(dst)
          queue.push(dst)
        }
      }
      const knowledge = `${prefix}knowledge/`
      for (const node of current) {
        if (!node.path.startsWith(knowledge) || reached.has(node.id) || isHistory(node, settings)) continue
        push('NODE_UNLISTED', node, `${slug} の目次から辿れない`, `${b.indexes[0]!.path} に 1 行足す（目次を書き換えられないなら提案にする）。`)
      }
    }
  }

  // --- 根
  if (on('ROOT_OUT_OF_POLICY') && settings.allowedRoots) {
    const allowed = new Set([...ALWAYS_ALLOWED_ROOTS, ...settings.allowedRoots])
    for (const node of current) {
      const root = rootOf(node.path)
      if (allowed.has(root)) continue
      push('ROOT_OUT_OF_POLICY', node, `根 /${root} は決めた根（${[...allowed].map((r) => `/${r}`).join(' ')}）の外`, `決めた根の下へ移す（人が Web で移動）か、/${root} を残すなら ${HEALTH_SETTINGS_PATH} の allowedRoots に足す。`)
    }
  }

  // --- レビュー資料の放置
  if (on('REVIEW_STALE')) {
    const limitMs = settings.reviewStaleDays * DAY_MS
    for (const node of current) {
      if (!node.tags.includes('review:artifact')) continue
      const age = now.getTime() - Date.parse(node.updated_at)
      if (!(age > limitMs)) continue
      push('REVIEW_STALE', node, `レビュー資料が ${Math.floor(age / DAY_MS)} 日更新されていない`, '利用者に確認済みかを聞き、見終わっていれば保管する（期限で自動に消すことはしない）。')
    }
  }

  // --- リンク
  const linkBroken = on('LINK_BROKEN')
  const linkRetired = on('LINK_TO_RETIRED')
  if (linkBroken || linkRetired) {
    const reported = new Set<string>()
    // パスで書いたリンク（link_targets）。保管したノードへの辺が残っていても、同じパスで書いたリンクなら新しいノードに届いている
    const byPathLinks = new Set(input.linkTargets.map((target) => `${target.src}\u0000${target.path}`))
    for (const edge of input.edges) {
      if (!FOLLOW.has(edge.type)) continue
      const src = byId.get(edge.src)
      if (!src || !CURRENT.has(src.status) || isBundledManual(src)) continue
      const dst = byId.get(edge.dst)
      const key = `${src.id}\u0000${edge.dst_path}`
      if (reported.has(key)) continue
      if (!dst) {
        // 保管したノードと同じパスに新しいノードがあり、リンクをパスで書いているなら、そちらに届いている（古い辺が残っているだけ）。
        // id（synapstor://node/<id>）や refs・depends_on で指していれば、同じパスに別のノードがあっても切れている
        if (!linkBroken || (byPath.has(edge.dst_path) && byPathLinks.has(key))) continue
        reported.add(key)
        push('LINK_BROKEN', src, `${edge.dst_path} を指しているが、保管済み`, 'リンクを外すか、移った先・後継へ張り替える。')
      } else if (dst.status === 'deprecated' && linkRetired && !indexIds.has(src.id)) {
        reported.add(key)
        push('LINK_TO_RETIRED', src, `引退した ${dst.path} を指している`, '後継があればそちらへ張り替える。経緯として指しているならそのままでよい。')
      }
    }
    if (linkBroken) {
      for (const target of input.linkTargets) {
        const src = byId.get(target.src)
        if (!src || !CURRENT.has(src.status) || isBundledManual(src) || byPath.has(target.path)) continue
        const key = `${src.id}\u0000${target.path}`
        if (reported.has(key)) continue
        reported.add(key)
        push('LINK_BROKEN', src, `${target.path} を指しているが、そのパスにノードが無い`, 'パスを直すか、リンクを外す（移動したなら移った先へ）。')
      }
    }
  }

  // --- 引退の理由タグ
  if (on('LIFECYCLE_MISMATCH')) {
    const superseded = new Set(input.edges.filter((edge) => edge.type === 'supersedes').map((edge) => edge.dst))
    const allowed = LIFECYCLES.map((value) => `${LIFECYCLE_TAG_PREFIX}${value}`).join('|')
    for (const node of input.nodes) {
      const values = node.tags.filter((tag) => tag.startsWith(LIFECYCLE_TAG_PREFIX)).map((tag) => tag.slice(LIFECYCLE_TAG_PREFIX.length))
      // lifecycle:ephemeral は利用者の指示（2026-11-18）でレビュー資料に付けたもの。今は使わないと決めたが、付いているものは
      // 指示に従った結果なので誤りとはせず、次に触るときに外せばよい情報として出す
      if (values.includes('ephemeral')) {
        push('LIFECYCLE_MISMATCH', node, 'lifecycle:ephemeral は今は使わないタグ', '次に触るときに外す（レビュー資料の印は review:artifact だけでよい）。', 'info')
      }
      const rest = values.filter((value) => value !== 'ephemeral')
      const known = rest.filter((value) => (LIFECYCLES as readonly string[]).includes(value))
      const unknown = rest.filter((value) => !(LIFECYCLES as readonly string[]).includes(value))
      if (unknown.length > 0) push('LIFECYCLE_MISMATCH', node, `知らない理由タグ ${unknown.map((v) => `lifecycle:${v}`).join(', ')}`, `${allowed} のどれか 1 つにする。`)
      if (known.length > 1) push('LIFECYCLE_MISMATCH', node, `理由タグが ${known.length} つある`, '理由タグは 1 つにする。')
      if (node.status === 'deprecated') {
        if (known.length === 0) push('LIFECYCLE_MISMATCH', node, '引退しているのに理由タグが無い', `${allowed} のどれか 1 つを付ける。`)
        else if (known[0] === 'superseded' && !superseded.has(node.id)) push('LIFECYCLE_MISMATCH', node, 'lifecycle:superseded なのに後継が無い', '後継のノードに supersedes=[このノードの id] を書く。')
      } else if (known.length > 0) {
        push('LIFECYCLE_MISMATCH', node, `${node.status === 'draft' ? '下書き' : '現役'}なのに lifecycle:${known[0]} が付いている`, '引退させる（status deprecated）か、理由タグを外す。')
      }
    }
  }

  // --- task の state タグ
  if (on('TASK_STATE_MISMATCH')) {
    const states = ['todo', 'doing', 'blocked', 'done']
    for (const node of current) {
      if (node.kind !== 'task' || node.tags.includes(IMPORT_SOURCE_TAG)) continue
      const values = node.tags.filter((tag) => tag.startsWith('state:')).map((tag) => tag.slice('state:'.length))
      if (values.length === 0) push('TASK_STATE_MISMATCH', node, 'state: タグの無い task（状況画面で未着手に数えられ続ける）', 'state:todo|doing|blocked|done を付ける。終わりの無い引き継ぎ・台帳なら kind memory にする。')
      else if (values.length > 1) push('TASK_STATE_MISMATCH', node, `state タグが ${values.length} つある（${values.map((v) => `state:${v}`).join(', ')}）`, 'state タグは 1 つにする。')
      else if (!states.includes(values[0]!)) push('TASK_STATE_MISMATCH', node, `知らない state:${values[0]}`, 'state:todo|doing|blocked|done のどれかにする。')
    }
  }

  // --- 名前空間の無いタグ
  if (on('TAG_UNNAMESPACED')) {
    for (const node of current) {
      const bare = bareTagsOf(node.tags, settings)
      if (bare.length === 0) continue
      push('TAG_UNNAMESPACED', node, `名前空間の無いタグ ${bare.join(', ')}`, '「ns:値」の形に直す（例 topic:<値>）。残すなら設定の bareTagsAllowed に足す。')
    }
  }

  // --- 語彙の外のタグ（既存ノードの棚卸し、decisions §52 の後回しを §53 で入れた）
  // 書き込み時の warning は新しく入ったタグしか見ないので、語彙を決める前からあるノードはここで数える。
  // 判定は vocabularyIssues と共用する。名前空間なし（TAG_UNNAMESPACED）と根（ROOT_OUT_OF_POLICY）は既にある規則が持つので除き、
  // 同じノードの外れは 1 件にまとめる（1 ノードに 5 つ外れても表の件数を 5 倍にしない）。
  if (on('TAG_OUT_OF_VOCABULARY') && settings.vocabulary) {
    const vocabOnly: ResolvedHealthSettings = { ...settings, allowedRoots: null }
    for (const node of current) {
      // 同梱のマニュアルと設定ノード自身は利用者の語彙の外にあって当然（直せない・直す対象でない）
      if (isBundledManual(node) || node.path === HEALTH_SETTINGS_PATH || node.tags.includes(IMPORT_SOURCE_TAG)) continue
      const issues = vocabularyIssues(node, vocabOnly).filter((issue) => issue.code !== 'TAG_UNNAMESPACED')
      if (issues.length === 0) continue
      const parts: string[] = []
      const fixes: string[] = []
      for (const issue of issues) {
        switch (issue.code) {
          case 'TAG_DEPRECATED':
            parts.push(`使わなくなった ${issue.tag}`)
            fixes.push(issue.to ? `${issue.tag} → ${issue.to}` : `${issue.tag} を外す`)
            break
          case 'TAG_NS_UNKNOWN':
            parts.push(`語彙に無い名前空間 ${issue.tag}`)
            break
          case 'TAG_VALUE_UNKNOWN':
            parts.push(`${issue.ns}: に無い値 ${issue.tag}`)
            break
          case 'PROJECT_TAG_MISMATCH':
            parts.push(issue.projectTags.length === 0 ? `project:${issue.slug} が無い` : `project: が ${issue.projectTags.join(', ')}`)
            fixes.push(`project:${issue.slug} を付ける${issue.projectTags.length > 0 ? '（ほかの project: は外す）' : ''}`)
            break
        }
      }
      const fixText = fixes.length > 0 ? `${fixes.join('、')}。` : ''
      push('TAG_OUT_OF_VOCABULARY', node, `語彙の外のタグ: ${parts.join('、')}`, `${fixText}語彙に無いタグは語彙の値に直すか、残すなら人が /ops/health の tags に足す。`)
    }
  }

  // --- 仕様の要件（decisions §55）。レベルはノードのタグ → project ノードのタグ → 設定の既定 → off
  if (input.specs && input.specs.length > 0 && (on('SPEC_REQ_DUPLICATE') || on('SPEC_ACCEPTANCE_MISSING') || on('SPEC_REQ_UNLINKED'))) {
    // task の req: タグ（引退した task も「紐付けた記録」として数える。done にして引退するのが §28 の正常な終わり方のため）
    const linked = new Set<string>()
    for (const node of input.nodes) if (node.kind === 'task') for (const tag of node.tags) if (tag.startsWith('req:')) linked.add(`${projectOf(node) ?? ''}\0${tag}`)
    const firstOwner = new Map<string, string>()
    const LIST_MAX = 10
    const list = (ids: readonly string[]) => (ids.length <= LIST_MAX ? ids.join(', ') : `${ids.slice(0, LIST_MAX).join(', ')} ほか ${ids.length - LIST_MAX} 件`)
    // 古いものから見て、先に定義したノードを持ち主にする（後から同じ ID を足したほうを直させる）
    const specs = input.specs
      .map((spec) => ({ spec, node: byId.get(spec.node_id) }))
      .filter((x): x is { spec: HealthSpecInput; node: HealthNodeInput } => !!x.node && CURRENT.has(x.node.status) && x.node.kind === 'spec')
      .sort((a, b) => a.node.updated_at.localeCompare(b.node.updated_at) || a.node.path.localeCompare(b.node.path))
    for (const { spec, node } of specs) {
      const slug = projectOf(node)
      const projectNode = slug ? byPath.get(`/projects/${slug}`) : undefined
      const level = resolveSpecLevel(node.tags, projectNode ? projectNode.tags : null, settings.specDefaultLevel)
      if (level === 'off') continue
      if (on('SPEC_REQ_DUPLICATE')) {
        const dup = new Set(spec.duplicates)
        const elsewhere: string[] = []
        for (const req of spec.requirements) {
          const key = `${slug ?? ''}\0${req.id}`
          const owner = firstOwner.get(key)
          if (owner === undefined) firstOwner.set(key, node.path)
          else if (owner !== node.path) elsewhere.push(`${req.id}（${owner}）`)
        }
        if (dup.size > 0) push('SPEC_REQ_DUPLICATE', node, `同じノードで 2 度以上定義した要件 ID: ${list([...dup])}`, '要件ごとに別の ID にする（古い ID は振り直さない）。')
        if (elsewhere.length > 0) push('SPEC_REQ_DUPLICATE', node, `同じプロジェクトの別の spec と重なる要件 ID: ${list(elsewhere)}`, '後から足したほうの ID を変えるか、同じ要件なら片方を参照にする。')
      }
      if (level !== 'strict') continue
      if (on('SPEC_ACCEPTANCE_MISSING')) {
        const missing = spec.requirements.filter((r) => !r.acceptance && !r.group).map((r) => r.id)
        if (missing.length > 0) push('SPEC_ACCEPTANCE_MISSING', node, `受け入れ条件の無い要件: ${list(missing)}`, '要件の下に ```gherkin か「AC: …」の箇条書きを足す（シナリオに @<ID> を付けてもよい）。厳密にし過ぎなら spec:light にする。')
      }
      if (on('SPEC_REQ_UNLINKED')) {
        const unlinked = spec.requirements.filter((r) => !r.group && !linked.has(`${slug ?? ''}\0${reqTagOf(r.id)}`)).map((r) => r.id)
        if (unlinked.length > 0) push('SPEC_REQ_UNLINKED', node, `task から紐付いていない要件: ${list(unlinked)}`, `実装・検証する task に req:<id> タグ（例 ${reqTagOf(unlinked[0]!)}）を付ける。`)
      }
    }
  }

  // --- spec・adr の構造の崩れ（decisions §56）
  const doc = settings.docStructure
  if (on('SPEC_ADR_LOG_HEADING') && doc.logHeadings.length > 0) {
    for (const entry of input.headings ?? []) {
      const node = byId.get(entry.node_id)
      if (!node || !CURRENT.has(node.status) || !DOC_STRUCTURE_KINDS.includes(node.kind) || isBundledManual(node)) continue
      const hits = entry.headings.filter((heading) => isLogHeading(heading, doc.logHeadings))
      if (hits.length === 0) continue
      push('SPEC_ADR_LOG_HEADING', node, `${node.kind} に記録の見出しがある: ${hits.slice(0, 5).map((h) => `「${h}」`).join('、')}${hits.length > 5 ? ` ほか ${hits.length - 5} 件` : ''}`, '一括では直さない。次に触るとき、経緯は memory・進み具合は task へ移し（消さずに移す）、本文は今の契約だけにする。変えた理由は提案の reason に書く。')
    }
  }
  if (on('DRAFT_ADR_STALE')) {
    const limit = doc.draftAdrStaleDays * DAY_MS
    for (const node of input.nodes) {
      if (node.kind !== 'adr' || node.status !== 'draft') continue
      const age = now.getTime() - Date.parse(node.updated_at)
      if (!(age >= limit)) continue
      push('DRAFT_ADR_STALE', node, `下書きの adr が ${Math.floor(age / DAY_MS)} 日更新されていない`, '人に決めてもらって active にするか、要らなければ引退させる（status deprecated + lifecycle:withdrawn）。決める必要の無い記録なら memory にする。')
    }
  }
  if (on('PENDING_PROPOSALS_HIGH') && input.proposals && input.proposals.length > 0) {
    const perProject = new Map<string, number>()
    for (const entry of input.proposals) {
      const node = byId.get(entry.node_id)
      const slug = node ? projectOf(node) : null
      if (!slug) continue
      perProject.set(slug, (perProject.get(slug) ?? 0) + entry.count)
    }
    for (const [slug, count] of perProject) {
      if (count <= doc.pendingProposalsMax) continue
      const projectNode = byPath.get(`/projects/${slug}`)
      push('PENDING_PROPOSALS_HIGH', { path: `/projects/${slug}`, tags: [`project:${slug}`], ...(projectNode ? { id: projectNode.id } : {}) }, `承認待ちの提案が ${count} 件ある（目安 ${doc.pendingProposalsMax} 件）`, '緊急でない新しい提案を控え、出した側が古い提案を取り下げ・統合する。人には承認待ちを並べた assignee:human の task を 1 つ渡す。')
    }
  }

  return sortFindings(out)
}

export function sortFindings(findings: HealthFinding[]): HealthFinding[] {
  return findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      RULE_ORDER.get(a.rule)! - RULE_ORDER.get(b.rule)! ||
      a.path.localeCompare(b.path) ||
      a.message.localeCompare(b.message),
  )
}

/**
 * 判定の結果を問い合わせで絞って応答の形にする（core と mock が同じ形で返すため）。
 * counts は project だけで絞った数（規則・重さで絞っても、表の全体像が消えないように）。
 */
export function summarizeHealth(
  all: readonly HealthFinding[],
  query: HealthQuery,
  base: Pick<HealthResponse, 'generated_at' | 'nodes' | 'settings'>,
): HealthResponse {
  const projectCounts = new Map<string, number>()
  for (const finding of all) if (finding.project) projectCounts.set(finding.project, (projectCounts.get(finding.project) ?? 0) + 1)
  const inProject = query.project ? all.filter((finding) => finding.project === query.project) : all
  const counts = new Map<HealthRule, HealthRuleCount>()
  for (const finding of inProject) {
    const entry = counts.get(finding.rule)
    if (!entry) counts.set(finding.rule, { rule: finding.rule, severity: finding.severity, count: 1 })
    else {
      entry.count++
      if (SEVERITY_ORDER[finding.severity] < SEVERITY_ORDER[entry.severity]) entry.severity = finding.severity
    }
  }
  const rules = query.rules && query.rules.length > 0 ? new Set(query.rules) : null
  const severities = query.severity && query.severity.length > 0 ? new Set(query.severity) : null
  const bySeverity: Record<HealthSeverity, number> = { error: 0, warn: 0, info: 0 }
  const inRules = inProject.filter((finding) => !rules || rules.has(finding.rule))
  for (const finding of inRules) bySeverity[finding.severity]++
  const filtered = inRules.filter((finding) => !severities || severities.has(finding.severity))
  const limit = query.limit ?? 500
  return {
    ...base,
    counts: [...counts.values()].sort((a, b) => RULE_ORDER.get(a.rule)! - RULE_ORDER.get(b.rule)!),
    projects: [...projectCounts.entries()].map(([slug, count]) => ({ slug, count })).sort((a, b) => a.slug.localeCompare(b.slug)),
    by_severity: bySeverity,
    total: filtered.length,
    findings: filtered.slice(0, limit),
    truncated: filtered.length > limit,
  }
}

// --- 書き込み時の warning（decisions §52） --------------------------------------------

/**
 * create_node / propose_mutation の warnings に足す構造化 warning のコード。点検の規則（HEALTH_RULES）と同じ設定・同じ判定
 * （bareTagsOf・rootOf・projectSlugOfPath）を使い、語彙の解釈を二重に持たない。拒否はしない。
 */
export const WRITE_WARNING_CODES = [
  'TAG_UNNAMESPACED',
  'TAG_NS_UNKNOWN',
  'TAG_VALUE_UNKNOWN',
  'TAG_DEPRECATED',
  'PATH_ROOT_OUT_OF_POLICY',
  'PROJECT_TAG_MISMATCH',
] as const
/**
 * 製品のコードが付与・解釈する名前空間。語彙の namespaces に書き忘れても TAG_NS_UNKNOWN を出さない
 * （state:done を消せと促すような warning を避ける。ALWAYS_ALLOWED_ROOTS と同じ考え）。
 */
export const PRODUCT_TAG_NAMESPACES = ['state', 'prio', 'assignee', 'design', 'manual', 'repo', 'source', 'lifecycle', 'review', 'project', 'spec', 'req'] as const

/** 語彙の一覧を message・fix・describe_schema に出すときの上限（先頭 N 件 + `…(+残り)`）。 */
export const VOCAB_LIST_MAX = 20
export function capList(items: readonly string[], max: number = VOCAB_LIST_MAX): string {
  return items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')}, …(+${items.length - max})`
}

export type WriteWarningCode = (typeof WRITE_WARNING_CODES)[number]

export interface WriteWarning {
  severity: 'warning'
  code: WriteWarningCode
  message: string
  fix: string
}

/**
 * 語彙の外れ（書き込み時の warning と点検の TAG_OUT_OF_VOCABULARY が共用する中間の形）。
 * 判定はここ 1 か所に置き、文（英語の warning・日本語の点検）だけを呼び出し側で組み立てる。
 */
export type VocabularyIssue =
  | { code: 'TAG_DEPRECATED'; tag: string; to: string | null }
  | { code: 'TAG_UNNAMESPACED'; tag: string }
  | { code: 'TAG_NS_UNKNOWN'; tag: string; ns: string; namespaces: string[] }
  | { code: 'TAG_VALUE_UNKNOWN'; tag: string; ns: string; value: string; allowed: string[] }
  | { code: 'PROJECT_TAG_MISMATCH'; slug: string; projectTags: string[] }
  | { code: 'PATH_ROOT_OUT_OF_POLICY'; root: string; allowed: string[] }

/**
 * パスとタグを設定の語彙に照らす。設定が無い、tags も allowedRoots も無ければ空（既定は今と同じ）。
 * lifecycle: は別の warning（lifecycleWarnings、§28）と点検の LIFECYCLE_MISMATCH が持つので見ない。引退した（archived / deprecated）ノードも見ない。
 */
export function vocabularyIssues(
  node: { path: string; tags: readonly string[]; status: string },
  settings: ResolvedHealthSettings | null,
  /** 書き換える前の head。あれば、新しく入ったタグ・変わったパスだけを見る（本文だけの編集で同じ warning を繰り返さない）。 */
  previous?: { path: string; tags: readonly string[] },
): VocabularyIssue[] {
  if (!settings || node.status === 'archived' || node.status === 'deprecated') return []
  const out: VocabularyIssue[] = []
  const vocab = settings.vocabulary
  if (vocab) {
    const before = new Set(previous?.tags ?? [])
    for (const tag of node.tags) {
      if (before.has(tag)) continue
      if (tag.startsWith(LIFECYCLE_TAG_PREFIX)) continue
      if (vocab.deprecated.has(tag)) {
        out.push({ code: 'TAG_DEPRECATED', tag, to: vocab.deprecated.get(tag) ?? null })
        continue
      }
      const colon = tag.indexOf(':')
      if (colon < 0) {
        if (bareTagsOf([tag], settings).length > 0) out.push({ code: 'TAG_UNNAMESPACED', tag })
        continue
      }
      const ns = tag.slice(0, colon)
      const value = tag.slice(colon + 1)
      if (vocab.namespaces && !vocab.namespaces.has(ns) && !(PRODUCT_TAG_NAMESPACES as readonly string[]).includes(ns)) {
        out.push({ code: 'TAG_NS_UNKNOWN', tag, ns, namespaces: [...vocab.namespaces] })
        continue
      }
      const allowed = vocab.values.get(ns)
      if (allowed && !allowed.includes(value)) out.push({ code: 'TAG_VALUE_UNKNOWN', tag, ns, value, allowed })
    }
    const slug = projectSlugOfPath(node.path)
    const projectTags = node.tags.filter((tag) => tag.startsWith('project:'))
    const unchanged = previous && previous.path === node.path && projectTags.join('\0') === previous.tags.filter((tag) => tag.startsWith('project:')).join('\0')
    if (slug && !unchanged && !projectTags.includes(`project:${slug}`)) out.push({ code: 'PROJECT_TAG_MISMATCH', slug, projectTags })
  }
  if (settings.allowedRoots && !(previous && previous.path === node.path)) {
    const root = rootOf(node.path)
    // 点検と同じく、ops と manual は allowedRoots に書かなくても許す
    const allowed = [...ALWAYS_ALLOWED_ROOTS, ...settings.allowedRoots]
    if (!allowed.includes(root)) out.push({ code: 'PATH_ROOT_OUT_OF_POLICY', root, allowed })
  }
  return out
}

/** create_node / propose_mutation の warnings（英語。エージェントが読む）。 */
export function checkWriteVocabulary(
  node: { path: string; tags: readonly string[]; status: string },
  settings: ResolvedHealthSettings | null,
  previous?: { path: string; tags: readonly string[] },
): WriteWarning[] {
  return vocabularyIssues(node, settings, previous).map((issue): WriteWarning => {
    const w = (message: string, fix: string): WriteWarning => ({ severity: 'warning', code: issue.code, message, fix })
    switch (issue.code) {
      case 'TAG_DEPRECATED':
        return w(`tag ${issue.tag} is deprecated`, issue.to ? `replace it with ${issue.to}` : 'remove it')
      case 'TAG_UNNAMESPACED':
        return w(`tag ${issue.tag} has no namespace`, `write it as ns:value (e.g. topic:${issue.tag}), or ask a human to add it to bareTagsAllowed in ${HEALTH_SETTINGS_PATH}`)
      case 'TAG_NS_UNKNOWN':
        return w(`namespace ${issue.ns}: of tag ${issue.tag} is not in the vocabulary (${capList(issue.namespaces)})`, `use one of those namespaces, or ask a human to add ${issue.ns} to tags.namespaces in ${HEALTH_SETTINGS_PATH}`)
      case 'TAG_VALUE_UNKNOWN':
        return w(`${issue.ns}:${issue.value} is not a known ${issue.ns} value (${capList(issue.allowed)})`, `use one of ${capList(issue.allowed.map((v) => `${issue.ns}:${v}`))}`)
      case 'PROJECT_TAG_MISMATCH':
        return w(
          issue.projectTags.length === 0 ? `under /projects/${issue.slug}/ but no project:${issue.slug} tag` : `under /projects/${issue.slug}/ but tagged ${issue.projectTags.join(', ')}`,
          `add project:${issue.slug}${issue.projectTags.length > 0 ? ' (and remove the other project: tag)' : ''}`,
        )
      case 'PATH_ROOT_OUT_OF_POLICY':
        return w(`root /${issue.root} is outside the agreed roots (${capList(issue.allowed.map((r) => `/${r}`))})`, `create it under one of those roots, or ask a human to add ${issue.root} to allowedRoots in ${HEALTH_SETTINGS_PATH}`)
    }
  })
}

export interface VocabularySummary {
  namespaces?: string[]
  values?: Record<string, string[]>
  deprecated?: Record<string, string | null>
  roots?: string[]
}

/** describe_schema に載せる、設定された語彙の要約。何も設定されていなければ null。書く前にエージェントが語彙を知るため。 */
export function vocabularySummary(settings: ResolvedHealthSettings | null): VocabularySummary | null {
  if (!settings) return null
  const out: VocabularySummary = {}
  const vocab = settings.vocabulary
  if (vocab?.namespaces) out.namespaces = [...vocab.namespaces]
  if (vocab && vocab.values.size > 0) out.values = Object.fromEntries(vocab.values)
  if (vocab && vocab.deprecated.size > 0) out.deprecated = Object.fromEntries(vocab.deprecated)
  if (settings.allowedRoots) out.roots = [...new Set([...ALWAYS_ALLOWED_ROOTS, ...settings.allowedRoots])]
  return Object.keys(out).length > 0 ? out : null
}

// --- 設定ノードを読んで点検する（core と mock の共通の入口） ------------------------------

/** 設定ノード `/ops/health`（archived でないもの。無ければ null）。 */
export interface HealthSettingsNode {
  id: string
  status: Exclude<NodeStatus, 'archived'>
  body: string
}

/**
 * 書き込み時の warning と describe_schema 用: 設定ノードが active で読めるときだけ解決した設定を返す（runHealth と同じ読みかた）。
 * 無い・draft・引退・壊れているときは null = 何も検査しない（壊れていることは点検の HEALTH_SETTINGS_INVALID が知らせる）。
 */
export function resolveActiveHealthSettings(settingsNode: HealthSettingsNode | null): ResolvedHealthSettings | null {
  if (!settingsNode || settingsNode.status !== 'active') return null
  const parsed = parseHealthSettingsBody(settingsNode.body)
  return parsed.ok ? resolveHealthSettings(parsed.settings) : null
}

/**
 * 設定ノードを読み、規則を当て、設定の誤りも結果に混ぜる。core と Web の見本がここを通るので、
 * HEALTH_SETTINGS_INVALID の出し方が両方で同じになる。
 * - active で読めれば効く。読めなければ error を出して既定で点検する（黙って既定に戻ると許可リストが効いていないことに気づけない）
 * - draft・引退なら効かない。中身が正しくても info で「効いていない」と知らせる（下書きのまま置いて効いたつもりになるのを避ける）
 */
export function runHealth(input: HealthInput, settingsNode: HealthSettingsNode | null, now: Date): { findings: HealthFinding[]; settings: HealthResponse['settings'] } {
  const info: HealthResponse['settings'] = { path: HEALTH_SETTINGS_PATH, source: 'default', errors: [] }
  const extra: HealthFinding[] = []
  let settings: HealthSettings | null = null
  if (settingsNode) {
    const parsed = parseHealthSettingsBody(settingsNode.body)
    if (settingsNode.status === 'active') {
      if (parsed.ok) {
        settings = parsed.settings
        info.source = 'node'
      } else {
        info.errors = parsed.errors
        extra.push({
          rule: 'HEALTH_SETTINGS_INVALID',
          severity: 'error',
          path: HEALTH_SETTINGS_PATH,
          node_id: settingsNode.id,
          project: null,
          message: `設定が読めないので既定で点検した（${parsed.errors.join(' / ')}）`,
          fix: '```synapstor-health の JSON を直す（docs/guide/health.md の例を参照）。',
        })
      }
    } else {
      extra.push({
        rule: 'HEALTH_SETTINGS_INVALID',
        severity: 'info',
        path: HEALTH_SETTINGS_PATH,
        node_id: settingsNode.id,
        project: null,
        message: `設定が${settingsNode.status === 'draft' ? '下書き' : '引退'}なので効いていない（既定で点検した）${parsed.ok ? '' : `。中身にも誤りがある（${parsed.errors.join(' / ')}）`}`,
        fix: '効かせるなら status を active にする。',
      })
    }
  }
  const resolved = resolveHealthSettings(settings)
  const findings = evaluateHealth(input, resolved, now)
  if (extra.length > 0) {
    findings.push(...extra)
    sortFindings(findings)
  }
  return { findings, settings: info }
}
