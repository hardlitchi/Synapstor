import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * エージェントのクライアントの JSON 設定を、ほかの設定を壊さずに書き換える。
 * connect（MCP の接続設定）とフックの登録の両方が使う。
 *
 * 読めない（コメント入りなど）ときは壊さないよう書かずに false。トークンが入りうるので 0600 にし、
 * 途中で落ちても半端なファイルが残らないよう、隣に書いてから入れ替える。
 */
export function updateJsonFile(path: string, mutate: (config: Record<string, unknown>) => void, log: (line: string) => void): boolean {
  let config: Record<string, unknown> = {}
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
      if (!isRecord(parsed)) throw new Error('not an object')
      config = parsed
    } catch {
      log(`${path} を JSON として読めないため、書き換えませんでした。`)
      return false
    }
  }
  mutate(config)
  writeJsonFile(path, config)
  return true
}

export function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  // dotfile の管理で symlink になっていることがある。リンクを普通のファイルで置き換えないよう、先の実体に書く
  const target = existsSync(path) ? realpathSync(path) : path
  // 一時ファイルは毎回別の名前で、無いことを確かめて作る（wx）。前に残った緩い権限のファイルへトークンを書かないため
  const temp = `${target}.synapstor-${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  chmodSync(temp, 0o600)
  renameSync(temp, target)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
