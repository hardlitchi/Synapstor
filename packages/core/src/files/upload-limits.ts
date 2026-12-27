// 添付の大きさの上限を決める（decisions §62）。Web で決めた値 → 環境変数・設定ファイル → 既定、の順に見る。
// FileStore が受けるたびに DB から読む。値を起動時に控えると、変えても再起動するまで効かず、
// 別のプロセス（CLI の取り込み）と食い違うため。
import { LIMITS, StoredUploadSettings } from '@synapstor/shared'
import type { Repositories } from '../repositories.js'

export const UPLOAD_SETTINGS_KEY = 'uploads'
const MIB = 1024 * 1024

/** Web で決めた値。無い・読めない（手で書き換えたなど）ときは、上げを止めずに既定に落とす。 */
export function readUploadSettings(repos: Repositories): StoredUploadSettings {
  const row = repos.settings.get(UPLOAD_SETTINGS_KEY)
  if (row) {
    try {
      const parsed = StoredUploadSettings.safeParse(JSON.parse(row.value))
      if (parsed.success) return parsed.data
    } catch {
      // 下の既定に落とす
    }
  }
  return { file_max_mb: null, tool_max_mb: null }
}

/** 1 ファイルの上限（Web・CLI・取り込み・MCP のどの入口にも掛かる）。 */
export function fileMaxBytes(repos: Repositories, defaultBytes: number): number {
  const { file_max_mb } = readUploadSettings(repos)
  return file_max_mb === null ? defaultBytes : file_max_mb * MIB
}

/** MCP の attach_file の上限（復号後）。1 ファイルの上限は超えない。 */
export function toolMaxBytes(repos: Repositories, defaultFileBytes: number): number {
  const { tool_max_mb } = readUploadSettings(repos)
  return Math.min(tool_max_mb === null ? LIMITS.fileToolUploadMaxBytes : tool_max_mb * MIB, fileMaxBytes(repos, defaultFileBytes))
}
