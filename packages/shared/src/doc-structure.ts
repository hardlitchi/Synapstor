// spec / adr の構造の崩れ（つぎはぎの履歴見出し・保護した節の消失・大きな縮み・draft ADR の滞留）の判定（decisions §56）。
// 点検（health.ts）と書き込み時の warning（core の write-kernel）が同じ判定を使うよう、DB にも markdown-core にも依らない純粋関数でここに置く。
// 見るのは見出しと字数だけ。本文の語（「以前は」・日付など）は見ない: 出所の日付や却下の経緯に誤爆し、言い換えで抜けられるため。

/** 構造を見る kind。memory・task・scratchpad は経緯や進捗を書く場所なので見ない。 */
export const DOC_STRUCTURE_KINDS: readonly string[] = ['spec', 'adr']

/**
 * ワークフローの記録を書く見出しの既定。見出しの先頭がこれで始まり、続きが無いか括弧・コロン・ダッシュ・中黒で始まるときだけ当たる
 * （「Progress bar の仕様」のような普通の見出しを拾わないよう、空白の後に語が続く形は外す）。
 * 「経緯」は入れない（ADR の背景の見出しとして正当に使われる）。
 */
export const DEFAULT_LOG_HEADINGS: readonly string[] = ['経過', '進捗', '進捗状況', '変更履歴', '更新履歴', '改訂履歴', '作業ログ', '作業履歴', 'changelog', 'change log', 'revision history', 'progress log', 'work log']

/** 消えたら知らせる見出しの既定（この語を含む見出し）。却下の理由・見直し条件は書き直しで最も落ちやすく、落ちると同じ却下案が再実装される。 */
export const DEFAULT_PROTECTED_HEADINGS: readonly string[] = ['不変', '却下', '見直し条件', 'invariant', 'rejected']

export const DOC_STRUCTURE_DEFAULTS = {
  /** LARGE_BODY_SHRINK を見る前の版の最小の字数。短いノードの書き直しまで知らせない。 */
  shrinkMinChars: 2000,
  /** 新しい本文が前の版のこの割合を下回ったら知らせる。 */
  shrinkRatio: 0.5,
  /** 同じプロジェクトの draft adr がこの数以上あるときに adr を新しく作ると知らせる。 */
  draftAdrMax: 5,
  /** draft のまま更新されない adr を滞留とみなす日数。 */
  draftAdrStaleDays: 30,
  /** プロジェクトの承認待ちの提案がこの数を超えたら知らせる（/ops/agent-protocol §9 の「10 件前後」）。 */
  pendingProposalsMax: 10,
} as const

export interface DocStructureSettings {
  logHeadings: readonly string[]
  protectedHeadings: readonly string[]
  shrinkMinChars: number
  draftAdrMax: number
  draftAdrStaleDays: number
  pendingProposalsMax: number
}

export const DOC_STRUCTURE_DEFAULT_SETTINGS: DocStructureSettings = {
  logHeadings: DEFAULT_LOG_HEADINGS,
  protectedHeadings: DEFAULT_PROTECTED_HEADINGS,
  shrinkMinChars: DOC_STRUCTURE_DEFAULTS.shrinkMinChars,
  draftAdrMax: DOC_STRUCTURE_DEFAULTS.draftAdrMax,
  draftAdrStaleDays: DOC_STRUCTURE_DEFAULTS.draftAdrStaleDays,
  pendingProposalsMax: DOC_STRUCTURE_DEFAULTS.pendingProposalsMax,
}

