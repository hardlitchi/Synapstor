// 開始時のブリーフィング（decisions §51・§53）の契約: 形（SessionBriefing）と、MCP の外から読む REST GET /api/brief の問い合わせ・応答。
// 組み立ては core の domains/briefing.ts。MCP の report_status start と REST・CLI が同じ組み立て・同じ text を返す。
import { z } from 'zod'
import type { HealthRule, HealthSeverity } from './health.js'
import type { TodoState } from './todo.js'

/**
 * 開始時のブリーフィング（decisions §51）。report_status target=session action=start の応答に足す。
 * どの部分も、元が無ければ出さない（省略）。上限に合わせて下から削ったら trimmed。
 */
export interface SessionBriefing {
  /** チームの規約（SYNAPSTOR_RULES_REF）の起動カード。`<!-- brief:start -->`〜`<!-- brief:end -->`、無ければ先頭。 */
  rules?: { path: string; rev: number; author: string; card: string; source: 'marker' | 'head'; truncated: boolean }
  /** 規約ノードはあるが、人が決めた文と言えない（head が人でなく、保護もなく、`/ops` の外）ので出さなかった。 */
  rules_skipped?: { path: string; rev: number; author: string; reason: string }
  /** 呼び出し側が rules_rev で「この rev のカードは持っている」と言い、今の rev と同じだったので本文を省いた（decisions §53）。 */
  rules_unchanged?: { path: string; rev: number }
  /** 対象のプロジェクトの tldr と `## 現況` の節の先頭の行。 */
  project?: { path: string; rev: number; tldr: string; status_lines: string[] }
  /** 未完了の task（最大 5 件）と総数。 */
  tasks?: { total: number; items: Array<{ path: string; state: TodoState; title: string; holder: string | null; /** 人の番の判断が期限（§58）を過ぎた日数 */ human_overdue_days?: number }> }
  /** `<project>/knowledge/index` があれば。 */
  index?: { path: string }
  /** 整理の点検（decisions §50）のこのプロジェクトの error / warn の数と上位。 */
  health?: { project: string; error: number; warn: number; top: Array<{ rule: HealthRule; severity: HealthSeverity; path: string; message: string }> }
  trimmed?: boolean
}

/** GET /api/brief */
export const BriefQuery = z.object({
  /** project の id・パス、または report_status の project と同じ git の remote・名前。省けば規約の起動カードだけ。 */
  project: z.string().min(1).max(500).optional(),
  /** 手元に持っている規約の rev。今と同じなら起動カードを省く（report_status の rules_rev と同じ）。 */
  rules_rev: z.coerce.number().int().min(1).optional(),
})
export type BriefQuery = z.infer<typeof BriefQuery>

export interface BriefResponse {
  /** 解決した project（project を渡さなかったときは null）。 */
  project: { id: string; path: string } | null
  /** 出すものが無ければ null。 */
  briefing: SessionBriefing | null
  /** MCP の report_status start が足すのと同じ text（`--- briefing ---` から）。briefing が null なら null。 */
  text: string | null
}
