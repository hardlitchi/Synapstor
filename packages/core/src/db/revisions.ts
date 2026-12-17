import type { Actor, Revision, RevisionState, RevisionSummary } from '@synapstor/shared'
import type { ListProposalsOptions, ListRevisionsOptions, Page, ReviewWrite, RevisionRepository } from '../repositories.js'
import { decodeCursor, encodeCursor, queryHash } from '../util/cursor.js'
import { changes, revisionFromRow, type RevisionRow, type StatementCache } from './rows.js'

/** 一覧では本文を読まない。長い本文を数十件ぶん運ぶと、それだけで受信箱の表示が重くなるため。 */
const SUMMARY_COLUMNS = `id, node_id, rev, parent_revision_id, state, path, kind, title, tldr, tags, status, relations,
  protected, '' AS body, author, sponsor, source, message, idempotency_key, created_at`

/** revisions は追記のみ。UPDATE は提案の state 遷移だけで、それもトリガが二重に守る。 */
export class SqliteRevisionRepository implements RevisionRepository {
  constructor(private readonly sql: StatementCache) {}

  nextRev(nodeId: string): number {
    const row = this.sql.get('SELECT COALESCE(MAX(rev), 0) + 1 AS next FROM revisions WHERE node_id = ?').get(nodeId) as {
      next: number
    }
    return Number(row.next)
  }

  insert(revision: Revision): void {
    this.sql
      .get(
        `INSERT INTO revisions (id, node_id, rev, parent_revision_id, state, path, kind, title, tldr, tags, status,
                                relations, protected, body, author, sponsor, source, message, idempotency_key, created_at, repos)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revision.id,
        revision.node_id,
        revision.rev,
        revision.parent_revision_id,
        revision.state,
        revision.path,
        revision.kind,
        revision.title ?? null,
        revision.tldr,
        JSON.stringify(revision.tags),
        revision.status,
        JSON.stringify(revision.relations),
        revision.protected ? 1 : 0,
        revision.body,
        revision.author,
        revision.sponsor ?? null,
        revision.source,
        revision.message,
        revision.idempotency_key,
        revision.created_at,
        JSON.stringify(revision.repos ?? []),
      )
  }

  findById(id: string): Revision | null {
    const row = this.sql.get('SELECT * FROM revisions WHERE id = ?').get(id) as RevisionRow | undefined
    return row ? revisionFromRow(row) : null
  }

  findByRev(nodeId: string, rev: number): Revision | null {
    const row = this.sql.get('SELECT * FROM revisions WHERE node_id = ? AND rev = ?').get(nodeId, rev) as RevisionRow | undefined
    return row ? revisionFromRow(row) : null
  }

  list(nodeId: string, options: ListRevisionsOptions): { items: RevisionSummary[]; next_before_rev: number | null } {
    const where = ['node_id = ?']
    const params: unknown[] = [nodeId]
    if (options.state) {
      where.push('state = ?')
      params.push(options.state)
    }
    if (options.beforeRev !== undefined) {
      where.push('rev < ?')
      params.push(options.beforeRev)
    }
    // 1 件多く読んで、次のページがあるかを COUNT せずに知る
    const rows = this.sql
      .get(`SELECT ${SUMMARY_COLUMNS} FROM revisions WHERE ${where.join(' AND ')} ORDER BY rev DESC LIMIT ?`)
      .all(...params, options.limit + 1) as RevisionRow[]
    const page = rows.slice(0, options.limit).map(summaryFromRow)
    const more = rows.length > options.limit
    return { items: page, next_before_rev: more ? page[page.length - 1]!.rev : null }
  }

  listProposals(options: ListProposalsOptions): Page<RevisionSummary> {
    const state = options.state ?? 'proposed'
    const filter = { state, node: options.nodeId ?? null, author: options.author ?? null }
    const hash = queryHash(filter)
    const where = ['state = ?']
    const params: unknown[] = [state]
    if (state !== 'proposed') {
      // 直接の書き込みも applied の版になるため、state だけで引くと「承認済み」が普段の編集で埋まり、
      // 移行のように書き込みが続くと承認した提案が上限の外へ押し出されて見えなくなる。
      // 人の判断を経た版（reviews がある版）だけを提案として扱う
      where.push('EXISTS (SELECT 1 FROM reviews WHERE reviews.revision_id = revisions.id)')
    }
    if (options.nodeId) {
      where.push('node_id = ?')
      params.push(options.nodeId)
    }
    if (options.author) {
      where.push('author = ?')
      params.push(options.author)
    }
    if (options.cursor) {
      // ULID は時刻順なので、id のキーセットで「新しい順」を安定して続きから読める
      where.push('id < ?')
      params.push(String(decodeCursor(options.cursor, hash)))
    }
    const rows = this.sql
      .get(`SELECT ${SUMMARY_COLUMNS} FROM revisions WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...params, options.limit + 1) as RevisionRow[]
    const items = rows.slice(0, options.limit).map(summaryFromRow)
    const more = rows.length > options.limit
    return { items, next_cursor: more ? encodeCursor({ h: hash, p: items[items.length - 1]!.id }) : null }
  }

