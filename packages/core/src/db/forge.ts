import type { CiState, ForgePull, ForgeRepoStatus, PullState } from '@synapstor/shared'
import type { ForgeRepository } from '../repositories.js'
import type { StatementCache } from './rows.js'

interface PullRow {
  repo_key: string
  number: number
  state: string
  draft: number
  title: string
  source_branch: string | null
  target_branch: string | null
  head_sha: string | null
  author: string | null
  ci: string | null
  updated_at: string
  fetched_at: string
}

function pullFromRow(row: PullRow): ForgePull {
  return {
    repo_key: row.repo_key,
    number: row.number,
    state: row.state as PullState,
    draft: row.draft === 1,
    title: row.title,
    source_branch: row.source_branch,
    target_branch: row.target_branch,
    head_sha: row.head_sha,
    author: row.author,
    ci: row.ci as CiState | null,
    updated_at: row.updated_at,
    fetched_at: row.fetched_at,
  }
}

/** フォージの写し（0015_forge.sql）。取り直した値で上書きし、消さない。 */
export class SqliteForgeRepository implements ForgeRepository {
  constructor(private readonly sql: StatementCache) {}

  upsertPull(pull: ForgePull): void {
    this.sql
      .get(
        `INSERT INTO forge_pulls (repo_key, number, state, draft, title, source_branch, target_branch, head_sha, author, ci, updated_at, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_key, number) DO UPDATE SET
           state = excluded.state, draft = excluded.draft, title = excluded.title,
           source_branch = excluded.source_branch, target_branch = excluded.target_branch, head_sha = excluded.head_sha,
           author = excluded.author, ci = excluded.ci, updated_at = excluded.updated_at, fetched_at = excluded.fetched_at`,
      )
      .run(
        pull.repo_key,
        pull.number,
        pull.state,
        pull.draft ? 1 : 0,
        pull.title,
        pull.source_branch,
        pull.target_branch,
        pull.head_sha,
        pull.author,
        pull.ci,
        pull.updated_at,
        pull.fetched_at,
      )
  }

  closeMissingOpen(repoKey: string, openNumbers: number[], at: string): number {
    // 開いている一覧に無くなったのに、最近閉じたものの一覧（先頭の数件）にも出てこなかった PR。
    // 閉じたか取り込まれたかは分からないので closed にする（open のまま残すと、ずっと開いて見える）
    const result = this.sql
      .get(
        `UPDATE forge_pulls SET state = 'closed', ci = NULL, fetched_at = ?
          WHERE repo_key = ? AND state = 'open' AND number NOT IN (SELECT value FROM json_each(?))`,
      )
      .run(at, repoKey, JSON.stringify(openNumbers))
    return Number(result.changes)
  }

  listPulls(repoKeys: string[], closedSince: string): ForgePull[] {
    if (repoKeys.length === 0) return []
    const rows = this.sql
      .get(
        `SELECT * FROM forge_pulls
          WHERE repo_key IN (SELECT value FROM json_each(?)) AND (state = 'open' OR updated_at >= ?)
          ORDER BY (state = 'open') DESC, updated_at DESC, number DESC`,
      )
      .all(JSON.stringify(repoKeys), closedSince) as PullRow[]
    return rows.map(pullFromRow)
  }

  countFailingOpen(): number {
    const row = this.sql.get(`SELECT COUNT(*) AS n FROM forge_pulls WHERE state = 'open' AND ci = 'failure'`).get() as { n: number }
    return row.n
  }

  setRepoStatus(status: ForgeRepoStatus): void {
    this.sql
      .get(
        `INSERT INTO forge_repos (repo_key, forge_id, fetched_at, error, checked_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo_key) DO UPDATE SET
           forge_id = excluded.forge_id,
           -- 失敗したときは最後に成功した時刻を残す（いつの写しかを画面に出すため）
           fetched_at = COALESCE(excluded.fetched_at, forge_repos.fetched_at),
           error = excluded.error,
           checked_at = excluded.checked_at`,
      )
      .run(status.repo_key, status.forge_id, status.fetched_at, status.error, status.checked_at)
  }

  listRepoStatus(repoKeys: string[]): ForgeRepoStatus[] {
    if (repoKeys.length === 0) return []
    return this.sql.get(`SELECT * FROM forge_repos WHERE repo_key IN (SELECT value FROM json_each(?))`).all(JSON.stringify(repoKeys)) as ForgeRepoStatus[]
  }
}
