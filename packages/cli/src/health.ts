// `synapstor health`: 整理の点検（decisions §50）を動いている serve の GET /api/health で読み、端末に出す。
// DB を直接開かず HTTP にするのは、Docker や別ホストの serve にも CI・定期実行から同じ形で当てられるようにするため（attach と同じつなぎ先）。
import { HEALTH_RULE_INFO, HEALTH_SEVERITIES, type HealthResponse, type HealthRule, type HealthSeverity } from '@synapstor/shared'

import type { AttachTarget } from './files.js'
import { CliError } from './project.js'
import { reachError } from './reach.js'
import type { Log } from './commands.js'

export interface HealthOptions {
  project?: string
  rules?: HealthRule[]
  severity?: HealthSeverity[]
  limit?: number
  fetch?: typeof fetch
}

const LABELS: Record<HealthSeverity, string> = { error: '要対応', warn: '注意', info: '情報' }

export async function fetchHealth(target: AttachTarget, options: HealthOptions = {}): Promise<HealthResponse> {
  const url = new URL('/api/health', target.url)
  if (options.project) url.searchParams.set('project', options.project)
  if (options.rules && options.rules.length > 0) url.searchParams.set('rules', options.rules.join(','))
  if (options.severity && options.severity.length > 0) url.searchParams.set('severity', options.severity.join(','))
  if (options.limit !== undefined) url.searchParams.set('limit', String(options.limit))
  const doFetch = options.fetch ?? fetch
  let response: Response
  try {
    response = await doFetch(url, { headers: { authorization: `Bearer ${target.token}` } })
  } catch (error) {
    throw reachError(error, target.url, `${target.url} の serve につながりません。`)
  }
  const data = (await response.json().catch(() => null)) as (HealthResponse & { error?: { message?: string; hint?: string } }) | null
  if (!response.ok || !data || !Array.isArray(data.findings)) {
    if (response.status === 401) throw new CliError('トークンが無効です。`synapstor connect` をやり直すか、SYNAPSTOR_TOKEN を確かめてください。')
    if (response.status === 404) throw new CliError('この serve は整理の点検（/api/health）に対応していません。serve を更新してください。')
    throw new CliError(`点検を読めませんでした（HTTP ${response.status}${data?.error?.message ? `: ${data.error.message}` : ''}）`)
  }
  return data
}

/** 重さ threshold 以上（error が最も重い）の重さの一覧。--fail-on warn → error と warn。 */
export function severitiesAtLeast(threshold: HealthSeverity): HealthSeverity[] {
  return HEALTH_SEVERITIES.slice(0, HEALTH_SEVERITIES.indexOf(threshold) + 1)
}

export function printHealth(report: HealthResponse, log: Log): void {
  log(`整理の点検: ${report.nodes} 件を点検（設定: ${report.settings.source === 'node' ? report.settings.path : '既定'}）`)
  if (report.counts.length === 0) {
    log('  決まりに合わないものはありません。')
    return
  }
  for (const c of report.counts) log(`  ${LABELS[c.severity].padEnd(3, '　')} ${c.rule.padEnd(24)} ${String(c.count).padStart(5)}  ${HEALTH_RULE_INFO[c.rule].title}`)
  if (report.findings.length === 0) return
  log('')
  for (const f of report.findings) {
    log(`[${f.severity}] ${f.rule} ${f.path}`)
    log(`    ${f.message}`)
    log(`    直し方: ${f.fix}`)
  }
  if (report.truncated) log(`（${report.total} 件のうち先頭 ${report.findings.length} 件。--project・--rule で絞るか --limit を上げてください）`)
}
