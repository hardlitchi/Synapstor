// デザイン（名前付きの見た目の設定、decisions §42）: `/ops/design/<name>` 直下のノードの書き込み時の検査と一覧。
// 検査は記法（notations.ts）に登録せず、パスで絞ってここで行う。記法にすると全ノードのフェンスが検査に掛かり、
// 無関係なノードの編集までデザインの誤りで止まるため（team/09 の指摘）。
import {
  DEFAULT_DESIGN_NAME,
  DESIGN_MAX_COUNT,
  DESIGN_PATH_PREFIX,
  DESIGN_TAG_NS,
  designNameFromPath,
  designNameFromTags,
  findBlockStyle,
  mergeDesigns,
  validateDesignBody,
  type Design,
  SynapstorError,
  type DesignsResponse,
  type Principal,
  type RevisionSnapshot,
  type ValidationIssue,
} from '@synapstor/shared'
import { styleMarks } from '@synapstor/markdown-core'
import type { Diagnostic } from '../../plugins/host.js'
import { validationFailed } from '../errors.js'
import type { CoreKernel } from '../kernel.js'
import { assertPrincipal } from '../helpers.js'

const DESIGN_PARENT = DESIGN_PATH_PREFIX.slice(0, -1)

/**
 * 書き込み（作成・変更・移動・復元・マージ）のスナップショットを検査する。validateSnapshot から呼ぶ。
 * `/ops/design/` 直下でなければ何もしない（孫以下もデザインとして扱わない）。
 * 引退（deprecated）・保管（archived）にする書き込みは見ない: 効かなくなる向きの変更で、規則より前からあった
 * ノードを片付ける道を塞がないため（一覧は active だけを返すので、検査を通らない版が効くことはない）。
 */
export function checkDesignSnapshot(k: CoreKernel, snapshot: RevisionSnapshot, selfId: string | null): { issues: ValidationIssue[]; warnings: Diagnostic[] } {
  const issues: ValidationIssue[] = []
  const warnings: Diagnostic[] = []
  warnings.push(...designTagWarnings(k, snapshot.tags))
  const name = designNameFromPath(snapshot.path)
  if (name === null) {
    // 直下なのに名前の規則に合わない（大文字・記号）ものは、デザインとして効かないことをその場で知らせる
    const rest = snapshot.path.startsWith(DESIGN_PATH_PREFIX) ? snapshot.path.slice(DESIGN_PATH_PREFIX.length) : null
    if (rest !== null && !rest.includes('/')) {
      warnings.push({ severity: 'warning', message: `design: ${snapshot.path} is not a valid design name (^[a-z0-9][a-z0-9-]{0,39}$); it will not be used as a design` })
    }
    return { issues, warnings }
  }
  if (snapshot.status === 'deprecated' || snapshot.status === 'archived') return { issues, warnings }

  const result = validateDesignBody(snapshot.body)
  if (!result.ok) for (const error of result.errors) issues.push({ path: 'body', message: `design: ${error}` })
  else for (const warning of result.warnings) warnings.push({ severity: 'warning', message: `design: ${warning}` })

  // 自分を除いた生きているデザインの数。新しく増える（作成・移動で入る）ときだけ上限に当たる
  const others = liveDesignRows(k).filter((row) => row.node.id !== selfId).length
  if (others >= DESIGN_MAX_COUNT) issues.push({ path: 'path', message: `design: at most ${DESIGN_MAX_COUNT} designs can live under ${DESIGN_PATH_PREFIX}` })
  return { issues, warnings }
}

/** デザインの検査で断るときのエラー。英語の message にするのは、MCP の提案でもエージェントがそのまま読んで直すため。 */
export function designRejected(issues: ValidationIssue[]): SynapstorError {
  return validationFailed(
    'The design settings in this node are not valid',
    issues,
    `Nodes directly under ${DESIGN_PATH_PREFIX} hold exactly one \`\`\`synapstor-design JSON block: {"version":1, body?, heading?, table?, link?, blockStyles?}. Colors are #rrggbb, text needs at least 3:1 contrast with its background, unknown keys are rejected. Fix the listed problems and retry, or edit it in the web UI (Settings > Design).`,
  )
}

/**
 * タグ `design:<name>` の点検。拒否ではなく warning（lifecycle と同じく、関係の無い編集まで止めないため）。
 * 規則に合わない名前・見つからない名前はどちらも既定の見た目に戻るので、書いた本人がその場で直せるように返す。
 */
