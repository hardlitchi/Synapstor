import type { Actor, PurgeBlocker, PurgeRecord } from '@synapstor/shared'
import type { PurgeRepository, PurgeWrite } from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface PurgeRow {
  seq: number
  node_id: string
  path: string
  title: string | null
  kind: string
  status_before: 'deprecated' | 'archived'
  revisions: number
  purged_by: string
  reason: string
  purged_at: string
}

function recordFromRow(row: PurgeRow): PurgeRecord {
  return {
    seq: Number(row.seq),
    node_id: row.node_id,
    path: row.path,
    ...(row.title !== null ? { title: row.title } : {}),
    kind: row.kind,
    status_before: row.status_before,
    revisions: Number(row.revisions),
    purged_by: row.purged_by as Actor,
    reason: row.reason,
    purged_at: row.purged_at,
  }
}

/**
 * 完全に消す（0020_purge.sql、decisions §35）。
 *
 * 消すのは「このノードの行と、このノードを指す行」だけで、順番は FK に合わせる（即時の FK は文ごとに見られる）:
 * reviews → import_origins → change_log → 索引（relations・node_tags・link_targets・node_files・node_repos・
 * node_embeddings・similarity_dismissals・node_pins・node_reads）→ task_leases → revisions → nodes。
 * revisions.node_id と nodes.head_revision_id は遅延の FK なので、revisions を先に消しても commit まで見られない。
 *
 * ほかのノードの版の本文に残る文字（リンクのパスなど）は消さない・消せない（版は追記のみ）。
 * 消す前に「生きたノードが指していないか」を確かめるのは呼び手（core の purgeNode）で、ここでは blockers を返すだけ。
 */
export class SqlitePurgeRepository implements PurgeRepository {
  constructor(private readonly sql: StatementCache) {}

  blockers(nodeId: string, path: string): PurgeBlocker[] {
    const blockers: PurgeBlocker[] = []
    // 関係（depends_on・supersedes・refs）で指している生きたノード。消すと相手の関係が宙に浮く
    const related = this.sql
      .get(
        `SELECT DISTINCT n.id, n.path, r.type FROM relations r JOIN nodes n ON n.id = r.src_node_id
         WHERE r.dst_node_id = ? AND r.src_node_id <> ? AND n.status <> 'archived' ORDER BY n.path LIMIT 50`,
      )
      .all(nodeId, nodeId) as Array<{ id: string; path: string; type: string }>
    for (const row of related) {
      // link は本文のリンクから拾った関係。下の link_targets と同じ相手なので、ここで 1 度だけ数える
      if (blockers.some((b) => b.node_id === row.id)) continue
      blockers.push(
        row.type === 'link'
          ? { kind: 'link', node_id: row.id, path: row.path, message: `${row.path} の本文がリンクしています` }
          : { kind: 'relation', node_id: row.id, path: row.path, message: `${row.path} が ${row.type} で指しています` },
      )
    }
    // 本文のリンクで指している生きたノード。同じパスに別の生きたノードがあれば、リンクはそちらを指すので数えない
    const liveAtPath = this.sql.get(`SELECT 1 FROM nodes WHERE path = ? AND status <> 'archived' AND id <> ?`).get(path, nodeId)
    if (!liveAtPath) {
      const linked = this.sql
        .get(
          `SELECT DISTINCT n.id, n.path FROM link_targets l JOIN nodes n ON n.id = l.src_node_id
           WHERE l.target_path = ? AND l.src_node_id <> ? AND n.status <> 'archived' ORDER BY n.path LIMIT 50`,
        )
        .all(path, nodeId) as Array<{ id: string; path: string }>
      for (const row of linked) {
        if (blockers.some((b) => b.node_id === row.id)) continue
        blockers.push({ kind: 'link', node_id: row.id, path: row.path, message: `${row.path} の本文がリンクしています` })
      }
    }
    // セッションの記録が project として指している。セッションの履歴を書き換えないため、NULL にせず断る
    const sessions = this.sql.get(`SELECT count(*) AS n FROM sessions WHERE project_ref = ?`).get(nodeId) as { n: number }
    if (Number(sessions.n) > 0) {
      blockers.push({ kind: 'session', message: `セッションの記録 ${Number(sessions.n)} 件がこのノードを project として指しています` })
    }
    return blockers
  }

