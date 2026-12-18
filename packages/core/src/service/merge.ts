import { RELATION_TYPES, type MergeConflictView, type Relations, type RevisionSnapshot } from '@synapstor/shared'
import { diffArrays } from '@synapstor/markdown-core'

/**
 * 承認時の自動マージ（2026-11-20 利用者の判断「重ならない時だけ自動マージ」）の本文の 3 方向マージ。
 *
 * base = 提案の土台の版、ours = 今の head、theirs = 提案。行単位で、片方だけが変えた範囲はその側を採る。
 * 衝突とみなすのは:
 * - 両側の変更範囲が重なる、または接する（同じ挿入点を含む）。git と同じく保守的にする。
 *   隣の行どうしの変更は、文としてはつながっていることが多く、黙ってつなぐと意味が崩れやすい
 * - 両側の変更が同じフェンス（コード・mermaid・wireframe）か同じ表の中にある。中身の行が離れていても、
 *   図や表は全体で 1 つの意味なので、片方ずつ採ると壊れた図・表ができる
 * ただし両側がまったく同じ変更をしたなら 1 回だけ採る（同じ直しが二重に入らないように）。
 *
 * 判定に迷うものは衝突に倒す。衝突なら今までどおり conflicted で、人かエージェントが作り直す。
 */

export interface MergeConflict {
  /** base の行番号（1 始まり）の範囲。人に「どこが重なったか」を見せる用。 */
  baseFrom: number
  baseTo: number
  reason: 'overlap' | 'same-block'
}

export type LineMerge = { ok: true; text: string } | { ok: false; conflicts: MergeConflict[] }

interface Hunk {
  /** base の [start, end) を lines で置き換える。start === end は挿入。 */
  start: number
  end: number
  lines: string[]
}

export function mergeText(base: string, ours: string, theirs: string): LineMerge {
  if (ours === theirs) return { ok: true, text: ours }
  if (base === ours) return { ok: true, text: theirs }
  if (base === theirs) return { ok: true, text: ours }
  const baseLines = splitLines(base)
  const a = hunksOf(baseLines, splitLines(ours))
  const b = hunksOf(baseLines, splitLines(theirs))
  const blocks = blockRanges(baseLines)

  const conflicts: MergeConflict[] = []
  const merged: Hunk[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    const x = a[i]
    const y = b[j]
    if (x && y && touches(x, y)) {
      if (sameHunk(x, y)) {
        merged.push(x)
      } else {
        conflicts.push({ baseFrom: Math.min(x.start, y.start) + 1, baseTo: Math.max(x.end, y.end, x.start + 1, y.start + 1), reason: 'overlap' })
      }
      i++
      j++
      continue
    }
    // 重ならない側の、先に来るほうを採る
    if (y === undefined || (x !== undefined && x.start < y.start)) {
      merged.push(x!)
      i++
    } else {
      merged.push(y)
      j++
    }
  }

  // 同じフェンス・表の中を両側が触っていたら衝突
  for (const block of blocks) {
    const inA = a.filter((h) => within(h, block))
    const inB = b.filter((h) => within(h, block))
    const identical = inA.length === inB.length && inA.every((h) => inB.some((k) => sameHunk(h, k)))
    if (inA.length > 0 && inB.length > 0 && !identical) {
      if (!conflicts.some((c) => c.baseFrom - 1 >= block.start && c.baseTo <= block.end)) {
        conflicts.push({ baseFrom: block.start + 1, baseTo: block.end, reason: 'same-block' })
      }
    }
  }
  if (conflicts.length > 0) return { ok: false, conflicts: conflicts.sort((p, q) => p.baseFrom - q.baseFrom) }

  const out: string[] = []
  let at = 0
  for (const h of merged) {
    out.push(...baseLines.slice(at, h.start), ...h.lines)
    at = h.end
  }
  out.push(...baseLines.slice(at))
  return { ok: true, text: out.join('') }
}

