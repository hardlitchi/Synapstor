import { isUlid, type Actor, type EdgeType, type GraphEdge, type GraphNode, type HealthEdgeInput, type HealthLinkTargetInput, type HealthNodeInput, type NodeMeta, type NodeStatus, type NodeWithBody, type Relations } from '@synapstor/shared'
import type { NodeHeadWrite, NodeRepository, OpenTaskScope } from '../repositories.js'
import { closestMatches } from '../util/text.js'
import { changes, nodeFromRow, type NodeRow, type StatementCache } from './rows.js'

/**
 * nodes（head の投影）と、head から導く索引（node_tags / relations）。
 * 楽観ロックは updateHead の `WHERE rev = ?` で行う（0 行なら呼び手が REVISION_CONFLICT にする）。
 */
export class SqliteNodeRepository implements NodeRepository {
  constructor(private readonly sql: StatementCache) {}

  findById(id: string): NodeWithBody | null {
    const row = this.sql.get('SELECT * FROM nodes WHERE id = ?').get(id) as NodeRow | undefined
    return row ? nodeFromRow(row) : null
  }

  findByPath(path: string): NodeWithBody | null {
    // 部分一意インデックス nodes_path_live と同じ条件にして、そのインデックスで引けるようにする
    const row = this.sql.get(`SELECT * FROM nodes WHERE path = ? AND status <> 'archived'`).get(path) as NodeRow | undefined
    return row ? nodeFromRow(row) : null
  }

  findByRef(ref: string): NodeWithBody | null {
    return isUlid(ref) ? this.findById(ref) : this.findByPath(ref)
  }

  findArchivedByPath(path: string): NodeWithBody | null {
    // 同じパスで作り直して消すのを繰り返すと保管済みが何件も並ぶので、最後に保管されたものを返す
    const row = this.sql
      .get(`SELECT * FROM nodes WHERE path = ? AND status = 'archived' ORDER BY updated_at DESC, id DESC LIMIT 1`)
      .get(path) as NodeRow | undefined
    return row ? nodeFromRow(row) : null
  }

  suggestPaths(ref: string, limit: number): string[] {
    const rows = this.sql.get(`SELECT path FROM nodes WHERE status <> 'archived'`).all() as Array<{ path: string }>
    return closestMatches(ref, rows.map((row) => row.path), limit)
  }