  listArchiveLog(options: { limit: number; cursor?: string }): Page<{ action: 'archived' | 'restored'; revision: RevisionSummary }> {
    const hash = queryHash({ archive_log: true })
    const where = [
      `r.state = 'applied'`,
      // 保管済みは読み取り専用なので、保管済みの版を親に持つ反映済みの版は復元しかない
      `(r.status = 'archived' OR p.status = 'archived')`,
    ]
    const params: unknown[] = []
    if (options.cursor) {
      // ULID は時刻順なので、id のキーセットで新しい順を安定して続きから読める（listProposals と同じ）
      where.push('r.id < ?')
      params.push(String(decodeCursor(options.cursor, hash)))
    }
    const columns = SUMMARY_COLUMNS.split(',')
      .map((column) => column.trim())
      .map((column) => (column.startsWith("''") ? column : `r.${column}`))
      .join(', ')
    const rows = this.sql
      .get(
        `SELECT ${columns} FROM revisions r LEFT JOIN revisions p ON p.id = r.parent_revision_id
         WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT ?`,
      )
      .all(...params, options.limit + 1) as RevisionRow[]
    const items = rows.slice(0, options.limit).map((row) => {
      const revision = summaryFromRow(row)
      return { action: revision.status === 'archived' ? ('archived' as const) : ('restored' as const), revision }
    })
    const more = rows.length > options.limit
    return { items, next_cursor: more ? encodeCursor({ h: hash, p: items[items.length - 1]!.revision.id }) : null }
  }

  countPendingByNode(): Array<{ node_id: string; count: number }> {
    const rows = this.sql.get(`SELECT node_id, COUNT(*) AS n FROM revisions WHERE state = 'proposed' GROUP BY node_id`).all() as Array<{ node_id: string; n: number }>
    return rows.map((row) => ({ node_id: row.node_id, count: Number(row.n) }))
  }

  countPending(filter: { author?: Actor; nodeId?: string }): number {
    const where = [`state = 'proposed'`]
    const params: unknown[] = []
    if (filter.author) {
      where.push('author = ?')
      params.push(filter.author)
    }
    if (filter.nodeId) {
      where.push('node_id = ?')
      params.push(filter.nodeId)
    }
    const row = this.sql.get(`SELECT COUNT(*) AS n FROM revisions WHERE ${where.join(' AND ')}`).get(...params) as { n: number }
    return Number(row.n)
  }

  transitionFromProposed(id: string, to: Extract<RevisionState, 'applied' | 'rejected' | 'conflicted' | 'merged'>): boolean {
    const result = this.sql.get(`UPDATE revisions SET state = ? WHERE id = ? AND state = 'proposed'`).run(to, id)
    return changes(result) === 1
  }

  hasReview(revisionId: string): boolean {
    // 自動マージの版 M は提案そのものではないので revision_id では引けない。人が承認して積んだ版として
    // result_revision_id でも引く（引退の判定で、人の判断を経た版として数えるため。decisions §28, §33）
    return (
      this.sql
        .get(`SELECT 1 FROM reviews WHERE revision_id = ? OR (result_revision_id = ? AND outcome = 'merged') LIMIT 1`)
        .get(revisionId, revisionId) !== undefined
    )
  }

  hasDirectReview(revisionId: string): boolean {
    return this.sql.get(`SELECT 1 FROM reviews WHERE revision_id = ? LIMIT 1`).get(revisionId) !== undefined
  }

  isMergeResult(revisionId: string): boolean {
    return this.sql.get(`SELECT 1 FROM reviews WHERE result_revision_id = ? AND outcome = 'merged' LIMIT 1`).get(revisionId) !== undefined
  }

  mergedResultOf(proposalId: string): string | null {
    const row = this.sql
      .get(`SELECT result_revision_id FROM reviews WHERE revision_id = ? AND outcome = 'merged' LIMIT 1`)
      .get(proposalId) as { result_revision_id: string | null } | undefined
    return row?.result_revision_id ?? null
  }

  recordReview(review: ReviewWrite): void {
    this.sql
      .get(
        `INSERT INTO reviews (id, revision_id, decision, outcome, reviewer, comment, created_at, result_revision_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        review.id,
        review.revision_id,
        review.decision,
        review.outcome,
        review.reviewer,
        review.comment,
        review.created_at,
        review.result_revision_id ?? null,
      )
  }
}

function summaryFromRow(row: RevisionRow): RevisionSummary {
  const { body: _body, ...summary } = revisionFromRow(row)
  return summary
}