/** 行に分ける。改行は行に残す（末尾の改行の有無をそのまま保つため）。 */
function splitLines(text: string): string[] {
  if (text === '') return []
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

function hunksOf(base: string[], other: string[]): Hunk[] {
  const hunks: Hunk[] = []
  let at = 0
  let current: Hunk | null = null
  for (const part of diffArrays(base, other)) {
    if (!part.added && !part.removed) {
      if (current) hunks.push(current)
      current = null
      at += part.count ?? part.value.length
      continue
    }
    current ??= { start: at, end: at, lines: [] }
    if (part.removed) {
      at += part.count ?? part.value.length
      current.end = at
    } else {
      current.lines.push(...part.value)
    }
  }
  if (current) hunks.push(current)
  return hunks
}

/** 重なる・接する（挿入点が相手の範囲の端にある場合も含む）。 */
function touches(x: Hunk, y: Hunk): boolean {
  return x.start <= y.end && y.start <= x.end
}

function sameHunk(x: Hunk, y: Hunk): boolean {
  return x.start === y.start && x.end === y.end && x.lines.length === y.lines.length && x.lines.every((line, k) => line === y.lines[k])
}

function within(h: Hunk, block: { start: number; end: number }): boolean {
  // 挿入（start === end）はブロックの内側の位置にあるときだけ中とみなす
  return h.start < block.end && h.end > block.start ? true : h.start === h.end && h.start > block.start && h.start < block.end
}

/** base の中のフェンス（``` / ~~~）と表（| で始まる連続した行）の行範囲 [start, end)。 */
function blockRanges(lines: string[]): Array<{ start: number; end: number }> {
  const blocks: Array<{ start: number; end: number }> = []
  let fence: { marker: string; start: number } | null = null
  let table: number | null = null
  lines.forEach((raw, index) => {
    const line = raw.replace(/\r?\n$/, '')
    if (fence) {
      if (line.trimStart().startsWith(fence.marker)) {
        blocks.push({ start: fence.start, end: index + 1 })
        fence = null
      }
      return
    }
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (open) {
      if (table !== null) blocks.push({ start: table, end: index })
      table = null
      fence = { marker: open[1]!, start: index }
      return
    }
    if (/^\s*\|/.test(line)) {
      table ??= index
    } else if (table !== null) {
      blocks.push({ start: table, end: index })
      table = null
    }
  })
  if (fence !== null) blocks.push({ start: (fence as { start: number }).start, end: lines.length })
  if (table !== null) blocks.push({ start: table, end: lines.length })
  return blocks
}

/**
 * 本文以外の欄の 3 方向。片方だけが変えたらその側、両側が同じ値ならそれ、違えば衝突。
 * 値は JSON で比べる（配列の tags・relations は全体で 1 つの値。集合としてのマージはしない）。
 */
export function mergeField<T>(base: T, ours: T, theirs: T): { ok: true; value: T } | { ok: false } {
  const key = (v: T) => JSON.stringify(v ?? null)
  if (key(ours) === key(theirs)) return { ok: true, value: ours }
  if (key(base) === key(ours)) return { ok: true, value: theirs }
  if (key(base) === key(theirs)) return { ok: true, value: ours }
  return { ok: false }
}

export type SnapshotMerge =
  | {
      ok: true
      snapshot: RevisionSnapshot
      /** 両側が本文を変え、行の 3 方向マージで合わせた（意味まで噛み合うかは人が見る）。 */
      bodyMergedBothSides: boolean
      /** tldr を片側から採った結果、もう片側の本文の変更を tldr が言い表していないかもしれない。 */
      tldrMayBeStale: boolean
    }
  | { ok: false; conflicts: MergeConflictView[] }

/**
 * スナップショット全体の 3 方向マージ。base = 提案の土台、ours = 今の head、theirs = 提案。
 *
 * 本文は mergeText、欄は mergeField。tags は配列全体、relations は種類ごとに 1 つの値として扱う
 * （集合として和を取ると、片側が意図して外したものが戻ってくるため）。
 * 次は中身が噛み合っても衝突にする:
 * - path がどちらかで変わった（移動はリンクの書き換えを伴い、マージで黙って動かすには影響が大きい）
 * - head 側で protected・status・kind が変わった（保護・引退・保管の判断は、その前に出た提案に
 *   上書きさせない。setProtected の版を積む理由と同じ）
 * - head が保管済み
 */
export function mergeSnapshots(base: RevisionSnapshot, ours: RevisionSnapshot, theirs: RevisionSnapshot): SnapshotMerge {
  const conflicts: MergeConflictView[] = []
  if (ours.status === 'archived') {
    conflicts.push({ field: 'status', reason: 'archived', message: 'ノードは保管済みです' })
  }
  if (base.path !== ours.path || base.path !== theirs.path) {
    conflicts.push({ field: 'path', reason: 'path-changed', message: 'パスが変わっています（移動はマージしません）' })
  }
  if (base.kind !== ours.kind || base.kind !== theirs.kind) {
    conflicts.push({ field: 'kind', reason: 'head-changed', message: '種類が変わっています' })
  }
  if (base.protected !== ours.protected) {
    conflicts.push({ field: 'protected', reason: 'head-changed', message: '提案のあとに保護が切り替わりました' })
  }
  if (base.status !== ours.status && ours.status !== 'archived') {
    conflicts.push({ field: 'status', reason: 'head-changed', message: '提案のあとに状態が変わりました' })
  }

  const body = mergeText(base.body, ours.body, theirs.body)
  if (!body.ok) {
    for (const c of body.conflicts) {
      conflicts.push({
        field: 'body',
        reason: c.reason,
        base_from: c.baseFrom,
        base_to: c.baseTo,
        message: c.reason === 'same-block' ? '同じ図・表・コードの中を両側が変えています' : '同じところを両側が変えています',
      })
    }
  }

  const field = <K extends 'title' | 'tldr' | 'tags'>(name: K) => {
    const merged = mergeField(base[name], ours[name], theirs[name])
    if (!merged.ok) conflicts.push({ field: name, reason: 'both-changed', message: `${FIELD_LABELS[name]}を両側が別の値に変えています` })
    return merged.ok ? merged.value : undefined
  }
  const title = field('title')
  const tldr = field('tldr')
  const tags = field('tags')
  const repos = mergeField(base.repos ?? [], ours.repos ?? [], theirs.repos ?? [])
  if (!repos.ok) conflicts.push({ field: 'repos', reason: 'both-changed', message: 'リポジトリを両側が別の値に変えています' })
  const relations: Relations = {}
  for (const type of RELATION_TYPES) {
    const merged = mergeField(base.relations[type] ?? [], ours.relations[type] ?? [], theirs.relations[type] ?? [])
    if (!merged.ok) {
      conflicts.push({ field: 'relations', reason: 'both-changed', message: `つながり（${type}）を両側が別の値に変えています` })
    } else if (merged.value.length > 0) {
      relations[type] = merged.value
    }
  }

  if (conflicts.length > 0 || !body.ok || tldr === undefined || tags === undefined) return { ok: false, conflicts }

  const snapshot: RevisionSnapshot = {
    path: ours.path,
    kind: ours.kind,
    tldr,
    tags,
    status: theirs.status,
    relations,
    protected: ours.protected,
    body: body.text,
    ...(title !== undefined ? { title } : {}),
    ...(repos.ok && repos.value.length > 0 ? { repos: repos.value } : {}),
  }
  const oursBody = ours.body !== base.body
  const theirsBody = theirs.body !== base.body
  const bodyMergedBothSides = oursBody && theirsBody && ours.body !== theirs.body
  // tldr が片側のものでも、もう片側が本文を変えていれば、その変更は tldr に書かれていない
  const tldrFrom = tldr === theirs.tldr && tldr !== base.tldr ? 'theirs' : tldr === ours.tldr && tldr !== base.tldr ? 'ours' : 'base'
  const tldrMayBeStale = (tldrFrom === 'theirs' && oursBody) || (tldrFrom === 'ours' && theirsBody) || (tldrFrom === 'base' && (oursBody || theirsBody) && bodyMergedBothSides)
  return { ok: true, snapshot, bodyMergedBothSides, tldrMayBeStale }
}

const FIELD_LABELS = { title: '題', tldr: '要約（tldr）', tags: 'タグ' } as const
