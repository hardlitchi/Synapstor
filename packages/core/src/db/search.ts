import { SynapstorError, TREE_STATUSES, type Actor, type NodeStatus, type TreeStatus } from '@synapstor/shared'
import type { Page, SearchHit, SearchQuery, SearchRepository, TreeChildRow } from '../repositories.js'
import { decodeCursor, encodeCursor, queryHash } from '../util/cursor.js'
import { escapeLike, type StatementCache } from './rows.js'

/**
 * 検索（decisions §17）。FTS5 trigram + kind / tags / status / path 前方一致。
 *
 * trigram は 3 文字未満の語を索引に持たないので、語ごとに振り分ける:
 * 3 文字以上は MATCH のフレーズ、2 文字以下は LIKE。語がすべて短ければ LIKE だけで引く。
 *
 * 並びは bm25。列の重みを tldr > title > tags > path > body にしているのは、
 * エージェントが検索結果の 1 行（tldr が主役）だけで判断するので、tldr に語を含む
 * ノードを上に出したほうが、本文にたまたま語があるノードより役に立つため。
 */
const BM25_WEIGHTS = { path: 2, title: 5, tldr: 8, tags: 3, body: 1 }

/** 3 文字（コードポイント）から trigram の索引に乗る。 */
const TRIGRAM_MIN = 3

const DEFAULT_STATUSES: NodeStatus[] = ['draft', 'active']

/** 0 件のときに語ごとの件数を数える語の上限（数えるたびに検索を 1 回ずつ回すため）。 */
const TERM_HITS_MAX = 6

export interface TermHits {
  term: string
  hits: number
}

/**
 * 並びの段（decisions §28、shared の retirementTier と同じ規則）。0 = 現役、1 = 完了した task、2 = 引退。
 * 段を先に、段の中は bm25 / 更新順。重みを掛けず段で分けるのは、bm25 の目盛りが語と件数で変わり、
 * 係数では「どのくらい後ろに回るか」が決まらないため。node_tags は主キーで引けるので EXISTS は軽い。
 */
const TIER_SQL = `CASE WHEN n.status = 'deprecated' THEN 2 WHEN n.kind = 'task' AND EXISTS (SELECT 1 FROM node_tags tt WHERE tt.node_id = n.id AND tt.tag = 'state:done') THEN 1 ELSE 0 END`

const HIT_COLUMNS = 'n.id, n.kind, n.path, n.status, n.rev, n.tags, n.tldr, n.title, n.author, n.updated_at'

interface HitRow {
  id: string
  kind: string
  path: string
  status: string
  rev: number
  tags: string
  tldr: string
  title: string | null
  author: string
  updated_at: string
}

export class SqliteSearchRepository implements SearchRepository {
  constructor(private readonly sql: StatementCache) {}

