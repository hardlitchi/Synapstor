import type { ForgePull, PullView } from '@synapstor/shared'

import type { Repositories } from '../repositories.js'
import type { Clock } from '../util/clock.js'
import { fetchPulls } from './adapters.js'
import { forgeForRepoKey, pullUrl, type ForgeConfig } from './config.js'
import { ForgeHttpError, safeGetJson, type SafeGet } from './http.js'

/**
 * フォージの PR / MR と CI を写す（decisions §29 の第 2 段）。
 *
 * 取り込むのは、設定したフォージのホストにあり、かつ project / app の repos に人が入れたリポジトリだけ。
 * 端末から報告された remote をすべて読みに行かないのは、人が結び付けていないリポジトリへ
 * トークン付きで問い合わせない（何を読むかを人が決める）ためと、レート制限を食わないため。
 * リポジトリは 1 つずつ順に読む（並べて投げるとフォージのレート制限に当たりやすい）。
 */

export interface ForgeSyncResult {
  repos: number
  failed: number
}

export class ForgeSync {
  private running: Promise<ForgeSyncResult> | null = null

  constructor(
    private readonly repos: Repositories,
    private readonly clock: Clock,
    readonly forges: readonly ForgeConfig[],
    private readonly get: SafeGet = safeGetJson,
  ) {}

  get configured(): boolean {
    return this.forges.length > 0
  }

  /** 取り込みの対象（設定したフォージにあり、repos に入っているリポジトリ）。 */
  targets(): Array<{ repoKey: string; forge: ForgeConfig; path: string }> {
    if (!this.configured) return []
    return this.repos.nodes.listRepoKeys().flatMap((repoKey) => {
      const hit = forgeForRepoKey(this.forges, repoKey)
      return hit ? [{ repoKey, ...hit }] : []
    })
  }

  /** すべての対象を 1 回取り込む。走っている最中に呼ばれたら、その回の結果を待つ（二重に読まない）。 */
  syncAll(): Promise<ForgeSyncResult> {
    if (!this.running) {
      this.running = this.runAll().finally(() => {
        this.running = null
      })
    }
    return this.running
  }

  private async runAll(): Promise<ForgeSyncResult> {
    const targets = [...new Map(this.targets().map((t) => [t.repoKey, t])).values()]
    let failed = 0
    for (const target of targets) {
      if (!(await this.syncOne(target.repoKey, target.forge, target.path))) failed += 1
    }
    return { repos: targets.length, failed }
  }

  private async syncOne(repoKey: string, forge: ForgeConfig, path: string): Promise<boolean> {
    try {
      const fetched = await fetchPulls(this.get, forge, path)
      const at = this.clock.now().toISOString()
      this.repos.transaction((repos) => {
        for (const pull of [...fetched.open, ...fetched.closed]) repos.forge.upsertPull({ ...pull, repo_key: repoKey, fetched_at: at })
        repos.forge.closeMissingOpen(
          repoKey,
          fetched.open.map((p) => p.number),
          at,
        )
        repos.forge.setRepoStatus({ repo_key: repoKey, forge_id: forge.id, fetched_at: at, error: null, checked_at: at })
      })
      return true
    } catch (error) {
      // 画面に出すのは自分で作った短い文だけ。想定外の例外の文面は応答やトークンを含みうるので出さない
      const message = error instanceof ForgeHttpError ? error.message : '取り込みに失敗しました'
      const at = this.clock.now().toISOString()
      this.repos.forge.setRepoStatus({ repo_key: repoKey, forge_id: forge.id, fetched_at: null, error: message.slice(0, 300), checked_at: at })
      return false
    }
  }

  /** 画面に返す形にする（リンクは設定のベース URL から組み立てる）。 */
  view(pull: ForgePull): PullView {
    const hit = forgeForRepoKey(this.forges, pull.repo_key)
    return { ...pull, url: hit ? pullUrl(hit.forge, hit.path, pull.number) : null }
  }
}
