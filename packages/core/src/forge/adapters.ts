import { isSafeRefName, sanitizeForgeText, type CiState, type ForgePull, type PullState } from '@synapstor/shared'
import type { ForgeConfig } from './config.js'
import { ForgeHttpError, type SafeGet } from './http.js'

/**
 * フォージごとの API の違いを吸収して、PR / MR と head の CI を同じ形にする（読み取りだけ）。
 * 1 回の取り込みで読むのは、開いているもの最大 50 件と、最近更新された閉じたもの 20 件、
 * 開いているもの（最大 20 件）の CI だけ。ページをたどらない（個人の規模で足り、レート制限を食わないため）。
 */

export type PullInput = Omit<ForgePull, 'repo_key' | 'fetched_at'>

export interface FetchedPulls {
  open: PullInput[]
  closed: PullInput[]
}

const OPEN_LIMIT = 50
const CLOSED_LIMIT = 20
const CI_LIMIT = 20

function headersFor(forge: ForgeConfig): Record<string, string> {
  if (forge.type === 'github') return { authorization: `Bearer ${forge.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
  if (forge.type === 'gitlab') return { authorization: `Bearer ${forge.token}` }
  return { authorization: `token ${forge.token}` }
}

async function getJson(get: SafeGet, forge: ForgeConfig, url: string): Promise<unknown> {
  const result = await get(url, { headers: headersFor(forge), allowPrivate: forge.allowPrivate })
  if (result.status === 401 || result.status === 403) throw new ForgeHttpError(`トークンが断られました（${result.status}）。期限と読み取りの権限を確かめてください`)
  if (result.status === 404) throw new ForgeHttpError('リポジトリが見つかりません（404）。トークンがこのリポジトリを読めるか確かめてください')
  if (result.status === 429) throw new ForgeHttpError('レート制限に当たりました（429）。次の取り込みで続けます')
  if (result.status < 200 || result.status >= 300) throw new ForgeHttpError(`フォージが ${result.status} を返しました`)
  return result.body
}

const rec = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {})
const ref = (value: unknown): string | null => (typeof value === 'string' && isSafeRefName(value) ? value : null)
const sha = (value: unknown): string | null => (typeof value === 'string' && /^[0-9a-f]{7,64}$/.test(value) ? value : null)
const time = (value: unknown): string | null => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null)

/** 1 件を検査して写す。番号・題名・更新時刻が読めないものは捨てる（他人が書ける応答なので、形を信じない）。 */
function toPull(raw: unknown, state: PullState, fields: { number: unknown; draft: boolean; source: unknown; target: unknown; head: unknown; author: unknown }): PullInput | null {
  const r = rec(raw)
  const number = fields.number
  const title = sanitizeForgeText(r.title, 200)
  const updated = time(r.updated_at)
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0 || !title || !updated) return null
  return {
    number,
    state,
    draft: fields.draft,
    title,
    source_branch: ref(fields.source),
    target_branch: ref(fields.target),
    head_sha: sha(fields.head),
    author: sanitizeForgeText(fields.author, 100),
    ci: null,
    updated_at: updated,
  }
}

function list(body: unknown): unknown[] {
  return Array.isArray(body) ? body : []
}

// --- GitHub / Forgejo（API の形がほぼ同じ） ------------------------------------------------

function fromGithubLike(raw: unknown, forgejo: boolean): PullInput | null {
  const r = rec(raw)
  const head = rec(r.head)
  const base = rec(r.base)
  const merged = r.merged_at != null || r.merged === true
  const state: PullState = r.state === 'open' ? 'open' : merged ? 'merged' : 'closed'
  // Forgejo の古い版は draft を返さないので、題名の WIP: / Draft: で見る
  const title = typeof r.title === 'string' ? r.title : ''
  const draft = r.draft === true || (forgejo && /^\s*(\[?wip\]?|draft)\s*[:\]]/i.test(title))
  return toPull(raw, state, { number: r.number, draft, source: head.ref, target: base.ref, head: head.sha, author: rec(r.user).login })
}

async function githubLikeCi(get: SafeGet, forge: ForgeConfig, repoApi: string, headSha: string): Promise<CiState | null> {
  if (forge.type === 'github') {
    const body = rec(await getJson(get, forge, `${repoApi}/commits/${headSha}/check-runs?per_page=50`))
    const runs = list(body.check_runs).map(rec)
    if (runs.length === 0) return null
    if (runs.some((run) => ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(String(run.conclusion)))) return 'failure'
    if (runs.some((run) => run.status !== 'completed')) return 'pending'
    return 'success'
  }
  const body = rec(await getJson(get, forge, `${repoApi}/commits/${headSha}/status`))
  if (body.total_count === 0) return null
  const state = String(body.state ?? '')
  if (state === 'success') return 'success'
  if (state === 'failure' || state === 'error') return 'failure'
  if (state === 'pending') return 'pending'
  return null
}

async function fetchGithubLike(get: SafeGet, forge: ForgeConfig, path: string): Promise<FetchedPulls> {
  const repoApi = `${forge.apiUrl}/repos/${path.split('/').map(encodeURIComponent).join('/')}`
  const forgejo = forge.type === 'forgejo'
  const size = forgejo ? 'limit' : 'per_page'
  const openBody = await getJson(get, forge, `${repoApi}/pulls?state=open&${size}=${OPEN_LIMIT}${forgejo ? '' : '&sort=updated&direction=desc'}`)
  const closedBody = await getJson(get, forge, `${repoApi}/pulls?state=closed&${size}=${CLOSED_LIMIT}${forgejo ? '&sort=recentupdate' : '&sort=updated&direction=desc'}`)
  const open = list(openBody).map((raw) => fromGithubLike(raw, forgejo)).filter((p): p is PullInput => p !== null && p.state === 'open')
  const closed = list(closedBody).map((raw) => fromGithubLike(raw, forgejo)).filter((p): p is PullInput => p !== null && p.state !== 'open')
  for (const pull of open.slice(0, CI_LIMIT)) {
    if (pull.head_sha) pull.ci = await githubLikeCi(get, forge, repoApi, pull.head_sha).catch(() => null)
  }
  return { open, closed }
}

// --- GitLab ------------------------------------------------------------------------

function fromGitlab(raw: unknown): PullInput | null {
  const r = rec(raw)
  const state: PullState = r.state === 'opened' ? 'open' : r.state === 'merged' ? 'merged' : 'closed'
  const draft = r.draft === true || r.work_in_progress === true
  return toPull(raw, state, { number: r.iid, draft, source: r.source_branch, target: r.target_branch, head: r.sha, author: rec(r.author).username })
}

function gitlabCi(status: unknown): CiState | null {
  const s = String(status ?? '')
  if (s === 'success') return 'success'
  if (s === 'failed' || s === 'canceled') return 'failure'
  if (['running', 'pending', 'created', 'preparing', 'waiting_for_resource', 'scheduled', 'manual'].includes(s)) return 'pending'
  return null
}

async function fetchGitlab(get: SafeGet, forge: ForgeConfig, path: string): Promise<FetchedPulls> {
  const projectApi = `${forge.apiUrl}/projects/${encodeURIComponent(path)}`
  const openBody = await getJson(get, forge, `${projectApi}/merge_requests?state=opened&per_page=${OPEN_LIMIT}&order_by=updated_at`)
  const closedBody = await getJson(get, forge, `${projectApi}/merge_requests?state=all&per_page=${CLOSED_LIMIT}&order_by=updated_at`)
  const open = list(openBody).map(fromGitlab).filter((p): p is PullInput => p !== null && p.state === 'open')
  const closed = list(closedBody).map(fromGitlab).filter((p): p is PullInput => p !== null && p.state !== 'open')
  for (const pull of open.slice(0, CI_LIMIT)) {
    if (!pull.head_sha) continue
    const pipelines = await getJson(get, forge, `${projectApi}/pipelines?sha=${pull.head_sha}&per_page=1`).catch(() => [])
    pull.ci = gitlabCi(rec(list(pipelines)[0]).status)
  }
  return { open, closed }
}

export function fetchPulls(get: SafeGet, forge: ForgeConfig, path: string): Promise<FetchedPulls> {
  return forge.type === 'gitlab' ? fetchGitlab(get, forge, path) : fetchGithubLike(get, forge, path)
}
