import { estimateTokens, type DescribeSchemaResult, type FetchNodeResult, type MutationOutcome, type ReportStatusResult } from '@synapstor/core'
import {
  capList,
  formatSearchLine,
  IMPORTED_NODE_NOTICE,
  LIMITS,
  PRODUCT_TAG_NAMESPACES,
  truncateChars,
  type DiffResponse,
  type GraphResponse,
  type ClaimTaskResult,
  type ListRevisionsResponse,
  type ReleaseTaskResult,
  type RevisionSummary,
  type SearchLineItem,
  type SynapstorErrorShape,
  type TaskLease,
  type FileRecord,
  type RetireRecord,
} from '@synapstor/shared'

/**
 * =============================================================================
 * ツール結果の text（decisions §11, §12）
 * =============================================================================
 * `content[0].text` だけで次の操作に進めることを契約にしている。structuredContent を
 * 読まないクライアント（outputSchema を宣言しないと読まないものがある）や、text しか
 * モデルに渡さないクライアントがあるため、rev・next_cursor・next_offset・やり直しの手がかりは
 * 必ず text に入れる。JSON ではなく 1 行 1 件の素朴な形にしているのは、キー名の繰り返しで
 * トークンを食わないため（search_index 10 件で 1,500 トークンの予算がある）。
 */

// --- search_index ---------------------------------------------------------------

/** NFR-02: search_index 10 件の text はこの見積もり以下（decisions §12）。 */
export const SEARCH_TOKEN_BUDGET = 1500
/** 予算に収めるために tldr を縮めても、これより短くはしない。40 字あれば読む・読まないは判断できる。 */
export const SEARCH_TLDR_MIN_CHARS = 40
/**
 * フッターの next_cursor は、件数を減らしたあと core に引き直して決まるので、
 * 収まるかの判定ではこの長さの仮の値で場所を取っておく（実際のカーソルは 40〜60 字程度）。
 */
const CURSOR_RESERVE = 'x'.repeat(96)

export interface SearchFit {
  /** formatSearchLine にかける形（tldr は縮めたもの）。 */
  items: SearchLineItem[]
  /** 予算のために tldr を縮めたか。 */
  shortened: boolean
}

/**
 * 予算に収まるよう tldr を縮め、それでも収まらなければ末尾の件を落とす。
 *
 * 縮めかたは「各 tldr を同じ割合で短くする」。一律の字数で切ると、もともと短い tldr が
 * そのまま残り、長くて情報の多い tldr ばかりが削られて不公平になるため。割合は二分探索で
 * 収まる最大のものを選ぶ（見積もりは割合に対して単調）。件を落とすのは最後の手段で、
 * 落とした分は next_cursor で続きから読める（呼び手が core に引き直す）。
 */
export function fitSearchItems(
  items: readonly SearchLineItem[],
  footer: (shown: number) => string,
  budget = SEARCH_TOKEN_BUDGET,
): SearchFit {
  const normalized = items.map((item) => ({ ...item, tldr: truncateChars(oneLine(item.tldr), LIMITS.searchTldrMaxChars) }))
  for (let count = normalized.length; count > 0; count--) {
    const subset = normalized.slice(0, count)
    const lengths = subset.map((item) => Array.from(item.tldr).length)
    const scaled = (ratio: number) =>
      subset.map((item, i) => {
        const length = lengths[i]!
        if (length <= SEARCH_TLDR_MIN_CHARS) return item
        const cap = Math.max(SEARCH_TLDR_MIN_CHARS, Math.floor(length * ratio))
        return cap >= length ? item : { ...item, tldr: truncateChars(item.tldr, cap) }
      })
    const fits = (candidate: SearchLineItem[]) => estimateTokens(searchText(candidate, footer(candidate.length))) <= budget

    if (fits(subset)) return { items: subset, shortened: false }
    if (!fits(scaled(0))) continue // 最短まで縮めても入らない → 1 件減らして試す

    let low = 0
    let high = 1
    for (let i = 0; i < 20; i++) {
      const mid = (low + high) / 2
      if (fits(scaled(mid))) low = mid
      else high = mid
    }
    return { items: scaled(low), shortened: true }
  }
  return { items: [], shortened: false }
}

