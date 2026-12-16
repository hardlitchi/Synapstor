// 保守: 期限切れの認証情報・冪等キーの掃除と、索引の作り直し。
import type { CoreKernel } from '../kernel.js'
import { reindex } from '../write-kernel.js'

/** 冪等キーを覚えておく期間。エージェントの再試行は数分以内に収まるので、1 日あれば足りる。 */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
/** 動的登録したまま一度も交換されなかった OAuth クライアントを残しておく時間。 */
export const OAUTH_STALE_CLIENT_MS = 24 * 60 * 60 * 1000
/** 認証の記録（auth_events）を残す期間。これより古いものだけ消せる（トリガも同じ 90 日で止める）。 */
export const AUTH_EVENTS_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/**
 * 期限切れの冪等キー・Web セッション・OAuth の認証情報を消す（どれも版ではないので消してよい）。
 * 一度も交換されなかった動的登録のクライアントは 24 時間で消す（誰でも登録できるので溜めない）。
 * 認証の記録は 90 日を過ぎたものだけ消す（物理削除禁止の例外、0003_oauth.sql）。
 */
export function purgeExpired(k: CoreKernel): {
  idempotency_keys: number
  web_sessions: number
  oauth_codes: number
  oauth_tokens: number
  oauth_clients: number
  auth_events: number
} {
  const now = k.clock.now()
  return k.repos.transaction((repos) => {
    const oauth = repos.oauth.purgeExpired(now.toISOString(), new Date(now.getTime() - OAUTH_STALE_CLIENT_MS).toISOString())
    return {
      idempotency_keys: repos.idempotency.purgeOlderThan(new Date(now.getTime() - IDEMPOTENCY_TTL_MS).toISOString()),
      web_sessions: repos.tokens.purgeExpiredWebSessions(now.toISOString()),
      oauth_codes: oauth.codes,
      oauth_tokens: oauth.tokens,
      oauth_clients: oauth.clients,
      // トリガの「今」は実時計なので、ManualClock が進んでいても 90 日以内の行は消えない（安全側）
      auth_events: repos.oauth.purgeEventsOlderThan(new Date(Math.min(now.getTime(), Date.now()) - AUTH_EVENTS_RETENTION_MS - 60_000).toISOString()),
    }
  })
}

/**
 * すべての生きているノードの索引（tags・relations・link_targets）を作り直す。
 * 0002_link_targets を当てた直後の既存の DB では link_targets が空なので、起動時に 1 度呼ぶと
 * 後から作られたノードへのリンクも解決されるようになる。版は作らない（索引は head から導くもの）。
 */
/**
 * 索引が欠けている DB（0002 を当てただけで、まだ作り直していない）のときだけ reindexAll する。
 * serve の起動時に呼ぶ。作り直したら件数、要らなければ null。
 */
export function reindexIfNeeded(k: CoreKernel): { nodes: number } | null {
  return k.repos.nodes.linkIndexMissing() ? reindexAll(k) : null
}

export function reindexAll(k: CoreKernel): { nodes: number } {
  return k.repos.transaction(() => {
    let count = 0
    // 先に全ノードの link_targets を入れてから張らないと、先に処理したノードへのリンクを取りこぼす。
    // reindex はそれ自身のパスを指すリンクを張るので、2 周目で全員の分が揃う
    const live = [...k.repos.nodes.iterateLive()]
    for (const node of live) reindex(k, node)
    for (const node of live) {
      k.repos.nodes.linkReferrers(node.path, node.id)
      count++
    }
    return { nodes: count }
  })
}
