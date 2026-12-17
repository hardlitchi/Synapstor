import type {
  Actor,
  NodeStatus,
  NodeWithBody,
  Relations,
  Revision,
  RevisionSource,
  RevisionState,
  Session,
  SessionEvent,
} from '@synapstor/shared'
import type { SqliteDatabase, SqliteStatement } from './driver.js'

/**
 * 行 ↔ 型の変換と、プリペアドステートメントの使い回し。
 *
 * DB の表現（JSON 文字列・0/1・NULL）を shared の型（配列・真偽値・省略）へ移すのは
 * ここだけにする。上の層が `JSON.parse(row.tags)` を各所で書き始めると、
 * 片方だけ直して食い違う場所が生まれるため。
 */
export class StatementCache {
  private readonly cache = new Map<string, SqliteStatement>()

  constructor(readonly db: SqliteDatabase) {}

  /** 同じ SQL は 1 回だけ prepare する。検索の 50ms 予算で prepare の代金が目立つため。 */
  get(sql: string): SqliteStatement {
    let statement = this.cache.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      this.cache.set(sql, statement)
    }
    return statement
  }
}

export interface NodeRow {
  seq: number
  id: string
  path: string
  kind: string
  title: string | null
  tldr: string
  tags: string
  status: string
  relations: string
  repos: string
  body: string
  rev: number
  head_revision_id: string
  protected: number
  author: string
  created_by: string
  sponsor?: string | null
  created_at: string
  updated_at: string
}

export function nodeFromRow(row: NodeRow): NodeWithBody {
  const node: NodeWithBody = {
    id: row.id,
    path: row.path,
    kind: row.kind,
    tldr: row.tldr,
    tags: JSON.parse(row.tags) as string[],
    status: row.status as NodeStatus,
    author: row.author as Actor,
    created_by: row.created_by as Actor,
    sponsor: (row.sponsor as Actor | null) ?? null,
    relations: JSON.parse(row.relations) as Relations,
    rev: Number(row.rev),
    head_revision_id: row.head_revision_id,
    protected: Number(row.protected) === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    body: row.body,
  }
  // shared の型では title は「省略」で表す（nullable ではない）。null のまま渡すと zod の検査に落ちる
  if (row.title !== null) node.title = row.title
  const repos = parseRepos(row.repos)
  if (repos) node.repos = repos
  return node
}

export interface RevisionRow {
  id: string
  node_id: string
  rev: number
  parent_revision_id: string | null
  state: string
  path: string
  kind: string
  title: string | null
  tldr: string
  tags: string
  status: string
  relations: string
  repos: string
  protected: number
  body: string
  author: string
  sponsor?: string | null
  source: string
  message: string | null
  idempotency_key: string | null
  created_at: string
}

export function revisionFromRow(row: RevisionRow): Revision {
  const revision: Revision = {
    id: row.id,
    node_id: row.node_id,
    rev: Number(row.rev),
    parent_revision_id: row.parent_revision_id,
    state: row.state as RevisionState,
    path: row.path,
    kind: row.kind,
    tldr: row.tldr,
    tags: JSON.parse(row.tags) as string[],
    status: row.status as NodeStatus,
    relations: JSON.parse(row.relations) as Relations,
    protected: Number(row.protected) === 1,
    body: row.body,
    author: row.author as Actor,
    sponsor: (row.sponsor as Actor | null) ?? null,
    source: row.source as RevisionSource,
    message: row.message,
    idempotency_key: row.idempotency_key,
    created_at: row.created_at,
  }
  if (row.title !== null) revision.title = row.title
  const repos = parseRepos(row.repos)
  if (repos) revision.repos = repos
  return revision
}

export interface SessionRow {
  id: string
  actor: string
  vendor: string | null
  host: string | null
  project_ref: string | null
  title: string
  state: string
  source: string
  started_at: string
  last_seen_at: string
  ended_at: string | null
  summary: string | null
  paused_until: string | null
  pause_reason: string | null
  worktree_id: string | null
  remote_session_id: string | null
}

export function sessionFromRow(row: SessionRow): Session {
  return {
    id: row.id,
    actor: row.actor as Actor,
    vendor: row.vendor,
    host: row.host,
    project_ref: row.project_ref,
    title: row.title,
    state: row.state as Session['state'],
    source: row.source as Session['source'],
    started_at: row.started_at,
    last_seen_at: row.last_seen_at,
    ended_at: row.ended_at,
    summary: row.summary,
    paused_until: row.paused_until ?? null,
    pause_reason: row.pause_reason ?? null,
    worktree_id: row.worktree_id ?? null,
    remote_session_id: row.remote_session_id ?? null,
  }
}

export interface SessionEventRow {
  id: string
  session_id: string
  at: string
  kind: string
  message: string
}

export function sessionEventFromRow(row: SessionEventRow): SessionEvent {
  return { id: row.id, session_id: row.session_id, at: row.at, kind: row.kind as SessionEvent['kind'], message: row.message }
}

/** repos は空なら省略する（title と同じ）。repos を持たないノードの出力と版の比較を 0007 の前と変えないため。 */
function parseRepos(json: string | undefined): string[] | undefined {
  const repos = json ? (JSON.parse(json) as string[]) : []
  return repos.length > 0 ? repos : undefined
}

/** LIKE の特殊文字を ESCAPE '\' 付きで無害にする。利用者の `%` や `_` が全件一致にならないように。 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

export function changes(result: { changes: number | bigint }): number {
  return Number(result.changes)
}