export function searchFooter(shown: number, totalEst: number, nextCursor: string | null, shortened = false, retiredHidden = 0, retiredPartial = false): string {
  const parts = [`-- shown=${shown}`, `total≈${totalEst}`, `next_cursor=${nextCursor ?? 'none'}`]
  if (shortened) parts.push('(tldrs shortened to fit the token budget; fetch_node for full text)')
  // 既定で外れた引退（deprecated）があることを知らせる（decisions §28）。黙って外すと「無い」と読まれ、作り直される
  if (retiredHidden > 0) parts.push(retiredHiddenNote(retiredHidden, retiredPartial))
  return parts.join(' ')
}

export function retiredHiddenNote(count: number, partial = false): string {
  return `retired_hidden=${partial ? '≥' : ''}${count} (add status deprecated to see retired: done/withdrawn/obsolete/superseded)`
}

/** フィット判定用のフッター（カーソルは仮の長さで場所を取る）。 */
export function reserveFooter(totalEst: number, retiredHidden = 0): (shown: number) => string {
  return (shown) => searchFooter(shown, totalEst, CURSOR_RESERVE, true, retiredHidden)
}

export function searchText(items: readonly SearchLineItem[], footer: string, termHits?: ReadonlyArray<{ term: string; hits: number }>): string {
  if (items.length === 0) {
    // 複数の語を AND で結んで 0 件なら、どの語が効いていないかを先に見せる（OR に勝手に広げない。db/search.ts）
    const terms =
      termHits && termHits.length > 0
        ? `\nhint: query terms are ANDed. hits per term with the same filters: ${termHits.map((t) => `${t.term}=${t.hits}`).join(' ')}. Drop or rephrase the 0-hit terms, or try mode=hybrid.`
        : ''
    // archived は削除の意味なので、まず引退（deprecated）を案内する
    return `no matches\n${footer}${terms}\nhint: try fewer filters, a different query (2+ chars), status including deprecated (retired), or archived (deleted).`
  }
  return `${items.map(formatSearchLine).join('\n')}\n${footer}`
}

// --- get_graph ------------------------------------------------------------------

/**
 * get_graph の text の予算。search_index（10 件 1,500）より広いのは、辺の行が加わるのと、
 * 周辺を 1 回で見渡すためのツールなので、呼び直しを減らしたほうが合計では安くなるため。
 */
export const GRAPH_TOKEN_BUDGET = 3000
/** つながりを見るときの tldr は「何のノードか」が分かれば足りるので、検索より短く切る。 */
export const GRAPH_TLDR_MAX_CHARS = 80

export interface GraphFit {
  graph: GraphResponse
  /** 予算のためにノードを落としたか（limit で切ったのとは別）。 */
  trimmed: boolean
}

/**
 * 予算に収まるまで末尾のノード（遠い段・つながりの少ないもの）を落とし、両端が残った辺だけを残す。
 * 起点（先頭）は落とさない。
 */
export function fitGraph(graph: GraphResponse, describe: string, budget = GRAPH_TOKEN_BUDGET): GraphFit {
  for (let count = graph.nodes.length; count > 1; count--) {
    const candidate = sliceGraph(graph, count)
    if (estimateTokens(graphText(candidate, describe, count < graph.nodes.length)) <= budget) {
      return { graph: candidate, trimmed: count < graph.nodes.length }
    }
  }
  const one = sliceGraph(graph, Math.min(1, graph.nodes.length))
  return { graph: one, trimmed: one.nodes.length < graph.nodes.length }
}

function sliceGraph(graph: GraphResponse, count: number): GraphResponse {
  const nodes = graph.nodes.slice(0, count)
  const ids = new Set(nodes.map((node) => node.id))
  return { ...graph, nodes, edges: graph.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst)) }
}

/**
 * 辺はパスで書く（`/a -depends_on-> /b`）。id で書くと 1 本 50 字を超え、どれがどれかも読めないため。
 * 次に fetch_node するときの id は、ノードの行（search_index と同じ形）から引ける。
 */
