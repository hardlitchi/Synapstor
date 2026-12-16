import type { ImportOriginRecord, ImportOriginRepository } from '../repositories.js'
import type { StatementCache } from './rows.js'

/**
 * 取り込みの出所（0010_import_origins.sql、0011 で origin_tags）。INSERT と SELECT だけ。
 * 「最新」は imported_at と id（ULID は時刻順）で決める。同じ時刻に 2 行入っても順が揺れないように。
 */
export class SqliteImportOriginRepository implements ImportOriginRepository {
  constructor(private readonly sql: StatementCache) {}

  insert(r: ImportOriginRecord): void {
    this.sql
      .get(
        `INSERT INTO import_origins (id, node_id, revision_id, origin_id, origin_rev, origin_path, source_name, exported_by, upload_sha256, imported_by, imported_at, origin_tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id, r.node_id, r.revision_id, r.origin_id, r.origin_rev, r.origin_path, r.source_name, r.exported_by, r.upload_sha256, r.imported_by, r.imported_at,
        r.origin_tags === null ? null : JSON.stringify(r.origin_tags),
      )
  }

  listByOrigin(originId: string, limit: number): ImportOriginRecord[] {
    const rows = this.sql
      .get('SELECT * FROM import_origins WHERE origin_id = ? ORDER BY imported_at DESC, id DESC LIMIT ?')
      .all(originId, limit) as ImportOriginRow[]
    return rows.map(fromRow)
  }

  listBySender(exportedBy: string, limit: number): ImportOriginRecord[] {
    const rows = this.sql
      .get('SELECT * FROM import_origins WHERE exported_by = ? ORDER BY imported_at DESC, id DESC LIMIT ?')
      .all(exportedBy, limit) as ImportOriginRow[]
    return rows.map(fromRow)
  }

  latestForNode(nodeId: string): ImportOriginRecord | null {
    const row = this.sql
      .get('SELECT * FROM import_origins WHERE node_id = ? ORDER BY imported_at DESC, id DESC LIMIT 1')
      .get(nodeId) as ImportOriginRow | undefined
    return row ? fromRow(row) : null
  }

  isImported(nodeId: string): boolean {
    return this.sql.get('SELECT 1 AS hit FROM import_origins WHERE node_id = ? LIMIT 1').get(nodeId) !== undefined
  }
}

type ImportOriginRow = Omit<ImportOriginRecord, 'origin_tags'> & { origin_tags: string | null }

function fromRow(row: ImportOriginRow): ImportOriginRecord {
  return { ...row, origin_tags: row.origin_tags === null ? null : (JSON.parse(row.origin_tags) as string[]) }
}
