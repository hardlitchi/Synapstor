// `synapstor manual`: 製品マニュアル（KB の /manual/synapstor/）を同梱の版に合わせる（decisions §44）。
// serve が動いていても DB を直接書く（import と同じ。ADR 0012）。serve の起動時の自動同期（SYNAPSTOR_MANUAL_SYNC）と同じ関数を使う。
import type { ManualItemAction, ManualSyncMode, ManualSyncReport } from '@synapstor/core'
import type { ResolvedConfig } from '@synapstor/server'
import { withCore } from './project.js'
import type { Log } from './commands.js'

const LABELS: Record<ManualItemAction, string> = {
  created: '作成',
  updated: '更新',
  unchanged: '変更なし',
  customized: '人が直したので飛ばし（synapstor manual reset で同梱の版に戻す）',
  archived: '保管済みなので飛ばし',
  retired: '引退済みなので飛ばし',
  purged: '完全に消したので飛ばし',
}

const CHECK_LABELS: Partial<Record<ManualItemAction, string>> = { created: '作成する', updated: '更新する' }

export function runManualSync(config: Pick<ResolvedConfig, 'dbPath'>, mode: ManualSyncMode): ManualSyncReport {
  return withCore(config, (core) => core.syncManual(mode))
}

export function printManualReport(report: ManualSyncReport, log: Log): void {
  const head = report.mode === 'check' ? '（書かずに確認だけ）' : report.mode === 'reset' ? '（人が直したものも同梱の版に戻す）' : ''
  log(`マニュアル ${report.version}${head}`)
  for (const item of report.items) {
    const label = (report.mode === 'check' ? CHECK_LABELS[item.action] : undefined) ?? LABELS[item.action]
    log(`  ${item.path}: ${label}`)
  }
}

/** 何か書いたか（ミラーを書き出すかどうか）。 */
export function manualWrote(report: ManualSyncReport): boolean {
  return report.mode !== 'check' && report.items.some((item) => item.action === 'created' || item.action === 'updated')
}
