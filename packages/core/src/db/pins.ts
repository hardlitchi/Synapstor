// ピン（0023_node_pins、decisions §45）の読み書き。人ごとの目印で、ノードの版には触れない。
import type { PinRepository } from '../repositories.js'
import type { StatementCache } from './rows.js'

export class SqlitePinRepository implements PinRepository {
  constructor(private readonly sql: StatementCache) {}

  /** 置いた新しい順。保管（archived）したノードのピンは出さない（行は残し、元に戻せば戻る）。 */
  list(actor: string): Array<{ node_id: string; created_at: string }> {
    return this.sql
      .get(
        `SELECT p.node_id, p.created_at
         FROM node_pins p JOIN nodes n ON n.id = p.node_id AND n.status <> 'archived'
         WHERE p.actor = ?
         ORDER BY p.created_at DESC, p.node_id`,
      )
      .all(actor) as Array<{ node_id: string; created_at: string }>
  }

  count(actor: string): number {
    return (this.sql.get(`SELECT COUNT(*) AS count FROM node_pins WHERE actor = ?`).get(actor) as { count: number }).count
  }

  has(actor: string, nodeId: string): boolean {
    return this.sql.get(`SELECT 1 FROM node_pins WHERE actor = ? AND node_id = ?`).get(actor, nodeId) !== undefined
  }

  add(actor: string, nodeId: string, at: string): void {
    this.sql.get(`INSERT INTO node_pins (actor, node_id, created_at) VALUES (?, ?, ?) ON CONFLICT (actor, node_id) DO NOTHING`).run(actor, nodeId, at)
  }

  remove(actor: string, nodeId: string): void {
    this.sql.get(`DELETE FROM node_pins WHERE actor = ? AND node_id = ?`).run(actor, nodeId)
  }
}
