// `synapstor brief`: 開始時のブリーフィング（decisions §51・§53）を動いている serve の GET /api/brief で読み、端末に出す。
// MCP を使わないエージェントやフックの環境・人が、セッションを始めずに「規約の要点と、このプロジェクトの今」を 1 回で読むため。
// health と同じく DB を直接開かず HTTP にする（Docker や別ホストの serve にも同じ形で当てられる）。
import { normalizeProjectSource, type BriefResponse } from '@synapstor/shared'

import type { AttachTarget } from './files.js'
import { CliError } from './project.js'
import { reachError } from './reach.js'

export interface BriefOptions {
  project?: string
  rulesRev?: number
  fetch?: typeof fetch
}

/** 当たらない project（400 VALIDATION_FAILED）。自動で読んだ git の remote なら、project なしで読み直すために見分ける。 */
export class BriefProjectNotFound extends CliError {}

export async function fetchBrief(target: AttachTarget, options: BriefOptions = {}): Promise<BriefResponse> {
  const url = new URL('/api/brief', target.url)
  if (options.project) url.searchParams.set('project', options.project)
  if (options.rulesRev !== undefined) url.searchParams.set('rules_rev', String(options.rulesRev))
  const doFetch = options.fetch ?? fetch
  let response: Response
  try {
    response = await doFetch(url, { headers: { authorization: `Bearer ${target.token}` } })
  } catch (error) {
    throw reachError(error, target.url, `${target.url} の serve につながりません。`)
  }
  const data = (await response.json().catch(() => null)) as (BriefResponse & { error?: { code?: string; message?: string; hint?: string } }) | null
  if (!response.ok || !data || !('briefing' in data)) {
    if (response.status === 401) throw new CliError('トークンが無効です。`synapstor connect` をやり直すか、SYNAPSTOR_TOKEN を確かめてください。')
    if (response.status === 404 && !data?.error) throw new CliError('この serve はブリーフィング（/api/brief）に対応していません。serve を更新してください。')
    const message = `ブリーフィングを読めませんでした（HTTP ${response.status}${data?.error?.message ? `: ${data.error.message}` : ''}）`
    if (response.status === 400 && options.project) throw new BriefProjectNotFound(message)
    throw new CliError(message)
  }
  return data
}

/**
 * git の remote を、資格情報を落とした形にする（remote の URL にトークンが入っている構成がある。フックの start と同じ）。
 * remote の無いリポジトリは最上位のフォルダ名。読めなければ null。
 */
export function projectFromRemote(remote: string | null): string | null {
  const normalized = normalizeProjectSource(remote ?? '')
  return normalized ? (normalized.key ? `https://${normalized.key}` : normalized.slug) : null
}