  insertHead(node: NodeHeadWrite): void {
    this.sql
      .get(
        `INSERT INTO nodes (id, path, kind, title, tldr, tags, status, relations, body, rev, head_revision_id,
                            protected, author, created_by, sponsor, repos, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...headValues(node), node.created_at ?? node.updated_at, node.updated_at)
  }

  updateHead(node: NodeHeadWrite, expectedRev: number): boolean {
    const result = this.sql
      .get(
        `UPDATE nodes SET path = ?, kind = ?, title = ?, tldr = ?, tags = ?, status = ?, relations = ?, body = ?,
                          rev = ?, head_revision_id = ?, protected = ?, author = ?, created_by = ?, sponsor = ?, repos = ?, updated_at = ?
         WHERE id = ? AND rev = ?`,
      )
      .run(...headValues(node).slice(1), node.updated_at, node.id, expectedRev)
    return changes(result) === 1
  }

  replaceTags(nodeId: string, tags: string[]): void {
    this.sql.get('DELETE FROM node_tags WHERE node_id = ?').run(nodeId)
    const insert = this.sql.get('INSERT OR IGNORE INTO node_tags (node_id, tag) VALUES (?, ?)')
    for (const tag of tags) insert.run(nodeId, tag)
  }

  replaceRelations(nodeId: string, relations: Relations, links: string[]): void {
    this.sql.get('DELETE FROM relations WHERE src_node_id = ?').run(nodeId)
    // OR IGNORE: 同じ相手を本文で 2 回リンクしても 1 行にする（主キーが (src, dst, type)）
    const insert = this.sql.get('INSERT OR IGNORE INTO relations (src_node_id, dst_node_id, type) VALUES (?, ?, ?)')
    for (const type of ['depends_on', 'supersedes', 'refs'] as const) {
      for (const dst of relations[type] ?? []) insert.run(nodeId, dst, type)
    }
    for (const dst of links) {
      if (dst !== nodeId) insert.run(nodeId, dst, 'link')
    }
  }

  replaceRepos(nodeId: string, repoKeys: string[]): void {
    this.sql.get('DELETE FROM node_repos WHERE node_id = ?').run(nodeId)
    // OR IGNORE を付けない。別のノードが同じキーを持っていたら主キー違反で止める（core が先に確かめるが、
    // 確かめてから書くまでに割り込まれても 2 つの project に属させないため）
    const insert = this.sql.get('INSERT INTO node_repos (repo_key, node_id) VALUES (?, ?)')
    for (const key of new Set(repoKeys)) insert.run(key, nodeId)
  }

  findByRepoKey(repoKey: string): NodeWithBody | null {
    const row = this.sql
      .get(`SELECT n.* FROM node_repos r JOIN nodes n ON n.id = r.node_id WHERE r.repo_key = ? AND n.status <> 'archived'`)
      .get(repoKey) as NodeRow | undefined
    return row ? nodeFromRow(row) : null
  }

  listRepoKeys(): string[] {
    const rows = this.sql
      .get(`SELECT r.repo_key FROM node_repos r JOIN nodes n ON n.id = r.node_id WHERE n.status <> 'archived' ORDER BY r.repo_key`)
      .all() as Array<{ repo_key: string }>
    return rows.map((r) => r.repo_key)
  }

  replaceLinkTargets(nodeId: string, paths: string[]): void {
    this.sql.get('DELETE FROM link_targets WHERE src_node_id = ?').run(nodeId)
    const insert = this.sql.get('INSERT OR IGNORE INTO link_targets (src_node_id, target_path) VALUES (?, ?)')
    for (const path of paths) insert.run(nodeId, path)
  }

  linkReferrers(path: string, nodeId: string): number {
    // 自分自身へのリンクは relations に入れない（replaceRelations と同じ扱い）
    this.sql
      .get(
        `INSERT OR IGNORE INTO relations (src_node_id, dst_node_id, type)
         SELECT src_node_id, ?, 'link' FROM link_targets WHERE target_path = ? AND src_node_id <> ?`,
      )
      .run(nodeId, path, nodeId)
    const row = this.sql
      .get('SELECT count(*) AS n FROM link_targets WHERE target_path = ? AND src_node_id <> ?')
      .get(path, nodeId) as { n: number }
    return Number(row.n)
  }

  listLiveUnder(prefix: string, limit: number): NodeWithBody[] {
    // treeChildren と同じく [prefix/, prefix0) の範囲で引き、索引 nodes_path_live を使わせる
    const rows = this.sql
      .get(`SELECT * FROM nodes WHERE status <> 'archived' AND path > ? AND path < ? ORDER BY path LIMIT ?`)
      .all(`${prefix}/`, `${prefix}0`, limit + 1) as NodeRow[]
    return rows.map(nodeFromRow)
  }

  listLinkSources(ids: string[], paths: string[]): string[] {
    const found = new Set<string>()
    const byId = this.sql.get(
      `SELECT r.src_node_id AS id FROM relations r JOIN nodes n ON n.id = r.src_node_id
       WHERE r.dst_node_id = ? AND r.type = 'link' AND n.status <> 'archived'`,
    )
    const byPath = this.sql.get(
      `SELECT t.src_node_id AS id FROM link_targets t JOIN nodes n ON n.id = t.src_node_id
       WHERE t.target_path = ? AND n.status <> 'archived'`,
    )
    for (const id of ids) for (const row of byId.all(id) as Array<{ id: string }>) found.add(row.id)
    for (const path of paths) for (const row of byPath.all(path) as Array<{ id: string }>) found.add(row.id)
    return [...found].sort()
  }

  listBacklinks(nodeId: string): Array<{ node_id: string; path: string; type: EdgeType }> {
    // 保管済みのノードからのリンクは木から外れているので数えない
    return this.sql
      .get(
        `SELECT r.src_node_id AS node_id, n.path AS path, r.type AS type
         FROM relations r JOIN nodes n ON n.id = r.src_node_id
         WHERE r.dst_node_id = ? AND n.status <> 'archived'
         ORDER BY n.path, r.type`,
      )
      .all(nodeId) as Array<{ node_id: string; path: string; type: EdgeType }>
  }

  listOwnedIds(member: Actor, creators: readonly Actor[]): string[] {
    const rows = this.sql
      .get(
        `SELECT id FROM nodes
         WHERE status <> 'archived'
           AND (sponsor = ? OR (sponsor IS NULL AND created_by IN (SELECT value FROM json_each(?))))`,
      )
      .all(member, JSON.stringify(creators)) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  loadLiveGraph(): { nodes: GraphNode[]; edges: GraphEdge[] } {
    // 本文は読まない（全件を読むので、本文込みだと数 MB になりうる）
    const nodes = this.sql
      .get(`SELECT id, kind, path, status, rev, tags, tldr, title FROM nodes WHERE status <> 'archived' ORDER BY path`)
      .all() as Array<{ id: string; kind: string; path: string; status: NodeStatus; rev: number; tags: string; tldr: string; title: string | null }>
    const edges = this.sql
      .get(
        `SELECT r.src_node_id AS src, r.dst_node_id AS dst, r.type AS type
         FROM relations r
         JOIN nodes s ON s.id = r.src_node_id AND s.status <> 'archived'
         JOIN nodes d ON d.id = r.dst_node_id AND d.status <> 'archived'`,
      )
      .all() as unknown as GraphEdge[]
    return {
      nodes: nodes.map((row) => ({
        id: row.id,
        kind: row.kind,
        path: row.path,
        status: row.status,
        rev: Number(row.rev),
        tags: JSON.parse(row.tags) as string[],
        tldr: row.tldr,
        ...(row.title !== null ? { title: row.title } : {}),
      })),
      edges: edges.map((edge) => ({ src: edge.src, dst: edge.dst, type: edge.type })),
    }
  }

  loadHealthLinks(): { edges: HealthEdgeInput[]; linkTargets: HealthLinkTargetInput[] } {
    // loadLiveGraph と違い dst の保管済みを落とさない（保管したノードを指したままのリンクを「切れ」として見つけるため）
    const edges = this.sql
      .get(
        `SELECT r.src_node_id AS src, r.dst_node_id AS dst, d.path AS dst_path, r.type AS type
         FROM relations r
         JOIN nodes s ON s.id = r.src_node_id AND s.status <> 'archived'
         JOIN nodes d ON d.id = r.dst_node_id`,
      )
      .all() as Array<{ src: string; dst: string; dst_path: string; type: EdgeType }>
    const linkTargets = this.sql
      .get(
        `SELECT t.src_node_id AS src, t.target_path AS path
         FROM link_targets t
         JOIN nodes s ON s.id = t.src_node_id AND s.status <> 'archived'`,
      )
      .all() as Array<{ src: string; path: string }>
    return {
      edges: edges.map((edge) => ({ src: edge.src, dst: edge.dst, dst_path: edge.dst_path, type: edge.type })),
      linkTargets: linkTargets.map((target) => ({ src: target.src, path: target.path })),
    }
  }

  listHealthNodes(): Array<HealthNodeInput & { rev: number }> {
    // 本文は読まない（書き込みのたびに全件の本文を読み直さないため。本文が要るのは変わったノードだけ）
    const rows = this.sql
      .get(`SELECT id, path, kind, status, rev, tags, updated_at FROM nodes WHERE status <> 'archived' ORDER BY seq`)
      .all() as Array<{ id: string; path: string; kind: string; status: HealthNodeInput['status']; rev: number; tags: string; updated_at: string }>
    return rows.map((row) => ({ id: row.id, path: row.path, kind: row.kind, status: row.status, rev: Number(row.rev), tags: JSON.parse(row.tags) as string[], updated_at: row.updated_at }))
  }

  listByKind(kind: string, statuses: NodeStatus[]): NodeMeta[] {
    if (statuses.length === 0) return []
    const placeholders = statuses.map(() => '?').join(', ')
    const rows = this.sql
      .get(`SELECT * FROM nodes WHERE kind = ? AND status IN (${placeholders}) ORDER BY updated_at DESC, seq DESC`)
      .all(kind, ...statuses) as NodeRow[]
    return rows.map((row) => withoutBody(nodeFromRow(row)))
  }

  // ToDo の集計から取り込んだ task（source:import）を外す。送り手の作業が受け手の「やること」に見えないように
  // （decisions §26）。toTodoView でも外すが、ここで外さないと LIMIT の枠を取り込んだ task が埋めてしまう
  listOpenTasks(limit: number, scope?: OpenTaskScope): NodeMeta[] {
    const where = openTaskScopeSql(scope)
    const rows = this.sql
      .get(
        `SELECT n.*
         FROM nodes n
         WHERE ${OPEN_TASK_WHERE}${where.sql}
         ORDER BY n.updated_at DESC, n.seq DESC
         LIMIT ?`,
      )
      .all(...where.params, limit) as NodeRow[]
    return rows.map((row) => withoutBody(nodeFromRow(row)))
  }

  countOpenTasks(scope?: OpenTaskScope): number {
    // listOpenTasks は画面に出す分だけ LIMIT で切るので、総数はここで別に数える（打ち切られた数を「総数」と見せないため）
    const where = openTaskScopeSql(scope)
    const row = this.sql
      .get(`SELECT COUNT(n.id) AS count FROM nodes n WHERE ${OPEN_TASK_WHERE}${where.sql}`)
      .get(...where.params) as { count: number }
    return row.count
  }

  listRecentDoneTasks(limit: number, since: string): NodeMeta[] {
    const rows = this.sql
      .get(
        `SELECT n.*
         FROM nodes n
         JOIN node_tags t ON t.node_id = n.id AND t.tag = 'state:done'
         WHERE n.kind = 'task' AND n.status IN ('draft', 'active') AND n.updated_at >= ?
           AND NOT EXISTS (SELECT 1 FROM node_tags x WHERE x.node_id = n.id AND x.tag = 'source:import')
         ORDER BY n.updated_at DESC, n.seq DESC
         LIMIT ?`,
      )
      .all(since, limit) as NodeRow[]
    return rows.map((row) => withoutBody(nodeFromRow(row)))
  }

  linkIndexMissing(): boolean {
    // リンクの書きかた（[[…]]、[…](…)）を本文に含むものだけを見る。リンクを 1 つも持たない DB で
    // 起動のたびに全件を作り直さないため。厳密な判定は reindex が markdown-core で行う
    const row = this.sql
      .get(
        `SELECT EXISTS (SELECT 1 FROM nodes WHERE status <> 'archived' AND (body LIKE '%[[%' OR body LIKE '%](%'))
            AND NOT EXISTS (SELECT 1 FROM link_targets) AS missing`,
      )
      .get() as { missing: number }
    return row.missing === 1
  }

  *iterateLive(): Iterable<NodeWithBody> {
    // 一度に全件を配列にせず、seq でページを切って流す（本文込みで数万件になっても膨らまないように）
    let after = 0
    const page = this.sql.get(`SELECT * FROM nodes WHERE status <> 'archived' AND seq > ? ORDER BY seq LIMIT 200`)
    for (;;) {
      const rows = page.all(after) as NodeRow[]
      if (rows.length === 0) return
      for (const row of rows) yield nodeFromRow(row)
      after = rows[rows.length - 1]!.seq
    }
  }
}

function headValues(node: NodeHeadWrite): unknown[] {
  return [
    node.id,
    node.path,
    node.kind,
    node.title ?? null,
    node.tldr,
    JSON.stringify(node.tags),
    node.status,
    JSON.stringify(node.relations),
    node.body,
    node.rev,
    node.head_revision_id,
    node.protected ? 1 : 0,
    node.author,
    node.created_by,
    node.sponsor ?? null,
    JSON.stringify(node.repos ?? []),
  ]
}

export function withoutBody(node: NodeWithBody): NodeMeta {
  const { body: _body, ...meta } = node
  return meta
}

/** 終わっていない task（state:done でなく、取り込んだものでもない）。listOpenTasks と countOpenTasks で同じ条件を使う。 */
const OPEN_TASK_WHERE = `n.kind = 'task' AND n.status IN ('draft', 'active')
           AND NOT EXISTS (SELECT 1 FROM node_tags t WHERE t.node_id = n.id AND t.tag = 'state:done')
           AND NOT EXISTS (SELECT 1 FROM node_tags x WHERE x.node_id = n.id AND x.tag = 'source:import')`

/**
 * プロジェクトの下（パスの範囲。listLiveUnder と同じく [prefix/, prefix0) で索引を使う）か、`project:<slug>` タグ。
 * タグも見るのは、`/projects/<slug>/` の外に置いた task（規約より前のもの）も落とさないため。
 */
function openTaskScopeSql(scope: OpenTaskScope | undefined): { sql: string; params: string[] } {
  if (!scope) return { sql: '', params: [] }
  if (!scope.tag) return { sql: ' AND (n.path > ? AND n.path < ?)', params: [`${scope.under}/`, `${scope.under}0`] }
  return {
    sql: ' AND ((n.path > ? AND n.path < ?) OR EXISTS (SELECT 1 FROM node_tags p WHERE p.node_id = n.id AND p.tag = ?))',
    params: [`${scope.under}/`, `${scope.under}0`, scope.tag],
  }
}
