import type { FileKind, FilePurgeRecord, FileRecord, FileStatus } from '@synapstor/shared'
import type { FileRepository } from '../repositories.js'
import { changes, type StatementCache } from './rows.js'

interface FileRow {
  id: string
  sha256: string
  size: number
  mime: string
  kind: FileKind
  name: string
  width: number | null
  height: number | null
  metadata_kept: number
  created_by: string
  created_at: string
  status: FileStatus
}

/**
 * 添付の行（0008_files.sql）。DELETE は書かない（トリガも止める）。
 * 合計の大きさは「実体の数」で数える。同じ中身を 2 回上げても /data の使用量は 1 つ分なので、
 * 行ごとに足すと、上限に達していないのに受けられなくなる。
 */
export class SqliteFileRepository implements FileRepository {
  constructor(private readonly sql: StatementCache) {}

  insert(f: FileRecord): void {
    this.sql
      .get(
        `INSERT INTO files (id, sha256, size, mime, kind, name, width, height, metadata_kept, created_by, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(f.id, f.sha256, f.size, f.mime, f.kind, f.name, f.width, f.height, f.metadata_kept ? 1 : 0, f.created_by, f.created_at, f.status)
  }

  findById(id: string): FileRecord | null {
    const row = this.sql.get('SELECT * FROM files WHERE id = ?').get(id) as FileRow | undefined
    return row ? fromRow(row) : null
  }

  findByIds(ids: string[]): FileRecord[] {
    if (ids.length === 0) return []
    // json_each で 1 文にする（件数ごとに ? を並べた SQL を作ると、文のキャッシュが件数の数だけ増えるため）
    const rows = this.sql
      .get('SELECT f.* FROM files f JOIN json_each(?) j ON j.value = f.id ORDER BY f.id')
      .all(JSON.stringify(ids)) as FileRow[]
    return rows.map(fromRow)
  }

  findBySha(sha256: string): FileRecord[] {
    return (this.sql.get('SELECT * FROM files WHERE sha256 = ? ORDER BY id').all(sha256) as FileRow[]).map(fromRow)
  }

  setStatus(id: string, status: FileStatus, at: string): boolean {
    const result = this.sql.get('UPDATE files SET status = ?, status_changed_at = ? WHERE id = ? AND status <> ?').run(status, at, id, status)
    return changes(result) > 0
  }

  countLiveBySha(sha256: string): number {
    const row = this.sql.get("SELECT count(*) AS n FROM files WHERE sha256 = ? AND status <> 'purged'").get(sha256) as { n: number }
    return row.n
  }

  storedBytes(): number {
    const row = this.sql
      .get("SELECT coalesce(sum(size), 0) AS n FROM (SELECT sha256, max(size) AS size FROM files WHERE status <> 'purged' GROUP BY sha256)")
      .get() as { n: number }
    return row.n
  }

  bytesBy(actor: string): number {
    const row = this.sql.get("SELECT coalesce(sum(size), 0) AS n FROM files WHERE created_by = ? AND status <> 'purged'").get(actor) as { n: number }
    return row.n
  }

  listForNode(nodeId: string): FileRecord[] {
    const rows = this.sql
      .get('SELECT f.* FROM node_files nf JOIN files f ON f.id = nf.file_id WHERE nf.node_id = ? ORDER BY f.id')
      .all(nodeId) as FileRow[]
    return rows.map(fromRow)
  }

  nodesUsing(fileId: string, limit: number): Array<{ node_id: string; path: string }> {
    return this.sql
      .get('SELECT n.id AS node_id, n.path FROM node_files nf JOIN nodes n ON n.id = nf.node_id WHERE nf.file_id = ? ORDER BY n.path LIMIT ?')
      .all(fileId, limit) as Array<{ node_id: string; path: string }>
  }

  replaceNodeFiles(nodeId: string, fileIds: string[]): void {
    this.sql.get('DELETE FROM node_files WHERE node_id = ?').run(nodeId)
    const insert = this.sql.get('INSERT OR IGNORE INTO node_files (node_id, file_id) VALUES (?, ?)')
    for (const id of fileIds) insert.run(nodeId, id)
  }

  listUnreferenced(limit: number, options: { includeArchived?: boolean } = {}): FileRecord[] {
    const rows = this.sql
      .get(
        `SELECT f.* FROM files f
         WHERE (f.status = 'active' OR (? = 1 AND f.status = 'archived'))
           AND NOT EXISTS (SELECT 1 FROM node_files nf WHERE nf.file_id = f.id)
         ORDER BY f.id DESC LIMIT ?`,
      )
      .all(options.includeArchived ? 1 : 0, limit) as FileRow[]
    return rows.map(fromRow)
  }

  referencesInBodies(id: string, limit: number): ReturnType<FileRepository['referencesInBodies']> {
    // id は ULID（呼び手が確かめる）なので、部分一致で取り違える相手はいない。instr は索引を使わず版を全部なめるが、
    // オーナーが 1 件ずつ押す操作なので、FTS の索引を足すほどではない
    const needle = `/files/${id}`
    const heads = this.sql
      .get(
        `SELECT n.id AS node_id, n.path, n.status FROM nodes n JOIN revisions r ON r.id = n.head_revision_id
         WHERE instr(r.body, ?) > 0 ORDER BY n.path LIMIT ?`,
      )
      .all(needle, limit) as Array<{ node_id: string; path: string; status: string }>
    const proposals = this.sql
      .get(
        `SELECT r.node_id, r.path, r.id AS revision_id FROM revisions r
         WHERE r.state = 'proposed' AND instr(r.body, ?) > 0 ORDER BY r.id LIMIT ?`,
      )
      .all(needle, limit) as Array<{ node_id: string; path: string; revision_id: string }>
    const old = this.sql
      .get(
        `SELECT count(*) AS n FROM revisions r
         WHERE r.state <> 'proposed' AND instr(r.body, ?) > 0
           AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.head_revision_id = r.id)`,
      )
      .get(needle) as { n: number }
    return { heads, proposals, oldRevisions: old.n }
  }

  logPurge(record: Omit<FilePurgeRecord, 'seq'>): FilePurgeRecord {
    const result = this.sql
      .get(
        `INSERT INTO file_purge_log (file_id, name, sha256, size, kind, created_by, removed_content, purged_by, reason, purged_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(record.file_id, record.name, record.sha256, record.size, record.kind, record.created_by, record.removed_content ? 1 : 0, record.purged_by, record.reason, record.purged_at)
    return { ...record, seq: Number(result.lastInsertRowid) }
  }
}

function fromRow(row: FileRow): FileRecord {
  return {
    id: row.id,
    sha256: row.sha256,
    size: row.size,
    mime: row.mime,
    kind: row.kind,
    name: row.name,
    width: row.width,
    height: row.height,
    metadata_kept: row.metadata_kept === 1,
    created_by: row.created_by,
    created_at: row.created_at,
    status: row.status,
  }
}