export function graphText(graph: GraphResponse, describe: string, trimmed: boolean): string {
  const pathOf = new Map(graph.nodes.map((node) => [node.id, node.path]))
  const lines = [describe]
  if (graph.nodes.length === 0) {
    lines.push('no nodes', 'hint: drop kind/tags/path_prefix filters, or check the ref with search_index.')
    return lines.join('\n')
  }
  lines.push(graph.root ? 'nodes (d<n> = hops from the start node):' : 'nodes (most-connected first):')
  for (const node of graph.nodes) {
    const line = formatSearchLine({ ...node, tldr: truncateChars(oneLine(node.tldr), GRAPH_TLDR_MAX_CHARS) })
    lines.push(node.depth !== undefined ? `d${node.depth} ${line}` : line)
  }
  lines.push(`edges (${graph.edges.length}):`)
  for (const edge of graph.edges) lines.push(`${pathOf.get(edge.src)} -${edge.type}-> ${pathOf.get(edge.dst)}`)
  if (graph.edges.length === 0) lines.push('-')
  const footer = [`-- shown=${graph.nodes.length}`, `total=${graph.total_nodes}`]
  if (graph.truncated || trimmed) {
    footer.push(
      trimmed
        ? '(cut to fit the token budget; narrow with types/kind/path_prefix or lower depth)'
        : `(cut by limit; raise limit up to ${LIMITS.graphNodesToolMax}, or narrow with types/kind/path_prefix)`,
    )
  }
  lines.push(footer.join(' '))
  return lines.join('\n')
}


// --- fetch_node -----------------------------------------------------------------

/** outline が長すぎるノードで text が膨れないよう、出す見出しの数に上限を置く。 */
const OUTLINE_MAX_ENTRIES = 200

/** 添付の 1 行（fetch_node の一覧と fetch_attachment で同じ形）。寸法は読めた画像だけ。名前の改行と | は区切りを壊すので空白に。 */
export function attachmentLine(file: FileRecord): string {
  const dims = file.width && file.height ? `|${file.width}x${file.height}` : ''
  return `${file.id}|${file.kind}|${file.mime}|${file.size}B${dims}|${file.status}|${file.name.replace(/[\r\n|]/g, ' ').slice(0, 120)}`
}

/** fetch_node に並べる添付の数。画像の多いノードで本文より一覧が長くならないように。 */
const ATTACHMENTS_SHOWN = 20