/** 見出しの頭の番号（`5.`・`5-2`・`(3)`・`第2章`）と強調・装飾を外し、小文字にする。 */
export function normalizeHeading(text: string): string {
  return text
    .replace(/[*_`]/g, '')
    .trim()
    .replace(/^(?:第?\s*[0-9０-９]+(?:[.\-－][0-9０-９]+)*\s*[.．:：)）章節]?|[(（][0-9０-９]+[)）])\s*/, '')
    .trim()
    .toLowerCase()
}

const BOUNDARY = /^\s*(?:[（(【［[：:・\-－—–]|$)/

/** 見出しがワークフローの記録の見出しか。 */
export function isLogHeading(text: string, patterns: readonly string[]): boolean {
  const normalized = normalizeHeading(text)
  return patterns.some((pattern) => {
    const p = pattern.trim().toLowerCase()
    if (!p || !normalized.startsWith(p)) return false
    const rest = normalized.slice(p.length)
    return rest === '' || BOUNDARY.test(rest)
  })
}

/** 見出しが保護した節の見出しか（語を含む）。 */
export function isProtectedHeading(text: string, words: readonly string[]): boolean {
  const normalized = normalizeHeading(text)
  return words.some((word) => {
    const w = word.trim().toLowerCase()
    return w !== '' && normalized.includes(w)
  })
}

export const DOC_STRUCTURE_WRITE_CODES = ['SPEC_ADR_LOG_HEADING', 'PROTECTED_SECTION_DROPPED', 'LARGE_BODY_SHRINK', 'DRAFT_ADR_BACKLOG_HIGH'] as const
export type DocStructureWriteCode = (typeof DOC_STRUCTURE_WRITE_CODES)[number]

export interface DocStructureWriteWarning {
  severity: 'warning'
  code: DocStructureWriteCode
  message: string
  fix: string
}

const LIST_MAX = 5
function quote(list: readonly string[]): string {
  const shown = list.slice(0, LIST_MAX).map((text) => `"${text}"`)
  return list.length <= LIST_MAX ? shown.join(', ') : `${shown.join(', ')}, …(+${list.length - LIST_MAX})`
}

/** 見出しの数を数える（同じ見出しが 2 つあるとき、1 つ消えたのを見落とさないため）。 */
function countBy(items: readonly string[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const item of items) out.set(item, (out.get(item) ?? 0) + 1)
  return out
}

export interface DocStructureWriteInput {
  kind: string
  status: string
  path: string
  /** 新しい本文の見出しの文字列（outline の text）。 */
  headings: readonly string[]
  /** 新しい本文の字数。 */
  length: number
  /** 書き換える前の head（新規なら無し）。 */
  previous?: { headings: readonly string[]; length: number }
  /** adr を新しく作るときだけ: 同じプロジェクトの draft adr の数。 */
  draftAdrsInProject?: number
}

/**
 * spec / adr の書き込みに添える warning（英語。エージェントが読む）。拒否はしない。
 * ログ見出しは「新しく増えたとき」だけ: 既にある見出しを別件で触るたびに繰り返すと、知らせが読まれなくなる（残っているものは点検の info が数える）。
 */
export function checkDocStructureWrite(input: DocStructureWriteInput, settings: DocStructureSettings): DocStructureWriteWarning[] {
  if (!DOC_STRUCTURE_KINDS.includes(input.kind) || input.status === 'archived' || input.status === 'deprecated') return []
  const out: DocStructureWriteWarning[] = []
  const w = (code: DocStructureWriteCode, message: string, fix: string) => out.push({ severity: 'warning', code, message, fix })

  const logNow = input.headings.filter((h) => isLogHeading(h, settings.logHeadings))
  const logBefore = countBy((input.previous?.headings ?? []).filter((h) => isLogHeading(h, settings.logHeadings)))
  const added: string[] = []
  for (const [heading, count] of countBy(logNow)) if (count > (logBefore.get(heading) ?? 0)) added.push(heading)
  if (added.length > 0) {
    w(
      'SPEC_ADR_LOG_HEADING',
      `${input.kind} body gained a workflow/history heading: ${quote(added)}`,
      `keep ${input.kind} as the current contract: put why it changed in propose_mutation.reason (list_revisions keeps it), progress in a task, findings in a memory; edit the affected section instead of appending a log`,
    )
  }

  if (input.previous) {
    const protectedBefore = countBy(input.previous.headings.filter((h) => isProtectedHeading(h, settings.protectedHeadings)))
    const now = countBy(input.headings)
    const dropped: string[] = []
    for (const [heading, count] of protectedBefore) if ((now.get(heading) ?? 0) < count) dropped.push(heading)
    if (dropped.length > 0) {
      w(
        'PROTECTED_SECTION_DROPPED',
        `protected section removed: ${quote(dropped)}`,
        'keep invariants, rejected alternatives and review conditions (they stop rejected ideas from coming back). If you moved them to another node, link it from here; otherwise restore the section',
      )
    }
    const before = input.previous.length
    if (before >= settings.shrinkMinChars && input.length < before * DOC_STRUCTURE_DEFAULTS.shrinkRatio) {
      w(
        'LARGE_BODY_SHRINK',
        `body shrank from ${before} to ${input.length} chars`,
        'do not summarize away numbers, PR refs or reasons. If you split it, link the new nodes from here; otherwise restore what was dropped (fetch_node rev=<previous> shows it)',
      )
    }
  } else if (input.kind === 'adr' && input.draftAdrsInProject !== undefined && input.draftAdrsInProject >= settings.draftAdrMax) {
    w(
      'DRAFT_ADR_BACKLOG_HIGH',
      `${input.draftAdrsInProject} draft adr nodes already wait in this project`,
      'write an adr only for one-way decisions (persistent data, public API, auth, cross-module) that code cannot explain; otherwise use a memory or the task. Settle or retire old drafts first',
    )
  }
  return out
}