function designTagWarnings(k: CoreKernel, tags: readonly string[]): Diagnostic[] {
  const prefix = `${DESIGN_TAG_NS}:`
  const tagged = tags.filter((tag) => tag.startsWith(prefix))
  if (tagged.length === 0) return []
  const out: Diagnostic[] = []
  if (tagged.length > 1) out.push({ severity: 'warning', message: `more than one design tag (${tagged.join(', ')}); only the first is used` })
  const name = designNameFromTags(tagged)
  if (name === null) {
    out.push({ severity: 'warning', message: `${tagged[0]} is not a valid design name (^[a-z0-9][a-z0-9-]{0,39}$); the default design is used` })
    return out
  }
  const node = k.repos.nodes.findByPath(`${DESIGN_PATH_PREFIX}${name}`)
  if (!node || node.status !== 'active') {
    out.push({ severity: 'warning', message: `${prefix}${name}: no active design at ${DESIGN_PATH_PREFIX}${name}; the default design is used` })
  }
  return out
}

/**
 * 本文の型の印（`<!-- style: 名前 -->`、decisions §43）の点検。拒否ではなく warning（型は後から作られることもあり、
 * 見た目のための印で本文の書き込みを止めない。§16 と同じ）。`style` で始まるコメントだけを見る。
 * 名前は効いているデザイン（default ⊕ タグのデザイン）で引く。描画と同じく、名前ごとの上書きで重ねたもの。
 */
export function styleMarkWarnings(k: CoreKernel, snapshot: RevisionSnapshot): Diagnostic[] {
  const marks = styleMarks(snapshot.body)
  if (marks.length === 0) return []
  const out: Diagnostic[] = []
  const tagged = designNameFromTags(snapshot.tags)
  const label = tagged !== null && tagged !== DEFAULT_DESIGN_NAME ? `"${DEFAULT_DESIGN_NAME}" + "${tagged}"` : `"${DEFAULT_DESIGN_NAME}"`
  let effective: Design | null = null
  const design = (): Design => {
    if (effective === null) {
      const base = activeDesign(k, DEFAULT_DESIGN_NAME) ?? { version: 1 }
      const over = tagged !== null && tagged !== DEFAULT_DESIGN_NAME ? activeDesign(k, tagged) : null
      effective = over ? mergeDesigns(base, over) : base
    }
    return effective
  }
  for (const mark of marks) {
    const at = `style mark (line ${mark.line + 1})`
    if (mark.name === null) {
      out.push({ severity: 'warning', line: mark.line, message: `${at}: not a valid style mark; write the whole line as <!-- style: name --> (name: a-z, 0-9, -; up to 40)` })
      continue
    }
    if (mark.target === null) {
      out.push({ severity: 'warning', line: mark.line, message: `${at}: must be directly above a table or paragraph (no blank line in between); it has no effect here` })
      continue
    }
    if (findBlockStyle(design(), mark.target, mark.name) !== null) continue
    const other = findBlockStyle(design(), mark.target === 'table' ? 'paragraph' : 'table', mark.name)
    out.push({
      severity: 'warning',
      line: mark.line,
      message: other
        ? `${at}: "${mark.name}" is a ${other.kind} style but is placed above a ${mark.target}; it has no effect`
        : `${at}: "${mark.name}" is not a ${mark.target} style in design ${label}; it has no effect until a human adds it (Settings > Design)`,
    })
  }
  return out
}

/** `/ops/design/<name>` の active で検査に通る head（一覧と同じ条件）。無ければ null。 */
function activeDesign(k: CoreKernel, name: string): Design | null {
  const node = k.repos.nodes.findByPath(`${DESIGN_PATH_PREFIX}${name}`)
  if (!node || node.status !== 'active') return null
  const result = validateDesignBody(node.body)
  return result.ok ? result.design : null
}

function liveDesignRows(k: CoreKernel) {
  return k.repos.search
    .treeChildren(DESIGN_PARENT)
    .flatMap((row) => (row.node !== null && designNameFromPath(row.node.path) !== null ? [{ ...row, node: row.node }] : []))
}

/**
 * GET /api/designs。`/ops/design/` 直下の active なノードを検査し直して返す（書き込みで断っていても、
 * 規則より前からあった head が残りうるため、読むたびに同じ検査を通す）。draft・引退は返さない（効かないもの）。
 * default を先頭に、あとは名前順。
 */
export function listDesigns(k: CoreKernel, principal: Principal): DesignsResponse {
  assertPrincipal(principal)
  const response: DesignsResponse = { designs: [], invalid: [] }
  for (const row of liveDesignRows(k)) {
    if (row.node.status !== 'active') continue
    const node = k.repos.nodes.findById(row.node.id)
    const name = designNameFromPath(row.node.path)
    if (!node || node.status !== 'active' || name === null) continue
    const result = validateDesignBody(node.body)
    if (result.ok) {
      response.designs.push({ name, path: node.path, id: node.id, rev: node.rev, title: node.title ?? null, status: node.status, design: result.design })
    } else {
      response.invalid.push({ name, path: node.path, errors: result.errors })
    }
  }
  const order = (a: { name: string }, b: { name: string }) =>
    a.name === b.name ? 0 : a.name === DEFAULT_DESIGN_NAME ? -1 : b.name === DEFAULT_DESIGN_NAME ? 1 : a.name < b.name ? -1 : 1
  response.designs.sort(order)
  response.invalid.sort(order)
  return response
}
