import type { Repositories } from '../repositories.js'
import { SqliteChangeLogRepository, SqliteIdempotencyRepository } from './change-log.js'
import { SqliteEmbeddingRepository } from './embeddings.js'
import { SqliteFileRepository } from './files.js'
import { SqliteForgeRepository } from './forge.js'
import { SqliteImportOriginRepository } from './import-origins.js'
import { openSynapstorDatabase, type OpenOptions } from './connection.js'
import type { SqliteDatabase } from './driver.js'
import { SqliteTaskLeaseRepository } from './leases.js'
import { SqliteNodeRepository } from './nodes.js'
import { SqliteOAuthRepository } from './oauth.js'
import { SqlitePinRepository } from './pins.js'
import { SqliteLinkCardRepository } from './link-cards.js'
import { SqlitePurgeRepository } from './purge.js'
import { SqliteRevisionRepository } from './revisions.js'
import { StatementCache } from './rows.js'
import { SqliteSearchRepository } from './search.js'
import { SqliteSessionRepository } from './sessions.js'
import { SqliteSettingsRepository } from './settings.js'
import { SqliteUsageRepository } from './usage.js'
import { SqliteTokenRepository } from './tokens.js'
import { SqliteUserRepository } from './users.js'
import { SqliteWebAuthnRepository } from './webauthn.js'
import { SqliteWorktreeRepository } from './worktrees.js'

/**
 * SQLite 実装の repository 一式。Phase 2 の Postgres はこれと同じ形の別実装を返す。
 */
export interface SqliteRepositories extends Repositories {
  readonly db: SqliteDatabase
}

export function createSqliteRepositories(db: SqliteDatabase): SqliteRepositories {
  const sql = new StatementCache(db)
  // 入れ子の transaction() を外側に合流させるための深さ。driver の transaction は入れ子に
  // 対応しない（BEGIN を二重に打つと失敗する）が、サービス層の部品は単体でも
  // トランザクションで包みたいので、ここで「既に中にいれば素通し」にする。
  let depth = 0

  const repos: SqliteRepositories = {
    db,
    users: new SqliteUserRepository(sql),
    nodes: new SqliteNodeRepository(sql),
    files: new SqliteFileRepository(sql),
    importOrigins: new SqliteImportOriginRepository(sql),
    embeddings: new SqliteEmbeddingRepository(sql),
    pins: new SqlitePinRepository(sql),
    usage: new SqliteUsageRepository(sql),
    settings: new SqliteSettingsRepository(sql),
    linkCards: new SqliteLinkCardRepository(sql),
    revisions: new SqliteRevisionRepository(sql),
    search: new SqliteSearchRepository(sql),
    sessions: new SqliteSessionRepository(sql),
    worktrees: new SqliteWorktreeRepository(sql),
    forge: new SqliteForgeRepository(sql),
    leases: new SqliteTaskLeaseRepository(sql),
    tokens: new SqliteTokenRepository(sql),
    oauth: new SqliteOAuthRepository(sql),
    webauthn: new SqliteWebAuthnRepository(sql),
    changeLog: new SqliteChangeLogRepository(sql),
    idempotency: new SqliteIdempotencyRepository(sql),
    purges: new SqlitePurgeRepository(sql),
    transaction<T>(work: (r: Repositories) => T): T {
      if (depth > 0) return work(repos)
      depth++
      try {
        return db.transaction(() => work(repos))
      } finally {
        depth--
      }
    },
  }
  return repos
}

/** パス（`:memory:` 可）を開き、マイグレーションを当てて repository を返す。 */
export function openSqliteRepositories(path: string, options: OpenOptions = {}): SqliteRepositories {
  return createSqliteRepositories(openSynapstorDatabase(path, options))
}
