import { parse, parseInline, partsToText, type Block } from '@synapstor/markdown-core'

/**
 * 表の並べ替え・絞り込みの規則（DOM を使わない部分。decisions §41）。
 *
 * 画面（tableControls.ts）はこの TS の関数を使い、書き出す HTML の script（tableExportScript.ts）は
 * 同じ規則を ES5 の文字列（TABLE_CORE_JS）で持つ。書き出しは CSP の hash 1 本の script しか動かせず、
 * バンドルした関数を文字列にすると minify で中身が変わって hash が合わなくなるため、二重に持つしかない。
 * tableSort.test.ts が両方を同じ事例に掛けて結果が一致することを確かめる。片方を直したらもう片方も直す。
 *
 * 規則を数値・日付・文字列・空欄の 4 つに絞っているのは、二重に持つ分を小さく保つため（万・億や単位の換算はしない）。
 */

/** 並べ替えの向き。null は原文の順。 */
export type SortDir = 'asc' | 'desc' | null

/** 列の型。列の中の空欄でないセルがすべて読めたときだけ数値・日付にする（セルごとに型を混ぜない）。 */
export type ColumnKind = 'number' | 'date' | 'text'

/** 道具を出す表の行数（見出しを除く）。少ない表は見渡せるので出さない。多すぎる表は重くなるので出さない。 */
export const TABLE_TOOLS_MIN_ROWS = 5
export const TABLE_TOOLS_MAX_ROWS = 2000

/** セルの文字をそろえる。全角の数字・記号を半角に（NFKC）、空白を 1 つに、前後を落とす。 */
export function normalizeCell(text: string): string {
  const s = typeof text.normalize === 'function' ? text.normalize('NFKC') : text
  return s.replace(/\s+/g, ' ').trim()
}

/** 空欄（何も無い・ダッシュだけ）。並べ替えではどちらの向きでも最後に置く。 */
export function isBlankCell(norm: string): boolean {
  return norm === '' || /^[-‐‑‒–—―−]+$/.test(norm)
}

