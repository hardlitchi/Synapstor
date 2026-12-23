import type { ActivityAction, Actor, ChangeEntry, ChangeKind, NodeStatus, RevisionState } from '@synapstor/shared'
import type {
  ActivityListOptions,
  ActivityRow,
  ChangeLogRepository,
  ChangeLogWrite,
  IdempotencyRecord,
  IdempotencyRepository,
} from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface ChangeRow {
  seq: number
  at: string
  kind: string
  node_id: string
  path: string
  actor: string
  revision_id: string | null
}

/** change_log（outbox）。SSE とミラーが seq を覚えて続きから読む。 */
export class SqliteChangeLogRepository implements ChangeLogRepository {
  constructor(private readonly sql: StatementCache) {}

  append(entry: ChangeLogWrite): number {
    const result = this.sql
      .get('INSERT INTO change_log (at, kind, node_id, revision_id, path, actor, payload) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        entry.at,
        entry.kind,
        entry.node_id,
        entry.revision_id,
        entry.path,
        entry.actor,
        entry.payload === undefined ? null : JSON.stringify(entry.payload),
      )
    return Number(result.lastInsertRowid)
  }

  listSince(seq: number, limit: number): ChangeEntry[] {
    const rows = this.sql
      .get('SELECT seq, at, kind, node_id, path, actor, revision_id FROM change_log WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(seq, limit) as ChangeRow[]
    return rows.map(entryFromRow)
  }

  listRecent(limit: number): ChangeEntry[] {
    const rows = this.sql
      .get('SELECT seq, at, kind, node_id, path, actor, revision_id FROM change_log ORDER BY seq DESC LIMIT ?')
      .all(limit) as ChangeRow[]
    return rows.map(entryFromRow)
  }

  listActivity(options: ActivityListOptions): { items: ActivityRow[]; next_seq: number | null } {
    if (options.actions.length === 0) return { items: [], next_seq: null }
    const marks = options.actions.map(() => '?').join(', ')
    const params: unknown[] = [...options.actions]
    let where = `action IN (${marks})`
    if (options.member) {
      where += ' AND (owner = ? OR (owner IS NULL AND actor IN (SELECT value FROM json_each(?))))'
      params.push(options.member.actor, JSON.stringify(options.member.agents))
    }
    let sql: string
    if (options.view === 'node') {
      // ノードごとに条件に合う最新の 1 件。集約したうえでの続き読みはしない（ActivityListOptions の注記）
      sql = `${ACTIVITY_CTE}, picked AS (SELECT node_id, MAX(seq) AS seq FROM a WHERE ${where} GROUP BY node_id)
        SELECT a.* FROM picked JOIN a ON a.seq = picked.seq ORDER BY a.seq DESC LIMIT ?`
      params.push(options.limit)
    } else {
      sql = `${ACTIVITY_CTE} SELECT * FROM a WHERE ${where}${options.beforeSeq !== undefined ? ' AND seq < ?' : ''}
        ORDER BY seq DESC LIMIT ?`
      if (options.beforeSeq !== undefined) params.push(options.beforeSeq)
      params.push(options.limit + 1)
    }
    const rows = this.sql.get(sql).all(...params) as ActivityDbRow[]
    const more = options.view === 'all' && rows.length > options.limit
    const items = rows.slice(0, options.limit).map(activityFromRow)
    return { items, next_seq: more ? items[items.length - 1]!.seq : null }
  }

  findLastMoveFrom(path: string): { node_id: string; at: string; actor: string } | null {
    // 索引 change_log_moved_from（0018）の部分条件と式に合わせる。承認された移動（approved）も payload に from_path を持つ
    const row = this.sql
      .get(
        `SELECT node_id, at, actor FROM change_log
         WHERE kind IN ('moved', 'approved') AND payload IS NOT NULL AND json_extract(payload, '$.from_path') = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(path) as { node_id: string; at: string; actor: string } | undefined
    return row ?? null
  }

  latestSeq(): number {
    const row = this.sql.get('SELECT COALESCE(MAX(seq), 0) AS seq FROM change_log').get() as { seq: number }
    return Number(row.seq)
  }
}

function entryFromRow(row: ChangeRow): ChangeEntry {
  return {
    seq: Number(row.seq),
    at: row.at,
    kind: row.kind as ChangeKind,
    node_id: row.node_id,
    path: row.path,
    actor: row.actor as Actor,
    revision_id: row.revision_id,
  }
}

/**
 * 操作の呼びわけを導く。判定は版の status と親の版の status の比較を正にする（listArchiveLog と同じ考え方）。
 * payload は書き手によって欄が揃っていない（直接の引退は {rev} だけ）ので、lease の印だけを見る。
 * lease は updated の行に限る: created の行にも claim=true の作成で lease が載るが、それは作成として出したい。
 * owner は操作した人（エージェントならその持ち主）。版の sponsor は版の作者の持ち主なので、作者と操作者が違う行
 * （承認・却下）では使わない。エージェントで持ち主の記録が無ければ NULL にし、呼ぶ側が今の接続から補う。
 * 承認（approved）は自動マージ（payload.merged）も含めて承認として出し、中身は node の今の状態で見せる。
 */
const ACTIVITY_CTE = `WITH a AS (
  SELECT c.seq, c.at, c.actor, c.path, c.payload,
    CASE
      WHEN c.kind = 'updated' AND json_extract(c.payload, '$.lease') IS NOT NULL THEN 'lease'
      WHEN c.kind = 'updated' AND p.status = 'archived' AND r.status <> 'archived' THEN 'restored'
      WHEN c.kind = 'updated' AND r.status = 'deprecated' AND COALESCE(p.status, '') <> 'deprecated' THEN 'retired'
      ELSE c.kind
    END AS action,
    CASE
      WHEN c.actor LIKE 'human:%' THEN c.actor
      WHEN r.author = c.actor THEN r.sponsor
    END AS owner,
    r.id AS r_id, r.rev AS r_rev, r.state AS r_state, r.title AS r_title, r.tldr AS r_tldr, r.message AS r_message,
    r.author AS r_author, r.sponsor AS r_sponsor,
    c.node_id, n.path AS n_path, n.kind AS n_kind, n.title AS n_title, n.tldr AS n_tldr, n.rev AS n_rev, n.status AS n_status
  FROM change_log c
  JOIN nodes n ON n.id = c.node_id
  LEFT JOIN revisions r ON r.id = c.revision_id
  LEFT JOIN revisions p ON p.id = r.parent_revision_id
)`

interface ActivityDbRow {
  seq: number
  at: string
  actor: string
  path: string
  payload: string | null
  action: string
  r_id: string | null
  r_rev: number | null
  r_state: string | null
  r_title: string | null
  r_tldr: string | null
  r_message: string | null
  r_author: string | null
  r_sponsor: string | null
  node_id: string
  n_path: string
  n_kind: string
  n_title: string | null
  n_tldr: string
  n_rev: number
  n_status: string
}

function activityFromRow(row: ActivityDbRow): ActivityRow {
  return {
    seq: Number(row.seq),
    at: row.at,
    action: row.action as ActivityAction,
    actor: row.actor as Actor,
    path: row.path,
    payload: row.payload ? (JSON.parse(row.payload) as Record<string, unknown>) : null,
    revision:
      row.r_id === null
        ? null
        : {
            id: row.r_id,
            rev: Number(row.r_rev),
            state: row.r_state as RevisionState,
            title: row.r_title,
            tldr: row.r_tldr ?? '',
            message: row.r_message,
            author: row.r_author as Actor,
            sponsor: (row.r_sponsor ?? null) as Actor | null,
          },
    node: {
      id: row.node_id,
      path: row.n_path,
      kind: row.n_kind,
      title: row.n_title,
      tldr: row.n_tldr,
      rev: Number(row.n_rev),
      status: row.n_status as NodeStatus,
    },
  }
}

interface IdempotencyRow {
  actor: string
  key: string
  tool: string
  request_sha256: string
  response: string
  created_at: string
}

/** 同じ key の再送に最初の応答を返すための保存場所。版ではないので期限で消してよい。 */
export class SqliteIdempotencyRepository implements IdempotencyRepository {
  constructor(private readonly sql: StatementCache) {}

  find(actor: Actor, key: string): IdempotencyRecord | null {
    const row = this.sql.get('SELECT * FROM idempotency_keys WHERE actor = ? AND key = ?').get(actor, key) as
      | IdempotencyRow
      | undefined
    if (!row) return null
    return { ...row, actor: row.actor as Actor, response: JSON.parse(row.response) as unknown }
  }

  save(record: IdempotencyRecord): void {
    this.sql
      .get(
        `INSERT INTO idempotency_keys (actor, key, tool, request_sha256, response, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(record.actor, record.key, record.tool, record.request_sha256, JSON.stringify(record.response), record.created_at)
  }

  purgeOlderThan(at: string): number {
    return changes(this.sql.get('DELETE FROM idempotency_keys WHERE created_at < ?').run(at))
  }
}
