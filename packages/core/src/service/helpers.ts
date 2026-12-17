// SynapstorCore の小物（純粋関数）。this も DB も使わないので、どのドメインのファイルからも呼べる。
import {
  ActorSchema,
  normalizeRepoKey,
  RELATION_TYPES,
  roleOf,
  SynapstorError,
  toInlineJsonSchema,
  type GraphNode,
  type MetaChange,
  type NodeMeta,
  type NodeWithBody,
  type Principal,
  type Relations,
  type Revision,
  type RevisionSnapshot,
  type RevisionSummary,
  type TaskLease,
  type ValidationIssue,
} from '@synapstor/shared'
import { z } from 'zod'
import { stableStringify } from '../util/text.js'
import { forbidden, validationFailed } from './errors.js'

/** 呼び手が解決した principal の形を確かめる。役割と actor の接頭辞が食い違うものは通さない。 */
export function assertPrincipal(principal: Principal): void {
  if (!ActorSchema.safeParse(principal.actor).success || roleOf(principal.actor) !== principal.role) {
    throw forbidden('操作者が不正です', 'Authenticate with a valid connection token.')
  }
}

export function toMeta(node: NodeWithBody): NodeMeta {
  const { body: _body, ...meta } = node
  return meta
}

export function toSummary(revision: Revision): RevisionSummary {
  const { body: _body, ...summary } = revision
  return summary
}

export function snapshotOf(source: RevisionSnapshot): RevisionSnapshot {
  const snapshot: RevisionSnapshot = {
    path: source.path,
    kind: source.kind,
    tldr: source.tldr,
    tags: source.tags,
    status: source.status,
    relations: source.relations,
    protected: source.protected,
    body: source.body,
  }
  if (source.title !== undefined) snapshot.title = source.title
  if (source.repos && source.repos.length > 0) snapshot.repos = source.repos
  return snapshot
}

/**
 * repos の入力（URL のどんな書きかたでも）を正規化したキーにする。input が undefined なら current のまま。
 * 空になれば undefined（省略）。読めない URL は VALIDATION_FAILED（黙って捨てると照合されない理由が分からないため）。
 */
export function reposFrom(input: string[] | undefined, current: string[] | undefined): string[] | undefined {
  if (input === undefined) return current && current.length > 0 ? current : undefined
  const keys: string[] = []
  const issues: ValidationIssue[] = []
  input.forEach((value, index) => {
    const key = normalizeRepoKey(value)
    if (!key) issues.push({ path: `repos.${index}`, message: 'not a git remote URL (e.g. https://github.com/owner/repo or git@github.com:owner/repo.git)' })
    else if (!keys.includes(key)) keys.push(key)
  })
  if (issues.length > 0) throw validationFailed('repos にリポジトリとして読めない値があります', issues)
  return keys.length > 0 ? keys : undefined
}

export function pathTaken(path: string, existing: Pick<NodeMeta, 'id' | 'rev'>, field: string): SynapstorError {
  return validationFailed(
    `パス ${path} には既にノードがあります`,
    [{ path: field, message: `already used by ${existing.id} (r${existing.rev})` }],
    field === 'path' ? `Use propose_mutation on ${existing.id} to change it, or choose another path.` : 'Choose another new_path.',
  )
}

/**
 * SQLite の一意制約違反か。better-sqlite3 と node:sqlite でエラーの形（code の有無）が違うので、
 * 両方が同じ文言で出す「UNIQUE constraint failed: <表>.<列>」で見分ける。
 */
export function isUniqueViolation(error: unknown, target: string): boolean {
  return error instanceof Error && error.message.includes(`UNIQUE constraint failed: ${target}`)
}

export function taskClaimed(node: Pick<NodeMeta, 'id' | 'path'>, lease: TaskLease | null): SynapstorError {
  const holder = lease ? `${lease.actor}（セッション ${lease.session_id}、${lease.expires_at} まで）` : '別のセッション'
  return new SynapstorError(
    'TASK_CLAIMED',
    `${node.path} は ${holder} が担当中です`,
    `Another live session holds ${node.id}${lease ? ` until ${lease.expires_at} (its report_status updates renew it)` : ''}. Pick another task, or try again after it expires or the holder session ends. A human can release it.`,
    lease ? { lease: { session_id: lease.session_id, actor: lease.actor, expires_at: lease.expires_at } } : {},
  )
}

export function withReason(message: string, reason: string | undefined): string {
  return reason ? `${message}: ${reason}` : message
}

/** report_status の project の照合に使う、0007 より前の書きかたのタグ（`repo:<host>/<owner>/<repo>`）。 */
export function isRepoTag(tag: string): boolean {
  return tag.startsWith('repo:')
}

export function hasRepoTag(tags: string[] | undefined): boolean {
  return (tags ?? []).some(isRepoTag)
}

export function addMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString()
}

export function relationsFrom(input: { depends_on?: string[]; supersedes?: string[]; refs?: string[] }, current: Relations): Relations {
  const out: Relations = {}
  for (const type of RELATION_TYPES) {
    const list = input[type] ?? current[type]
    // 空配列はキーごと落とす。{} と {refs: []} を別物として版に残さないため
    if (list && list.length > 0) out[type] = [...new Set(list)]
  }
  return out
}

export function sameSnapshot(a: RevisionSnapshot, b: RevisionSnapshot): boolean {
  return stableStringify(snapshotOf(a)) === stableStringify(snapshotOf(b))
}

export function metaChanges(from: RevisionSnapshot, to: RevisionSnapshot): MetaChange[] {
  const fields: MetaChange['field'][] = ['path', 'kind', 'title', 'tldr', 'tags', 'status', 'relations', 'repos', 'protected']
  const changesList: MetaChange[] = []
  for (const field of fields) {
    const before = from[field] ?? null
    const after = to[field] ?? null
    if (stableStringify(before) !== stableStringify(after)) changesList.push({ field, before, after })
  }
  return changesList
}

export function pickDefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

export function safeJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> | null {
  try {
    return toInlineJsonSchema(schema)
  } catch {
    return null
  }
}

/** つながりの点（本文なし）。保管済みの起点のように loadLiveGraph に無いノードにも使う。 */
export function toGraphNode(node: NodeWithBody): GraphNode {
  return { id: node.id, kind: node.kind, path: node.path, status: node.status, rev: node.rev, tags: node.tags, tldr: node.tldr, ...(node.title !== undefined ? { title: node.title } : {}) }
}