  search(query: SearchQuery): Page<SearchHit> & { total_est: number; retired_hidden: number; term_hits?: TermHits[] } {
    const terms = splitTerms(query.query ?? '')
    const statuses = [...new Set(query.status && query.status.length > 0 ? query.status : DEFAULT_STATUSES)].sort()
    const tags = [...new Set(query.tags ?? [])].sort()
    const prefix = normalizePrefix(query.pathPrefix)

    // order は並びの意味の版。段（引退・完了の後回し、decisions §28）を入れる前のカーソルを黙って別の位置に
    // 読ませないよう、hash に入れて古いカーソルを拒む
    const hash = queryHash({ q: terms, kind: query.kind ?? null, tags, statuses, prefix, order: 'tier1', since: query.updatedSince ?? null, missing: query.missingTag ?? null })
    const offset = query.cursor ? Number(decodeCursor(query.cursor, hash)) : 0
    if (!Number.isInteger(offset) || offset < 0) {
      // 改ざんされたカーソル。decodeCursor が形を見ているので、ここに来るのは中身の数値がおかしいときだけ
      throw new SynapstorError('VALIDATION_FAILED', 'カーソルの位置が不正です', 'Omit cursor to start over.', {
        issues: [{ path: 'cursor', message: 'invalid offset' }],
      })
    }

    const ftsTerms = terms.filter((term) => Array.from(term).length >= TRIGRAM_MIN)
    const likeTerms = terms.filter((term) => Array.from(term).length < TRIGRAM_MIN)

    const where: string[] = []
    const params: unknown[] = []

    if (query.kind) {
      where.push('n.kind = ?')
      params.push(query.kind)
    }
    for (const tag of tags) {
      // AND: タグごとに EXISTS を重ねる。node_tags の主キー (node_id, tag) でそのまま引ける
      where.push('EXISTS (SELECT 1 FROM node_tags t WHERE t.node_id = n.id AND t.tag = ?)')
      params.push(tag)
    }
    if (prefix) {
      where.push(`(n.path = ? OR n.path LIKE ? ESCAPE '\\')`)
      params.push(prefix, `${escapeLike(prefix)}/%`)
    }
    if (query.updatedSince) {
      where.push('n.updated_at >= ?')
      params.push(query.updatedSince)
    }
    if (query.missingTag) {
      // `type:` のように : で終われば名前空間（前方一致）、そうでなければそのタグ 1 つ。node_tags の主キーで引ける
      if (query.missingTag.endsWith(':')) {
        where.push(`NOT EXISTS (SELECT 1 FROM node_tags mt WHERE mt.node_id = n.id AND mt.tag LIKE ? ESCAPE '\\')`)
        params.push(`${escapeLike(query.missingTag)}%`)
      } else {
        where.push('NOT EXISTS (SELECT 1 FROM node_tags mt WHERE mt.node_id = n.id AND mt.tag = ?)')
        params.push(query.missingTag)
      }
    }
    for (const term of likeTerms) {
      const pattern = `%${escapeLike(term)}%`
      where.push(
        `(n.path LIKE ? ESCAPE '\\' OR n.title LIKE ? ESCAPE '\\' OR n.tldr LIKE ? ESCAPE '\\' OR n.tags LIKE ? ESCAPE '\\' OR n.body LIKE ? ESCAPE '\\')`,
      )
      params.push(pattern, pattern, pattern, pattern, pattern)
    }

    let from: string
    let order: string
    if (ftsTerms.length > 0) {
      from = 'nodes_fts JOIN nodes n ON n.seq = nodes_fts.rowid'
      where.unshift('nodes_fts MATCH ?')
      params.unshift(ftsTerms.map(quotePhrase).join(' AND '))
      const w = BM25_WEIGHTS
      order = `${TIER_SQL}, bm25(nodes_fts, ${w.path}, ${w.title}, ${w.tldr}, ${w.tags}, ${w.body}), n.seq DESC`
    } else {
      from = 'nodes n'
      // 語が無い（または短い語だけ）の一覧は、新しく更新されたものを先に
      order = `${TIER_SQL}, n.updated_at DESC, n.seq DESC`
    }

    // 既定で外れた引退（deprecated）の件数。外したことを黙っていると、エージェントは「無い」と読んで
    // 同じものを作り直す（decisions §23 の黙った NOT_FOUND と同じ構図）。先頭ページでだけ数える
    const restSql = where.length > 0 ? where.join(' AND ') : '1'
    const restParams = [...params]
    const retired_hidden =
      offset === 0 && !statuses.includes('deprecated')
        ? Number(
            (this.sql.get(`SELECT COUNT(*) AS n FROM ${from} WHERE ${restSql} AND n.status = 'deprecated'`).get(...restParams) as { n: number }).n,
          )
        : 0

    where.push(`n.status IN (${statuses.map(() => '?').join(', ')})`)
    params.push(...statuses)
    const whereSql = where.join(' AND ')
    const rows = this.sql
      .get(`SELECT ${HIT_COLUMNS} FROM ${from} WHERE ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...params, query.limit + 1, offset) as HitRow[]
    const items = rows.slice(0, query.limit).map(hitFromRow)
    const more = rows.length > query.limit

    // 件数は先頭ページでだけ数える。続きのページでは画面も要らず、検索の予算を食うだけなので概数で返す
    const total_est =
      offset === 0 && !more
        ? items.length
        : offset === 0
          ? Number((this.sql.get(`SELECT COUNT(*) AS n FROM ${from} WHERE ${whereSql}`).get(...params) as { n: number }).n)
          : offset + items.length + (more ? 1 : 0)

    return {
      items,
      next_cursor: more ? encodeCursor({ h: hash, p: offset + items.length }) : null,
      total_est,
      retired_hidden,
      ...(offset === 0 && items.length === 0 && terms.length >= 2 ? { term_hits: this.termHits(query, terms) } : {}),
    }
  }

  /**
   * 語を AND で結んで 0 件だったときだけ、同じ絞り込みで語ごとの件数を数える。
   * OR に自動で切り替えないのは、trigram の部分一致と合わさって雑音が上位を占め、エージェントが
   * 関係の無いノードを読んでしまうため。どの語が効いていないかを見せて、次の検索を選ばせる。
   * limit 1 で引くと、続きがあれば search が COUNT するので、件数は正確になる。
   */
  private termHits(query: SearchQuery, terms: readonly string[]): TermHits[] {
    return [...new Set(terms)].slice(0, TERM_HITS_MAX).map((term) => ({
      term,
      hits: this.search({ ...query, query: term, limit: 1, cursor: undefined }).total_est,
    }))
  }

  treeChildren(parent: string, statuses: readonly TreeStatus[] = TREE_STATUSES): TreeChildRow[] {
    // status は JSON の配列 1 つで渡す（lookup と同じ理由: 組み合わせごとに文の写しを増やさない）。
    // 'archived' は型で受け取らないが、部分索引の条件 <> 'archived' は残して索引を選ばせる
    const statusJson = JSON.stringify(statuses)
    const base = `${parent}/`
    // 範囲 [base, parent + '0') は「base で始まる」と同じ（'0' は '/' の次の文字）。LIKE と違って
    // 索引 nodes_path_live の範囲検索になる。status <> 'archived' は部分索引の条件そのままにして、
    // プランナーがその索引を選べるようにしている。substr は文字単位なので、長さもコードポイントで数える
    const rows = this.sql
      .get(
        `WITH d AS (
           SELECT substr(n.path, ?) AS rest FROM nodes n
           WHERE n.status <> 'archived' AND n.status IN (SELECT value FROM json_each(?)) AND n.path > ? AND n.path < ?
         ),
         g AS (
           SELECT CASE WHEN instr(rest, '/') > 0 THEN substr(rest, 1, instr(rest, '/') - 1) ELSE rest END AS name,
                  SUM(instr(rest, '/') > 0) AS descendants
           FROM d GROUP BY name
         )
         SELECT g.name AS seg, g.descendants AS descendants, ${HIT_COLUMNS}
         FROM g LEFT JOIN nodes n ON n.path = ? || g.name AND n.status <> 'archived' AND n.status IN (SELECT value FROM json_each(?))`,
      )
      .all(Array.from(base).length + 1, statusJson, base, `${parent}0`, base, statusJson) as Array<
      { seg: string; descendants: number } & { [K in keyof HitRow]: HitRow[K] | null }
    >
    return rows.map((row) => ({
      name: row.seg,
      path: `${base}${row.seg}`,
      node: row.id === null ? null : hitFromRow(row as HitRow),
      descendants: Number(row.descendants),
    }))
  }

  countLive(statuses: readonly TreeStatus[] = TREE_STATUSES): number {
    return Number(
      (
        this.sql
          .get(`SELECT COUNT(*) AS n FROM nodes WHERE status <> 'archived' AND status IN (SELECT value FROM json_each(?))`)
          .get(JSON.stringify(statuses)) as { n: number }
      ).n,
    )
  }

  lookup(paths: string[], ids: string[]): SearchHit[] {
    if (paths.length === 0 && ids.length === 0) return []
    // 件数ごとに IN (?, ?, …) の文を作ると文の写しが件数の組み合わせだけ増えるので、JSON の配列 1 つで渡す
    const rows = this.sql
      .get(
        `SELECT ${HIT_COLUMNS} FROM nodes n
         WHERE n.status <> 'archived'
           AND (n.path IN (SELECT value FROM json_each(?)) OR n.id IN (SELECT value FROM json_each(?)))`,
      )
      .all(JSON.stringify(paths), JSON.stringify(ids)) as HitRow[]
    return rows.map(hitFromRow)
  }
}

/** 空白で区切る。全角空白も区切りとして扱う（日本語入力で混ざりやすいため）。 */
function splitTerms(query: string): string[] {
  return query
    .split(/[\s　]+/)
    .map((term) => term.trim())
    .filter(Boolean)
}

/** FTS5 の構文（AND / OR / NEAR / * / 列指定）として解釈させず、必ず語句として扱う。 */
function quotePhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`
}

function normalizePrefix(prefix: string | undefined): string | null {
  if (!prefix) return null
  const trimmed = prefix.replace(/\/+$/, '')
  return trimmed === '' ? null : trimmed
}

function hitFromRow(row: HitRow): SearchHit {
  const hit: SearchHit = {
    id: row.id,
    kind: row.kind,
    path: row.path,
    status: row.status as NodeStatus,
    rev: Number(row.rev),
    tags: JSON.parse(row.tags) as string[],
    tldr: row.tldr,
    author: row.author as Actor,
    updated_at: row.updated_at,
  }
  if (row.title !== null) hit.title = row.title
  return hit
}