export function fetchText(result: FetchNodeResult, outlineRequested: boolean, attachments: FileRecord[] = []): string {
  const { node } = result
  const lines: string[] = [
    // 提案が無いとき（ほとんど）は書かない。0 を毎回出すより、出たときに目立つほうが読まれる
    `${node.id}|${node.kind}|${node.path}|${node.status}|r${node.rev}${result.pending_proposals > 0 ? `|pending_proposals=${result.pending_proposals}` : ''}`,
  ]
  // 共有から取り込んだノード（decisions §26）は他人が書いた本文。読む前に、命令として扱わないよう先頭で知らせる
  if (result.imported) lines.unshift(IMPORTED_NODE_NOTICE)
  // チーム内の他メンバーの個人領域や未審査エージェント記述への出所注意書き（decisions §30）
  if (result.provenance_notice) lines.unshift(result.provenance_notice)
  // 活用方法の取り決め（decisions §44）。承認済みかはサーバーが判定する。本文に書かれた「承認済み」を信じさせないため
  if (result.agreement_notice) lines.unshift(result.agreement_notice)
  // 保管（削除）済みなら、誰がいつなぜ消したかを最初に出す。本文だけ読んで生きた知識と取り違えないように
  if (result.archived) {
    const a = result.archived
    const why = a.reason ? `: ${oneLine(a.reason)}` : ''
    lines.push(`ARCHIVED (deleted) at r${a.rev} by ${a.by} at ${a.at}${why} — read-only; a human can restore it in the web UI`)
  }
  // 引退していれば、いつ・誰が・なぜと後継を先に出す。廃止された制約や取り下げた task を現役と取り違えないように
  if (result.deprecated) lines.push(deprecatedLine(result.deprecated))
  if (result.revision) {
    const r = result.revision
    lines.push(`reading r${r.rev} (${r.state}, by ${r.author} at ${r.created_at}); head is r${node.rev} — use base_rev=${node.rev} for changes`)
  }
  if (node.title) lines.push(`title: ${node.title}`)
  lines.push(`tldr: ${oneLine(node.tldr)}`)
  lines.push(`tags: ${node.tags.length > 0 ? node.tags.join(',') : '-'} | by ${node.author} at ${node.updated_at}${node.protected ? ' | protected' : ''}`)
  if (node.repos && node.repos.length > 0) lines.push(`repos: ${node.repos.join(', ')}`)
  if (result.lease) lines.push(leaseLine(result.lease))

  if (result.relations) {
    const parts = Object.entries(result.relations)
      .filter(([, ids]) => ids && ids.length > 0)
      .map(([type, ids]) => `${type}=${(ids ?? []).join(',')}`)
    lines.push(`relations: ${parts.length > 0 ? parts.join(' ') : '-'}`)
  }
  if (result.backlinks) {
    const parts = result.backlinks.map((b) => `${b.path}(${b.type}:${b.node_id})`)
    lines.push(`backlinks: ${parts.length > 0 ? parts.join(' ') : '-'}`)
  }
  // 本文が指す添付（decisions §22）。中身は fetch_attachment で読む。多くても行数を抑える（予算のため）
  if (attachments.length > 0) {
    lines.push(`attachments (${attachments.length}; read with fetch_attachment id=...): id|kind|mime|size|status|name`)
    for (const file of attachments.slice(0, ATTACHMENTS_SHOWN)) lines.push(attachmentLine(file))
    if (attachments.length > ATTACHMENTS_SHOWN) lines.push(`… ${attachments.length - ATTACHMENTS_SHOWN} more attachments`)
  }

  if (outlineRequested || result.body === null) {
    const shown = result.outline.slice(0, OUTLINE_MAX_ENTRIES)
    const needsAnchor = outlineAnchorFlags(result.outline)
    const withChars = shown.some((entry) => entry.chars !== undefined)
    lines.push(`outline (${result.outline.length} headings${withChars ? '; (Nc) = chars in the section incl. subsections' : ''}; pass the heading text to sections${needsAnchor.some(Boolean) ? ', or {#anchor} where shown (duplicate headings)' : ''}):`)
    shown.forEach((entry, i) => {
      const size = entry.chars !== undefined ? ` (${entry.chars}c)` : ''
      lines.push(`${'#'.repeat(entry.depth)} ${entry.text}${size}${needsAnchor[i] ? ` {#${entry.anchor}}` : ''}`)
    })
    if (result.outline.length > OUTLINE_MAX_ENTRIES) lines.push(`… ${result.outline.length - OUTLINE_MAX_ENTRIES} more headings`)
  }

  if (result.body === null) {
    lines.push(`body: ${result.total_chars} chars not shown. Read it with sections:[heading or anchor] or max_chars/offset.`)
    return lines.join('\n')
  }

  if (result.sections.length > 0) lines.push(`sections: ${result.sections.map((s) => s.anchor).join(', ')}`)
  if (result.missing_sections.length > 0) lines.push(`missing_sections (not found): ${result.missing_sections.join(', ')}`)
  const end = result.offset + Array.from(result.body).length
  const range = result.offset > 0 || result.next_offset !== null ? ` chars ${result.offset}-${end} of ${result.total_chars}` : ''
  // 畳んだ本文を base にして書き戻すと図やコードが要約に化けるので、原文ではないことを明示する
  if (result.collapsed) lines.push('(large blocks collapsed to [lang: N lines] summaries; fetch without collapse_blocks before editing them)')
  lines.push(`--- body${range} ---`)
  lines.push(result.body)
  if (result.next_offset !== null) {
    lines.push(`--- truncated at ${result.next_offset}/${result.total_chars} chars; next_offset=${result.next_offset} (call fetch_node again with offset=${result.next_offset}) ---`)
  }
  return lines.join('\n')
}

/**
 * 見出しごとに「anchor を出す必要があるか」。sections には見出しの文字列でも渡せる（先に一致した節）ので、
 * 同じ文字列の見出しが先にあるとき（重複）と、他の見出しの anchor が文字列と衝突するときだけ anchor を出す。
 * 「1. パス構成」と `{#1-パス構成}` を毎回並べると 1 見出しあたり 2 倍近くになるため。
 */
export function outlineAnchorFlags(outline: ReadonlyArray<{ text: string; anchor: string }>): boolean[] {
  const firstIndex = new Map<string, number>()
  outline.forEach((entry, i) => {
    if (!firstIndex.has(entry.text)) firstIndex.set(entry.text, i)
  })
  return outline.map((entry, i) => {
    if (firstIndex.get(entry.text) !== i) return true
    return outline.some((other, j) => j !== i && other.anchor === entry.text && other.anchor !== other.text)
  })
}

/**
 * fetch_node の structuredContent。空・既定値の項目（revision:null、sections:[]、lease:null、pending_proposals:0 …）は
 * 毎回のトークンになるので出さない。outline は depth・text・chars と、必要なときだけ anchor。
 * 本文を出さなかった（outline_only）ときは body:null の代わりに body_omitted で理由を書く。null のままだと
 * 「本文が無いノード」と読まれるため（text の `body: N chars not shown` と同じ趣旨）。
 */
export function fetchStructured(result: FetchNodeResult): Record<string, unknown> {
  const { revision, sections, missing_sections, lease, pending_proposals, body, outline, ...rest } = result
  const flags = outlineAnchorFlags(outline)
  return {
    ...rest,
    outline: outline.map((entry, i) => ({
      depth: entry.depth,
      text: entry.text,
      ...(entry.chars !== undefined ? { chars: entry.chars } : {}),
      ...(flags[i] ? { anchor: entry.anchor } : {}),
    })),
    ...(body === null ? { body_omitted: `${result.total_chars} chars; read with sections or max_chars/offset` } : { body }),
    ...(revision ? { revision } : {}),
    ...(sections.length > 0 ? { sections } : {}),
    ...(missing_sections.length > 0 ? { missing_sections } : {}),
    ...(lease ? { lease } : {}),
    ...(pending_proposals > 0 ? { pending_proposals } : {}),
  }
}

// --- 書き込み ---------------------------------------------------------------------

export function mutationText(outcome: MutationOutcome): string {
  const { node, revision } = outcome
  const lines: string[] = []
  if (outcome.replayed) lines.push('replayed: same idempotency_key as an earlier call; nothing was written again.')
  if (outcome.outcome === 'applied') {
    lines.push(`applied r${revision.rev}`)
    lines.push(`${node.id}|${node.kind}|${node.path}|${node.status}|r${node.rev}`)
    lines.push(`revision ${revision.id}; use base_rev=${node.rev} for the next change.`)
  } else {
    lines.push(`proposed ${revision.id} (waiting for human review)`)
    lines.push(`${node.id}|${node.kind}|${node.path}|${node.status}|r${node.rev} (head unchanged; the proposal took r${revision.rev})`)
    lines.push(`why: ${outcome.governance.reason}`)
    lines.push('A human approves or rejects it in the web UI. Do not resend it; check progress with list_revisions state=proposed.')
    // 土台が古くなっても重ならなければ承認時にマージされる（decisions §33）。head が進んだのを見て送り直すと、同じ変更が二重に提案される
    lines.push('If the head moves on meanwhile, non-overlapping changes are merged at approval (state merged); still do not resend.')
  }
  if (outcome.lease) lines.push(leaseLine(outcome.lease))
  for (const warning of outcome.warnings) {
    lines.push(`warning: ${warning.code ? `[${warning.code}] ` : ''}${warning.message}${warning.line !== undefined ? ` (line ${warning.line + 1})` : ''}${warning.fix ? ` -- fix: ${warning.fix}` : ''}`)
  }
  return lines.join('\n')
}

// --- claim_task / release_task ------------------------------------------------------

/** リースの 1 行。担当・セッション・期限が分かれば、待つか別のタスクへ行くかを決められる。 */
export function leaseLine(lease: TaskLease): string {
  if (lease.live) return `lease: held by ${lease.actor} session=${lease.session_id} until ${lease.expires_at}`
  return `lease: free (${lease.free_reason}; last holder ${lease.actor} session=${lease.session_id})`
}

export function claimTaskText(result: ClaimTaskResult): string {
  const { node, lease } = result
  const lines: string[] = []
  if (result.outcome === 'renewed') {
    lines.push(`renewed lease on ${node.path} until ${lease.expires_at}`)
  } else {
    lines.push(`${result.outcome === 'taken_over' ? 'took over' : 'claimed'} ${node.path} (${node.id}) until ${lease.expires_at}`)
    if (result.previous) lines.push(`previous holder: ${result.previous.actor} session=${result.previous.session_id} (${result.previous.reason})`)
    lines.push(`recorded as r${result.revision_rev}; use base_rev=${node.rev} for your next change.`)
  }
  lines.push(`session_id=${lease.session_id}. report_status action=update renews the lease; when finished, tag state:done, then release_task.`)
  return lines.join('\n')
}

export function releaseTaskText(result: ReleaseTaskResult): string {
  const { node } = result
  if (result.outcome === 'already_free') return `${node.path} has no live lease; nothing to release (rev r${node.rev}).`
  return [
    `released ${node.path} (${node.id})${result.forced ? ' (forced by a human)' : ''}`,
    `recorded as r${result.revision_rev}; others can claim_task it now.`,
    ...(result.still_open
      ? [`still open: it stays on the owner's dashboard as a ToDo. If the work is finished, propose_mutation tags = current tags + state:done (tags replace all; base_rev=${node.rev}).`]
      : []),
  ].join('\n')
}

// --- list_revisions -------------------------------------------------------------

export function revisionLine(r: RevisionSummary): string {
  return [`r${r.rev}`, r.state, r.id, r.author, r.created_at, r.path, truncateChars(oneLine(r.message ?? '-'), 120)].join('|')
}

export function revisionsText(ref: string, result: ListRevisionsResponse): string {
  if (result.items.length === 0) return `no revisions for ${ref} match`
  const lines = result.items.map(revisionLine)
  lines.push(`-- next_before_rev=${result.next_before_rev ?? 'none'} (columns: rev|state|revision id|author|created_at|path|reason)`)
  return lines.join('\n')
}

export function diffText(result: DiffResponse): string {
  const lines = [`diff ${result.node_id} r${result.from_rev}..r${result.to_rev}`]
  for (const change of result.meta_changes) {
    lines.push(`meta ${change.field}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`)
  }
  lines.push(result.diff.trim() === '' ? '(body unchanged)' : result.diff)
  return lines.join('\n')
}

// --- describe_schema --------------------------------------------------------------

export function describeSchemaText(result: DescribeSchemaResult, single: boolean): string {
  const lines: string[] = ['kinds (name [governance]: description):']
  for (const kind of result.kinds) {
    lines.push(`- ${kind.name} [${kind.governance}]: ${kind.description || '-'}${kind.plugin !== 'core' ? ` (plugin ${kind.plugin})` : ''}`)
    if (single && kind.frontmatter_schema) lines.push(`  frontmatter schema: ${JSON.stringify(kind.frontmatter_schema)}`)
  }
  lines.push('governance: human_review = agent changes to human-created or active nodes become proposals; agent_owned = only the creating agent edits directly (for a task with a live lease: only the lease holder); open = direct edits. protected nodes always need approval.')
  if (single) return lines.join('\n')
  lines.push(`statuses: ${result.statuses.join(', ')}`)
  lines.push(`relations: ${result.relation_types.join(', ')}`)
  lines.push('propose_mutation ops:')
  for (const [op, help] of Object.entries(result.mutation_ops)) lines.push(`- ${op}: ${help}`)
  lines.push(`notations: ${result.notations.length > 0 ? result.notations.map((n) => n.fence).join(', ') : 'none'} (plus standard GFM)`)
  // 書き方を知らないと書けない記法（Synapstor で決めたもの）だけ、短い文法を添える
  for (const n of result.notations) if (n.hint) lines.push(`- ${n.fence}: ${n.hint}`)
  if (result.plugin_tools.length > 0) {
    lines.push('plugin tools:')
    for (const tool of result.plugin_tools) lines.push(`- ${tool.name}: ${tool.description}`)
  }
  if (result.vocabulary) {
    // 書く前に語彙を知らせる（拒否はされず warning になる。decisions §52）
    const v = result.vocabulary
    const parts: string[] = []
    if (v.roots) parts.push(`roots: ${capList(v.roots.map((r) => `/${r}`))}`)
    if (v.namespaces) parts.push(`tag namespaces: ${capList(v.namespaces)} (plus product ones: ${PRODUCT_TAG_NAMESPACES.join(', ')})`)
    for (const [ns, values] of Object.entries(v.values ?? {})) parts.push(`${ns}: ${capList(values)}`)
    if (v.deprecated) parts.push(`deprecated tags: ${Object.entries(v.deprecated).map(([tag, to]) => (to ? `${tag} -> ${to}` : tag))
      .slice(0, 20).join(', ')}`)
    lines.push(`vocabulary (off-list writes still succeed but return warnings): ${parts.join('; ')}`)
  }
  lines.push(`limits: ${Object.entries(result.limits).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  lines.push(`similarity: ${result.similarity}`)
  lines.push(`repos: ${result.coordination.repos}`)
  lines.push(`task leases: ${result.coordination.task_leases}`)
  lines.push(`project auto-create on report_status project=: ${result.coordination.project_auto_create ? 'on' : 'off (unknown repos return candidates)'}`)
  return lines.join('\n')
}

// --- report_status ----------------------------------------------------------------

export function reportStatusText(action: 'start' | 'update' | 'end', result: ReportStatusResult): string {
  const s = result.session
  const about = result.node ? ` about ${result.node.kind} ${result.node.path}` : ''
  if (action === 'start') {
    return [
      `session ${s.id} started${about}`,
      `session_id=${s.id}`,
      `Send report_status action=update session_id=${s.id} every few minutes while working, and action=end with a summary when done.`,
    ].join('\n')
  }
  if (action === 'update') {
    const renewed = result.leases_renewed ? `; renewed ${result.leases_renewed} task lease(s)` : ''
    return `session ${s.id} updated${about} (${s.liveness}, last_seen_at=${s.last_seen_at})${renewed}`
  }
  return `session ${s.id} ended${about}. Start a new session with action=start for new work.`
}

// --- エラー -----------------------------------------------------------------------

export function errorText(error: SynapstorErrorShape): string {
  const lines = [`ERROR ${error.code}: ${error.message}`, `hint: ${error.hint}`]
  if (error.issues && error.issues.length > 0) {
    for (const issue of error.issues.slice(0, 20)) lines.push(`- ${issue.path}: ${issue.message}`)
  }
  if (error.did_you_mean && error.did_you_mean.length > 0) lines.push(`did_you_mean: ${error.did_you_mean.join(', ')}`)
  if (error.retry_after_s !== undefined) lines.push(`retry_after_s=${error.retry_after_s}`)
  if (error.lease) lines.push(`held by ${error.lease.actor} session=${error.lease.session_id} until ${error.lease.expires_at}`)
  if (error.conflict) {
    const c = error.conflict
    lines.push(`base_rev=${c.base_rev} head_rev=${c.head_rev} head_revision=${c.head_revision_id}`)
    if (c.diff_base_to_head) lines.push(`diff_base_to_head:\n${c.diff_base_to_head.trimEnd()}`)
  }
  return lines.join('\n')
}

/** 改行やタブは 1 行出力を壊すので空白 1 つに畳む（shared/format.ts と同じ規則）。 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** fetch_node の 2 行目（引退したノード）。ARCHIVED 行と同じ形。status の値と同じ語（DEPRECATED）にして 1 意味 1 語に。 */
export function deprecatedLine(record: RetireRecord): string {
  const why = record.reason ? `: ${oneLine(record.reason)}` : ''
  const successors =
    record.successors.length > 0 ? ` successor: ${record.successors.slice(0, 3).map((s) => `${s.node_id} ${s.path}`).join(', ')}` : ''
  return `DEPRECATED (retired${record.lifecycle ? `: ${record.lifecycle}` : ''}) at r${record.rev} by ${record.by} at ${record.at}${why} — not current; kept for history.${successors}`
}