const NUMBER_RE = /^([+\-−▲△])?\s*([¥$€£])?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*([^\d\s.,]{0,4})$/
const DATE_RE = /^(\d{4})[-/.年](\d{1,2})(?:[-/.月](\d{1,2})日?)?(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/

/** 数値として読む。単位（末尾 4 文字まで）は値と別に返す（単位が混ざった列は数値として比べない）。 */
export function parseNumberCell(norm: string): { value: number; unit: string } | null {
  const m = NUMBER_RE.exec(norm)
  if (!m) return null
  const value = parseFloat(m[3]!.replace(/,/g, '') + (m[4] ?? ''))
  const negative = m[1] === '-' || m[1] === '−' || m[1] === '▲' || m[1] === '△'
  return { value: negative ? -value : value, unit: (m[2] ?? '') + (m[5] ?? '') }
}

/** 日付として読む。Date.parse は使わず年月日時分秒を並べた整数にする（ブラウザやタイムゾーンで揺れないように）。 */
export function parseDateCell(norm: string): number | null {
  const m = DATE_RE.exec(norm)
  if (!m) return null
  const mo = parseInt(m[2]!, 10)
  const d = m[3] ? parseInt(m[3], 10) : 0
  if (mo < 1 || mo > 12 || d > 31) return null
  const parts = [parseInt(m[1]!, 10), mo, d, m[4] ? parseInt(m[4], 10) : 0, m[5] ? parseInt(m[5], 10) : 0, m[6] ? parseInt(m[6], 10) : 0]
  return parts.reduce((acc, n, i) => (i === 0 ? n : acc * 100 + n), 0)
}

/** 列の型を決める。空欄だけの列は文字列。 */
export function columnKind(norms: string[]): ColumnKind {
  const filled = norms.filter((s) => !isBlankCell(s))
  if (filled.length === 0) return 'text'
  if (filled.every((s) => parseDateCell(s) !== null)) return 'date'
  let unit: string | null = null
  const numeric = filled.every((s) => {
    const n = parseNumberCell(s)
    if (!n) return false
    if (unit === null) unit = n.unit
    return n.unit === unit
  })
  return numeric ? 'number' : 'text'
}

let collator: Intl.Collator | null = null
function textCompare(a: string, b: string): number {
  collator ??= new Intl.Collator('ja', { numeric: true })
  return collator.compare(a, b)
}

/**
 * 1 列の文字から並び順（元の行の番号の並び）を返す。同じ値は元の順（安定）、空欄は向きに依らず最後。
 * dir が null なら元の順。
 */
export function sortOrder(cells: string[], dir: SortDir): number[] {
  const index = cells.map((_, i) => i)
  if (!dir) return index
  const norms = cells.map(normalizeCell)
  const kind = columnKind(norms)
  const keys = norms.map((s) => (isBlankCell(s) ? null : kind === 'number' ? parseNumberCell(s)!.value : kind === 'date' ? parseDateCell(s)! : s))
  const sign = dir === 'asc' ? 1 : -1
  return index.sort((a, b) => {
    const ka = keys[a]!
    const kb = keys[b]!
    if (ka === null || kb === null) return ka === kb ? a - b : ka === null ? 1 : -1
    const c = typeof ka === 'number' && typeof kb === 'number' ? ka - kb : textCompare(String(ka), String(kb))
    return c !== 0 ? sign * c : a - b
  })
}

/** 絞り込みの語に分ける。そろえて小文字にし、空白で区切る（正規表現にはしない）。 */
export function filterTerms(query: string): string[] {
  return normalizeCell(query).toLowerCase().split(' ').filter(Boolean)
}

/** 行がすべての語を含むか（部分一致の AND）。cells は行のすべてのセルの文字。 */
export function rowMatches(cells: string[], terms: string[]): boolean {
  if (terms.length === 0) return true
  const text = cells.map((c) => normalizeCell(c).toLowerCase()).join('\u0001')
  return terms.every((t) => text.indexOf(t) >= 0)
}

/**
 * TABLE_CORE_JS: 上の規則の ES5 版（書き出す HTML の script に連結する）。
 * 文字 1 つでも変えると書き出しの CSP hash が変わる（shareHtml.test.ts・shareSlidesHtml.test.ts が値を示す）。
 * 定義するのは tsNorm・tsBlank・tsNum・tsDate・tsKind・tsOrder・tsTerms・tsMatch の 8 つ（script の中の関数）。
 */
export const TABLE_CORE_JS = `function tsNorm(t) {
    var s = t.normalize ? t.normalize('NFKC') : t;
    return s.replace(/\\s+/g, ' ').replace(/^ | $/g, '');
  }
  function tsBlank(s) { return s === '' || /^[-‐‑‒–—―−]+$/.test(s); }
  function tsNum(s) {
    var m = /^([+\\-−▲△])?\\s*([¥$€£])?\\s*(\\d{1,3}(?:,\\d{3})+|\\d+)(\\.\\d+)?\\s*([^\\d\\s.,]{0,4})$/.exec(s);
    if (!m) return null;
    var v = parseFloat(m[3].replace(/,/g, '') + (m[4] || ''));
    var neg = m[1] === '-' || m[1] === '−' || m[1] === '▲' || m[1] === '△';
    return { value: neg ? -v : v, unit: (m[2] || '') + (m[5] || '') };
  }
  function tsDate(s) {
    var m = /^(\\d{4})[-/.年](\\d{1,2})(?:[-/.月](\\d{1,2})日?)?(?:[ T](\\d{1,2}):(\\d{2})(?::(\\d{2}))?)?$/.exec(s);
    if (!m) return null;
    var mo = parseInt(m[2], 10), d = m[3] ? parseInt(m[3], 10) : 0;
    if (mo < 1 || mo > 12 || d > 31) return null;
    var p = [mo, d, m[4] ? parseInt(m[4], 10) : 0, m[5] ? parseInt(m[5], 10) : 0, m[6] ? parseInt(m[6], 10) : 0];
    var v = parseInt(m[1], 10);
    for (var i = 0; i < p.length; i++) v = v * 100 + p[i];
    return v;
  }
  function tsKind(norms) {
    var filled = [], i, unit = null;
    for (i = 0; i < norms.length; i++) if (!tsBlank(norms[i])) filled.push(norms[i]);
    if (!filled.length) return 'text';
    var date = true;
    for (i = 0; i < filled.length; i++) if (tsDate(filled[i]) === null) { date = false; break; }
    if (date) return 'date';
    for (i = 0; i < filled.length; i++) {
      var n = tsNum(filled[i]);
      if (!n) return 'text';
      if (unit === null) unit = n.unit;
      if (n.unit !== unit) return 'text';
    }
    return 'number';
  }
  var tsCollator = null;
  function tsOrder(cells, dir) {
    var idx = [], norms = [], keys = [], i;
    for (i = 0; i < cells.length; i++) { idx.push(i); norms.push(tsNorm(cells[i])); }
    if (!dir) return idx;
    var kind = tsKind(norms);
    if (!tsCollator) tsCollator = new Intl.Collator('ja', { numeric: true });
    for (i = 0; i < norms.length; i++) {
      var s = norms[i];
      keys.push(tsBlank(s) ? null : kind === 'number' ? tsNum(s).value : kind === 'date' ? tsDate(s) : s);
    }
    var sign = dir === 'asc' ? 1 : -1;
    return idx.sort(function (a, b) {
      var ka = keys[a], kb = keys[b];
      if (ka === null || kb === null) return ka === kb ? a - b : ka === null ? 1 : -1;
      var c = typeof ka === 'number' && typeof kb === 'number' ? ka - kb : tsCollator.compare(String(ka), String(kb));
      return c !== 0 ? sign * c : a - b;
    });
  }
  function tsTerms(q) {
    var parts = tsNorm(q).toLowerCase().split(' '), out = [];
    for (var i = 0; i < parts.length; i++) if (parts[i]) out.push(parts[i]);
    return out;
  }
  function tsMatch(cells, terms) {
    if (!terms.length) return true;
    var all = [];
    for (var i = 0; i < cells.length; i++) all.push(tsNorm(cells[i]).toLowerCase());
    var text = all.join('\\u0001');
    for (var j = 0; j < terms.length; j++) if (text.indexOf(terms[j]) < 0) return false;
    return true;
  }`

/** 表を見分ける印。見出しの文字（そろえたもの）と本文の行数。本文に反映するとき、画面の表と原文の表を突き合わせる。 */
export interface TableSignature {
  headers: string[]
  rowCount: number
  /** 同じ印の表が前に何個あるか（0 始まり）。同じ見出しの表が 2 つあっても取り違えない。 */
  ordinal: number
}

export function signatureKey(headers: string[], rowCount: number): string {
  return `${rowCount}\u0001${headers.map(normalizeCell).join('\u0001')}`
}

/** 見出しのセル（原文の Markdown）を画面の文字に近づける（リンク・強調の記号を落とす）。 */
export function headerText(markdown: string): string {
  return normalizeCell(partsToText(parseInline(markdown)))
}

export function collectTables(blocks: Block[], out: Block[]): void {
  for (const b of blocks) {
    if (b.type === 'tbl') out.push(b)
    if (b.children) collectTables(b.children, out)
  }
}

/**
 * 画面で並べた順を原文に書き戻す（「この並びを本文に反映」）。行を入れ替えるだけで、セルの中身は 1 文字も変えない。
 * order は本文の行（見出しを除く）の元の番号を新しい順に並べたもの。
 * 原文の中で表を見つけられない・行が合わないときは null（呼び手は「反映できません」と伝える）。
 */
export function reorderTableRows(markdown: string, sig: TableSignature, order: number[]): string | null {
  const doc = parse(markdown)
  const tables: Block[] = []
  collectTables(doc.blocks, tables)
  const want = signatureKey(sig.headers, sig.rowCount)
  const matches = tables.filter((t) => {
    const rows = t.rows ?? []
    return rows.length - 1 === sig.rowCount && signatureKey((rows[0] ?? []).map(headerText), rows.length - 1) === want
  })
  const table = matches[sig.ordinal]
  if (!table || table.line === undefined || !table.rawRows) return null
  const n = sig.rowCount
  if (order.length !== n || [...order].sort((a, b) => a - b).some((v, i) => v !== i)) return null

  // Block.line は front matter を除いた本文の行。原文全体の行に直し、各行が表の原文を含むことを確かめてから入れ替える
  // （引用の `> ` やリストの字下げは行ごと動かすので、そのまま残る）
  const newline = markdown.includes('\r\n') ? '\r\n' : '\n'
  const lines = markdown.split(/\r?\n/)
  const start = doc.bodyLine + table.line
  if (table.rawRows.length !== n + 2) return null
  for (let i = 0; i < n + 2; i++) {
    const line = lines[start + i]
    if (line === undefined || !line.includes(table.rawRows[i]!.trim())) return null
  }
  const body = lines.slice(start + 2, start + 2 + n)
  const next = [...lines.slice(0, start + 2), ...order.map((i) => body[i]!), ...lines.slice(start + 2 + n)]
  return next.join(newline)
}
