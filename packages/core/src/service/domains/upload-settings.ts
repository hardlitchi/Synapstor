// アップロードの上限の設定（decisions §62）。見るのは人、変えるのはオーナーだけ。効かせるのは files/upload-limits.ts。
import { LIMITS, SynapstorError, UpdateUploadSettingsRequest, type Principal, type UploadSettingsResponse } from '@synapstor/shared'

import type { FileStore } from '../../files/store.js'
import { UPLOAD_SETTINGS_KEY, readUploadSettings } from '../../files/upload-limits.js'
import { forbidden, parseInput, validationFailed } from '../errors.js'
import { assertPrincipal } from '../helpers.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { isOwner } from './users.js'

const MIB = 1024 * 1024

export function getUploadSettings(k: CoreKernel, files: FileStore | null, principal: Principal): UploadSettingsResponse {
  assertPrincipal(principal)
  if (principal.role !== 'human') throw forbidden('設定を見られるのは人だけです', 'Ask a human to open the settings page in the web UI.')
  const store = requireStore(files)
  const row = k.repos.settings.get(UPLOAD_SETTINGS_KEY)
  return {
    ...readUploadSettings(k.repos),
    effective: { file_max_bytes: store.maxBytes, tool_max_bytes: store.toolMaxBytes },
    defaults: { file_max_bytes: store.defaultMaxBytes, tool_max_bytes: LIMITS.fileToolUploadMaxBytes },
    ceilings: { file_max_mb: fileCeilingMb(store), tool_max_mb: LIMITS.fileToolUploadCeilingMb },
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ?? null,
  }
}

export function updateUploadSettings(k: CoreKernel, files: FileStore | null, principal: Principal, input: unknown): UploadSettingsResponse {
  assertPrincipal(principal)
  if (!isOwner(k, principal)) throw forbidden('アップロードの上限を変えられるのはオーナーだけです', 'Ask a team owner to change the upload limits.')
  const store = requireStore(files)
  const next = parseInput(UpdateUploadSettingsRequest, input, 'update_upload_settings')
  const ceiling = fileCeilingMb(store)
  if (next.file_max_mb !== null && next.file_max_mb > ceiling) {
    throw validationFailed(`1 ファイルの上限は ${ceiling}MB までです（添付全体の上限を超えられません）`, [{ path: 'file_max_mb', message: `at most ${ceiling}` }])
  }
  const fileBytes = next.file_max_mb === null ? store.defaultMaxBytes : next.file_max_mb * MIB
  // 黙って切り詰めると、画面の数字と実際に通る大きさが食い違う
  if (next.tool_max_mb !== null && next.tool_max_mb * MIB > fileBytes) {
    throw validationFailed('MCP の上限は、1 ファイルの上限以下にしてください', [{ path: 'tool_max_mb', message: 'must not exceed the per-file limit' }])
  }
  k.repos.transaction((repos) => {
    const before = readUploadSettings(repos)
    const at = nowIso(k)
    repos.settings.set({ key: UPLOAD_SETTINGS_KEY, value: JSON.stringify(next), updated_by: principal.actor, updated_at: at })
    repos.oauth.appendEvent({
      at,
      kind: 'settings.uploads',
      outcome: 'ok',
      actor: principal.actor,
      detail: `file ${label(before.file_max_mb)} -> ${label(next.file_max_mb)}, mcp ${label(before.tool_max_mb)} -> ${label(next.tool_max_mb)}`,
    })
  })
  return getUploadSettings(k, store, principal)
}

function fileCeilingMb(store: FileStore): number {
  return Math.max(1, Math.min(LIMITS.fileMaxCeilingMb, Math.floor(store.quotaBytes / MIB)))
}

function label(mb: number | null): string {
  return mb === null ? 'default' : `${mb}MB`
}

function requireStore(files: FileStore | null): FileStore {
  if (!files) throw new SynapstorError('FORBIDDEN', 'このサーバーでは添付ファイルが無効です', 'Attachments are disabled on this server.')
  return files
}
