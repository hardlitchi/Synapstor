import type { EmbeddingRepository, EmbeddingRow } from '../repositories.js'
import type { StatementCache } from './rows.js'

/**
 * 内容の近さの索引（0012_embeddings、decisions §27）。
 *
 * node_embeddings は head から導く派生の索引なので DELETE してよい（保管したノードの行・別のモデルの行を消す）。
 * similarity_dismissals は人の判断の記録で、作り直しの対象にしない。
 */
export class SqliteEmbeddingRepository implements EmbeddingRepository {
  constructor(private readonly sql: StatementCache) {}

  loadVectors(model: string): EmbeddingRow[] {
    const rows = this.sql
      .get(
        `SELECT e.node_id, e.model, e.dims, e.content_hash, e.vector, e.updated_at
         FROM node_embeddings e JOIN nodes n ON n.id = e.node_id AND n.status <> 'archived'
         WHERE e.model = ?`,
      )
      .all(model) as Array<{ node_id: string; model: string; dims: number; content_hash: string; vector: Uint8Array; updated_at: string }>
    return rows.map((row) => ({
      node_id: row.node_id,
      model: row.model,
      dims: Number(row.dims),
      content_hash: row.content_hash,
      vector: toFloat32(row.vector, Number(row.dims)),
      updated_at: row.updated_at,
    }))
  }

  upsertVector(row: EmbeddingRow): void {
    const bytes = new Uint8Array(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength)
    this.sql
      .get(
        `INSERT INTO node_embeddings (node_id, model, dims, content_hash, vector, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (node_id) DO UPDATE SET model = excluded.model, dims = excluded.dims, content_hash = excluded.content_hash,
           vector = excluded.vector, updated_at = excluded.updated_at`,
      )
      .run(row.node_id, row.model, row.dims, row.content_hash, bytes, row.updated_at)
  }

  deleteVector(nodeId: string): void {
    this.sql.get(`DELETE FROM node_embeddings WHERE node_id = ?`).run(nodeId)
  }

  purgeStale(model: string): number {
    // 保管したノードの行と、今のモデルでない行。どちらも二度と読まれないが、ベクトルは本文と同じ機密度なので残さない
    const result = this.sql
      .get(`DELETE FROM node_embeddings WHERE model <> ? OR node_id IN (SELECT id FROM nodes WHERE status = 'archived')`)
      .run(model)
    return Number(result.changes)
  }

  listDismissals(): Array<{ a_id: string; b_id: string }> {
    return this.sql.get(`SELECT a_id, b_id FROM similarity_dismissals`).all() as Array<{ a_id: string; b_id: string }>
  }

  addDismissal(aId: string, bId: string, actor: string, at: string): void {
    this.sql
      .get(`INSERT INTO similarity_dismissals (a_id, b_id, actor, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (a_id, b_id) DO NOTHING`)
      .run(aId, bId, actor, at)
  }

  removeDismissal(aId: string, bId: string): void {
    this.sql.get(`DELETE FROM similarity_dismissals WHERE a_id = ? AND b_id = ?`).run(aId, bId)
  }
}

/** better-sqlite3 は Buffer、node:sqlite は Uint8Array を返す。どちらも複製して 4 バイト境界にそろえる。 */
function toFloat32(blob: Uint8Array, dims: number): Float32Array {
  const copy = new Uint8Array(dims * 4)
  copy.set(blob.subarray(0, dims * 4))
  return new Float32Array(copy.buffer)
}