  counts(nodeId: string): { revisions: number; proposals: number; attachments: number } {
    const row = this.sql
      .get(
        `SELECT
           (SELECT count(*) FROM revisions WHERE node_id = ?) AS revisions,
           (SELECT count(*) FROM revisions WHERE node_id = ? AND state = 'proposed') AS proposals,
           (SELECT count(*) FROM node_files WHERE node_id = ?) AS attachments`,
      )
      .get(nodeId, nodeId, nodeId) as { revisions: number; proposals: number; attachments: number }
    return { revisions: Number(row.revisions), proposals: Number(row.proposals), attachments: Number(row.attachments) }
  }

  purge(write: PurgeWrite): PurgeRecord {
    const id = write.node_id
    const inserted = this.sql
      .get(
        `INSERT INTO purge_log (node_id, path, title, kind, status_before, revisions, purged_by, reason, purged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(id, write.path, write.title ?? null, write.kind, write.status_before, write.revisions, write.purged_by, write.reason, write.purged_at) as PurgeRow
    this.sql.get('INSERT INTO purge_permits (node_id, log_seq) VALUES (?, ?)').run(id, inserted.seq)

    const revisionsOf = 'SELECT id FROM revisions WHERE node_id = ?'
    this.sql.get(`DELETE FROM reviews WHERE revision_id IN (${revisionsOf}) OR result_revision_id IN (${revisionsOf})`).run(id, id)
    this.sql.get('DELETE FROM import_origins WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM change_log WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM relations WHERE src_node_id = ? OR dst_node_id = ?').run(id, id)
    this.sql.get('DELETE FROM node_tags WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM link_targets WHERE src_node_id = ?').run(id)
    this.sql.get('DELETE FROM node_files WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM node_repos WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM node_embeddings WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM similarity_dismissals WHERE a_id = ? OR b_id = ?').run(id, id)
    this.sql.get('DELETE FROM node_pins WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM node_reads WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM task_leases WHERE node_id = ?').run(id)
    this.sql.get('DELETE FROM revisions WHERE node_id = ?').run(id)
    const removed = changes(this.sql.get('DELETE FROM nodes WHERE id = ?').run(id))
    if (removed !== 1) throw new Error(`ノード ${id} を消せませんでした`)

    // 許可を残すと、そのノード id で後から別の経路でも消せてしまう。外したことも確かめる
    this.sql.get('DELETE FROM purge_permits WHERE node_id = ?').run(id)
    const left = this.sql.get('SELECT count(*) AS n FROM purge_permits').get() as { n: number }
    if (Number(left.n) !== 0) throw new Error('purge_permits が残っています')
    return recordFromRow(inserted)
  }

  list(options: { limit: number; before?: number }): { items: PurgeRecord[]; next_before: number | null } {
    const rows = this.sql
      .get(`SELECT * FROM purge_log WHERE seq < ? ORDER BY seq DESC LIMIT ?`)
      .all(options.before ?? Number.MAX_SAFE_INTEGER, options.limit + 1) as PurgeRow[]
    const page = rows.slice(0, options.limit).map(recordFromRow)
    return { items: page, next_before: rows.length > options.limit ? page[page.length - 1]!.seq : null }
  }

  findLastByPath(path: string): PurgeRecord | null {
    const row = this.sql.get(`SELECT * FROM purge_log WHERE path = ? ORDER BY seq DESC LIMIT 1`).get(path) as PurgeRow | undefined
    return row ? recordFromRow(row) : null
  }

  listSince(seq: number, limit: number): PurgeRecord[] {
    const rows = this.sql.get(`SELECT * FROM purge_log WHERE seq > ? ORDER BY seq LIMIT ?`).all(seq, limit) as PurgeRow[]
    return rows.map(recordFromRow)
  }
}
