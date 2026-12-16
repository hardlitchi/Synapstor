import { createReadStream, statSync } from 'node:fs'
import { basename } from 'node:path'
import { Readable } from 'node:stream'

import { FileStore, createUlidGenerator } from '@synapstor/core'
import type { ResolvedConfig } from '@synapstor/server'
import type { FileRecord, UploadFileResponse } from '@synapstor/shared'

import { readHookStore } from './hooks.js'
import { CliError, withCore } from './project.js'
import { reachError } from './reach.js'

/**
 * =============================================================================
 * 添付ファイルの CLI（decisions §22）
 * =============================================================================
 * - `synapstor attach <file>`: 動いている serve へ POST /api/files で上げる（エージェントの端末から）。
 *   MCP のツールにしないのは、base64 では /mcp の本文の上限に収まらず、トークンも大量に使うため。
 * - `synapstor files unreferenced` / `files purge <id>`: ホストで DB を直接開く（import と同じく serve の外、§20）。
 *   本当の削除は画面にも API にも出さず、ホストにいる人だけができるようにする（§6 の例外）。
 */

export interface AttachTarget {
  url: string
  token: string
}

/**
 * つなぎ先とトークン。SYNAPSTOR_URL / SYNAPSTOR_TOKEN が優先、無ければ `synapstor connect` が控えた
 * ~/.synapstor/connect.json（どのクライアントの agent トークンでもよい）。トークンを引数で受けないのは、
 * コマンドラインはほかの利用者の ps やシェルの履歴に残るため。
 */
export function resolveAttachTarget(env: NodeJS.ProcessEnv, home: string, urlFlag: string | undefined): AttachTarget {
  const store = readHookStore(home)
  const token = env.SYNAPSTOR_TOKEN || Object.values(store?.clients ?? {}).find((c) => c && !c.disabled)?.token
  const url = urlFlag ?? env.SYNAPSTOR_URL ?? (store ? new URL(store.mcp_url).origin : undefined)
  if (!token || !url) {
    throw new CliError(
      'つなぎ先が分かりません。`synapstor connect` を済ませるか、SYNAPSTOR_URL と SYNAPSTOR_TOKEN（エージェントか人のトークン）を設定してください。',
    )
  }
  return { url, token }
}

export async function attachFile(target: AttachTarget, path: string, options: { name?: string; fetch?: typeof fetch } = {}): Promise<UploadFileResponse> {
  let size: number
  try {
    const stat = statSync(path)
    if (!stat.isFile()) throw new Error('not a file')
    size = stat.size
  } catch {
    throw new CliError(`ファイルを読めません: ${path}`)
  }
  const name = options.name ?? basename(path)
  const url = new URL('/api/files', target.url)
  url.searchParams.set('name', name)
  const doFetch = options.fetch ?? fetch
  let response: Response
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/octet-stream', 'content-length': String(size) },
      // 大きな動画でもメモリに載せないよう、ファイルから流す
      body: Readable.toWeb(createReadStream(path)) as ReadableStream,
      duplex: 'half',
    } as RequestInit)
  } catch (error) {
    throw reachError(error, target.url, `${target.url} の serve につながりません。`)
  }
  const data = (await response.json().catch(() => null)) as (UploadFileResponse & { error?: { message?: string; hint?: string } }) | null
  if (!response.ok || !data?.file) {
    if (response.status === 401) throw new CliError('トークンが無効です。`synapstor connect` をやり直すか、SYNAPSTOR_TOKEN を確かめてください。')
    throw new CliError(`上げられませんでした（HTTP ${response.status}${data?.error?.message ? `: ${data.error.message}` : ''}${data?.error?.hint ? ` / ${data.error.hint}` : ''}）`)
  }
  return data
}

function storeFor(config: ResolvedConfig, core: Parameters<Parameters<typeof withCore>[1]>[0]): FileStore {
  return new FileStore({ repos: core.repos, clock: core.clock, newId: createUlidGenerator(core.clock) }, config.files)
}

/** どのノードの本文からも指されていない添付（新しい順）。purge の前に見る。 */
export function listUnreferencedFiles(config: ResolvedConfig, limit = 100): FileRecord[] {
  return withCore(config, (core) => core.repos.files.listUnreferenced(limit))
}

export function purgeFile(config: ResolvedConfig, id: string, options: { sameContent?: boolean } = {}): ReturnType<FileStore['purge']> {
  return withCore(config, (core) => storeFor(config, core).purge(id, options))
}
