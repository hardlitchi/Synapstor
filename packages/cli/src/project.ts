import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { openSynapstorCore, type SynapstorCore } from '@synapstor/core'
import { applyEnvOverrides, closeCore, findConfigFile, loadConfigFile, type EnvConfigExtras, type ResolvedConfig } from '@synapstor/server'

/** CLI のエラー。メッセージだけを表示して終了コード 1 にする（スタックは見せない）。 */
export class CliError extends Error {
  override readonly name = 'CliError'
}

export type ProjectConfig = ResolvedConfig & EnvConfigExtras

/**
 * --config → 環境変数 SYNAPSTOR_CONFIG → cwd から上へ探した synapstor.config.json の順に読み、
 * 環境変数の上書き（config-env.ts）を重ねる。SYNAPSTOR_CONFIG はコンテナ用で、
 * `docker compose exec synapstor synapstor token create` を作業ディレクトリ（/app）から
 * 打っても /data の設定を見つけられるようにするため。
 */
export function loadProjectConfig(configPath?: string, cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): ProjectConfig {
  const path = configPath ?? (env.SYNAPSTOR_CONFIG?.trim() || null) ?? findConfigFile(cwd)
  if (!path) {
    throw new CliError('synapstor.config.json が見つかりません。先に `synapstor init` を実行するか、--config で指定してください。')
  }
  return applyEnvOverrides(loadConfigFile(path), env)
}

/** 利用者に見せる serve の URL。公開 URL があればそれ、0.0.0.0 待ち受けならループバックで見せる。 */
export function displayUrl(config: Pick<ProjectConfig, 'host' | 'port' | 'publicUrl'>): string {
  if (config.publicUrl) return config.publicUrl
  return localUrl(config)
}

/** 同じホストから serve に届く URL（CLI が serve を呼ぶとき）。serve が TLS なら https。 */
export function localUrl(config: Pick<ProjectConfig, 'host' | 'port'> & { tls?: ProjectConfig['tls'] }): string {
  const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host === '::' ? '::1' : config.host
  return `${config.tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${config.port}`
}

/**
 * CLI から DB を開いて作業する。終わったら必ず閉じる。
 * token / export は serve と同時に動いてもよい（WAL と busy_timeout で待ち合わせる）。
 * 書くのは認証情報とミラーだけで、ノードの版は serve 経由でしか書かない（decisions §4）。
 */
export function withCore<T>(config: Pick<ResolvedConfig, 'dbPath'>, work: (core: SynapstorCore) => T): T {
  mkdirSync(dirname(config.dbPath), { recursive: true })
  const core = openSynapstorCore(config.dbPath)
  try {
    return work(core)
  } finally {
    closeCore(core)
  }
}
