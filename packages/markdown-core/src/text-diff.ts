/*! Adapted from jsdiff, Copyright (c) 2009-2015 Kevin Decker. @license BSD-3-Clause (licenses/jsdiff.txt) */
/**
 * 行単位の差分と unified diff（作る・読む・当てる）。Node（core）とブラウザ（web）で同じものを使う。
 * 以前は `diff`（jsdiff）に頼っていたが、使っていたのはこの 5 関数だけなので持つことにした。
 * 振る舞いは jsdiff 9 に合わせてある（エージェントの patch(diff) の受け入れ方と、版の差分の見た目を変えないため）。
 * jsdiff（Copyright (c) 2009-2015 Kevin Decker、BSD 3-Clause）を元にしている。許諾文は licenses/jsdiff.txt。
 */

export interface Change<T> {
  value: T
  count: number
  added: boolean
  removed: boolean
}

interface Component {
  count: number
  added: boolean
  removed: boolean
  previous: Component | undefined
}

interface Path {
  oldPos: number
  last: Component | undefined
}

/**
 * Myers の O(ND) 差分。対角線ごとに最も遠くまで進んだ道だけを持つ。
 * 同じ長さの道が 2 本あるときは「消す」を先に選ぶ（jsdiff と同じ。差分の見た目をそろえるため）。
 */
function myers<T>(oldTokens: readonly T[], newTokens: readonly T[]): Component[] {
  const oldLen = oldTokens.length
  const newLen = newTokens.length

  const extend = (path: Path, diagonal: number): number => {
    let oldPos = path.oldPos
    let newPos = oldPos - diagonal
    let common = 0
    while (newPos + 1 < newLen && oldPos + 1 < oldLen && oldTokens[oldPos + 1] === newTokens[newPos + 1]) {
      oldPos++
      newPos++
      common++
    }
    if (common) path.last = { count: common, added: false, removed: false, previous: path.last }
    path.oldPos = oldPos
    return newPos
  }
  const step = (path: Path, added: boolean, removed: boolean, oldInc: number): Path => {
    const last = path.last
    if (last && last.added === added && last.removed === removed) {
      return { oldPos: path.oldPos + oldInc, last: { count: last.count + 1, added, removed, previous: last.previous } }
    }
    return { oldPos: path.oldPos + oldInc, last: { count: 1, added, removed, previous: last } }
  }
  const unwind = (last: Component | undefined): Component[] => {
    const out: Component[] = []
    for (let c = last; c; c = c.previous) out.push(c)
    return out.reverse()
  }

  const best: (Path | undefined)[] = []
  best[0] = { oldPos: -1, last: undefined }
  let newPos = extend(best[0], 0)
  if (best[0].oldPos + 1 >= oldLen && newPos + 1 >= newLen) return unwind(best[0].last)

  let minDiagonal = -Infinity
  let maxDiagonal = Infinity
  for (let editLength = 1; editLength <= oldLen + newLen; editLength++) {
    for (let diagonal = Math.max(minDiagonal, -editLength); diagonal <= Math.min(maxDiagonal, editLength); diagonal += 2) {
      const removePath = best[diagonal - 1]
      const addPath = best[diagonal + 1]
      if (removePath) best[diagonal - 1] = undefined
      let canAdd = false
      if (addPath) {
        const addNewPos = addPath.oldPos - diagonal
        canAdd = addNewPos >= 0 && addNewPos < newLen
      }
      const canRemove = !!removePath && removePath.oldPos + 1 < oldLen
      if (!canAdd && !canRemove) {
        best[diagonal] = undefined
        continue
      }
      const path = !canRemove || (canAdd && removePath!.oldPos < addPath!.oldPos) ? step(addPath!, true, false, 0) : step(removePath!, false, true, 1)
      newPos = extend(path, diagonal)
      if (path.oldPos + 1 >= oldLen && newPos + 1 >= newLen) return unwind(path.last)
      best[diagonal] = path
      if (path.oldPos + 1 >= oldLen) maxDiagonal = Math.min(maxDiagonal, diagonal - 1)
      if (newPos + 1 >= newLen) minDiagonal = Math.max(minDiagonal, diagonal + 1)
    }
  }
  return [] // 到達しない（editLength = oldLen + newLen で必ず終わる）
}

function build<T, V>(components: Component[], oldTokens: readonly T[], newTokens: readonly T[], join: (tokens: T[]) => V): Change<V>[] {
  let oldPos = 0
  let newPos = 0
  return components.map(({ count, added, removed }) => {
    let value: V
    if (removed) {
      value = join(oldTokens.slice(oldPos, oldPos + count))
      oldPos += count
    } else {
      value = join(newTokens.slice(newPos, newPos + count))
      newPos += count
      if (!added) oldPos += count
    }
    return { value, count, added, removed }
  })
}

/** 配列の要素どうしを === で比べた差分。 */
export function diffArrays<T>(oldArr: readonly T[], newArr: readonly T[]): Change<T[]>[] {
  return build(myers(oldArr, newArr), oldArr, newArr, (tokens) => tokens)
}

/** 行に分ける。改行（\n か \r\n）は行の末尾に残す（末尾の改行の有無を差分に出すため）。 */
function tokenizeLines(text: string): string[] {
  const parts = text.split(/(\n|\r\n)/)
  if (!parts[parts.length - 1]) parts.pop()
  const lines: string[] = []
  parts.forEach((part, k) => {
    if (k % 2) lines[lines.length - 1] += part
    else lines.push(part)
  })
  return lines.filter((line) => line !== '')
}

/** 行単位の差分。value は改行込みの行をつないだ文字列。 */
export function diffLines(oldStr: string, newStr: string): Change<string>[] {
  const oldTokens = tokenizeLines(oldStr)
  const newTokens = tokenizeLines(newStr)
  return build(myers(oldTokens, newTokens), oldTokens, newTokens, (tokens) => tokens.join(''))
}

export interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** 先頭が ' ' '+' '-' '\' の行（改行は含まない）。 */
  lines: string[]
}

export interface ParsedPatch {
  oldFileName?: string
  newFileName?: string
  oldHeader?: string
  newHeader?: string
  hunks: Hunk[]
}

const NO_NEWLINE = '\\ No newline at end of file'
const UNDERLINE = '==================================================================='

/**
 * 2 つの文字列の unified diff。jsdiff の createTwoFilesPatch と同じ形
 * （`===` の線、`---`/`+++`、`@@ -a,b +c,d @@`、末尾に改行が無い行の後ろに `\ No newline at end of file`）。
 */
export function createTwoFilesPatch(
  oldFileName: string,
  newFileName: string,
  oldStr: string,
  newStr: string,
  oldHeader?: string,
  newHeader?: string,
  options: { context?: number } = {},
): string {
  const context = options.context ?? 4
  const changes: (Change<string> & { lines?: string[] })[] = diffLines(oldStr, newStr)
  changes.push({ value: '', count: 0, added: false, removed: false, lines: [] }) // 後始末を簡単にするための番兵
  const linesOf = (c: Change<string> & { lines?: string[] }) => (c.lines ??= c.value === '' ? [] : (c.value.match(/[^\n]*\n|[^\n]+$/g) ?? []))
  const asContext = (lines: string[]) => lines.map((line) => ` ${line}`)

  const hunks: Hunk[] = []
  let oldRangeStart = 0
  let newRangeStart = 0
  let range: string[] = []
  let oldLine = 1
  let newLine = 1
  for (let k = 0; k < changes.length; k++) {
    const current = changes[k]!
    const lines = linesOf(current)
    if (current.added || current.removed) {
      if (!oldRangeStart) {
        const prev = changes[k - 1]
        oldRangeStart = oldLine
        newRangeStart = newLine
        if (prev) {
          range = context > 0 ? asContext(linesOf(prev).slice(-context)) : []
          oldRangeStart -= range.length
          newRangeStart -= range.length
        }
      }
      for (const line of lines) range.push((current.added ? '+' : '-') + line)
      if (current.added) newLine += lines.length
      else oldLine += lines.length
    } else {
      if (oldRangeStart) {
        if (lines.length <= context * 2 && k < changes.length - 2) {
          range.push(...asContext(lines))
        } else {
          const contextSize = Math.min(lines.length, context)
          range.push(...asContext(lines.slice(0, contextSize)))
          hunks.push({
            oldStart: oldRangeStart,
            oldLines: oldLine - oldRangeStart + contextSize,
            newStart: newRangeStart,
            newLines: newLine - newRangeStart + contextSize,
            lines: range,
          })
          oldRangeStart = 0
          newRangeStart = 0
          range = []
        }
      }
      oldLine += lines.length
      newLine += lines.length
    }
  }

  const out: string[] = []
  if (oldFileName === newFileName) out.push(`Index: ${oldFileName}`)
  out.push(UNDERLINE)
  out.push(`--- ${oldFileName}${oldHeader ? `\t${oldHeader}` : ''}`)
  out.push(`+++ ${newFileName}${newHeader ? `\t${newHeader}` : ''}`)
  for (const hunk of hunks) {
    const oldStart = hunk.oldLines === 0 ? hunk.oldStart - 1 : hunk.oldStart
    const newStart = hunk.newLines === 0 ? hunk.newStart - 1 : hunk.newStart
    out.push(`@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`)
    for (const line of hunk.lines) {
      if (line.endsWith('\n')) out.push(line.slice(0, -1))
      else out.push(line, NO_NEWLINE)
    }
  }
  return `${out.join('\n')}\n`
}

const DIFF_HEADER = /^(?:diff --git |Index:\s|diff(?: -r \w+)+\s)/
const FILE_HEADER = /^(---|\+\+\+)\s/
const HUNK_HEADER = /^@@\s/
const HUNK_RANGE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/**
 * unified diff を読む。ファイルの見出し（`diff --git`・`Index:`・`---`/`+++`）は任意。
 * hunk の行数が見出しと合わないときは投げる（jsdiff と同じ。壊れた diff を黙って当てないため）。
 */
export function parsePatch(uniDiff: string): ParsedPatch[] {
  const lines = uniDiff.split('\n')
  const list: ParsedPatch[] = []
  let i = 0

  const fileHeader = (index: ParsedPatch) => {
    const match = FILE_HEADER.exec(lines[i]!)
    if (!match) return
    const [name = '', header = ''] = lines[i]!.substring(3).trim().split('\t', 2)
    if (match[1] === '---') {
      index.oldFileName = name
      index.oldHeader = header.trim()
    } else {
      index.newFileName = name
      index.newHeader = header.trim()
    }
    i++
  }

  const hunk = (): Hunk => {
    const headerAt = i
    const range = HUNK_RANGE.exec(lines[i++]!)
    if (!range) throw new Error(`Hunk header at line ${headerAt + 1} has no line numbers`)
    const h: Hunk = {
      oldStart: Number(range[1]),
      oldLines: range[2] === undefined ? 1 : Number(range[2]),
      newStart: Number(range[3]),
      newLines: range[4] === undefined ? 1 : Number(range[4]),
      lines: [],
    }
    if (h.oldLines === 0) h.oldStart += 1
    if (h.newLines === 0) h.newStart += 1
    let added = 0
    let removed = 0
    for (; i < lines.length && (removed < h.oldLines || added < h.newLines || lines[i]!.startsWith('\\')); i++) {
      const line = lines[i]!
      // 中ほどの空行は、行頭の空白が削られた文脈行とみなす（エディタやチャットで落ちやすいため）
      const op = line.length === 0 && i !== lines.length - 1 ? ' ' : line[0]
      if (op !== '+' && op !== '-' && op !== ' ' && op !== '\\') throw new Error(`Hunk at line ${headerAt + 1} contained invalid line ${line}`)
      h.lines.push(line)
      if (op === '+') added++
      else if (op === '-') removed++
      else if (op === ' ') {
        added++
        removed++
      }
    }
    if (!added && h.newLines === 1) h.newLines = 0
    if (!removed && h.oldLines === 1) h.oldLines = 0
    if (added !== h.newLines) throw new Error(`Added line count did not match for hunk at line ${headerAt + 1}`)
    if (removed !== h.oldLines) throw new Error(`Removed line count did not match for hunk at line ${headerAt + 1}`)
    if (i < lines.length && lines[i] && /^[+ -]/.test(lines[i]!) && !FILE_HEADER.test(lines[i]!)) {
      throw new Error(`Hunk at line ${headerAt + 1} has more lines than expected`)
    }
    return h
  }

  const index = () => {
    const current: ParsedPatch = { hunks: [] }
    list.push(current)
    let seenDiffHeader = false
    while (i < lines.length) {
      const line = lines[i]!
      if (FILE_HEADER.test(line) || HUNK_HEADER.test(line)) break
      if (DIFF_HEADER.test(line)) {
        // 2 つ目のファイルの見出し。ここから先は次のファイル
        if (seenDiffHeader) return
        seenDiffHeader = true
      }
      i++
    }
    fileHeader(current)
    fileHeader(current)
    if ((current.oldFileName === undefined) !== (current.newFileName === undefined)) {
      throw new Error(`Missing ${current.oldFileName !== undefined ? '"+++ ..."' : '"--- ..."'} file header`)
    }
    while (i < lines.length) {
      const line = lines[i]!
      if (DIFF_HEADER.test(line) || FILE_HEADER.test(line) || line.startsWith(UNDERLINE)) break
      if (HUNK_HEADER.test(line)) current.hunks.push(hunk())
      else i++
    }
  }

  while (i < lines.length) index()
  return list
}

/**
 * unified diff を当てる。当たらなければ false。
 * hunk は見出しの行番号から前後へ 1 行ずつずらして、文脈と消す行が完全に一致する場所を探す
 * （本文の前のほうが少し変わっていても当たるように。あいまい一致はしない）。
 * 2 つ目以降の hunk は前の hunk のずれを引き継ぎ、前の hunk より後ろにだけ当てる。
 * 複数ファイルの diff は投げる。
 */
export function applyPatch(source: string, uniDiff: string): string | false {
  const patches = parsePatch(uniDiff)
  if (patches.length > 1) throw new Error('applyPatch only works with a single input.')
  const hunks = patches[0]?.hunks ?? []
  if (hunks.length === 0) return source

  const lines = source.split('\n')

  // 末尾の改行の足し引きは最後の hunk にだけ現れる。できない足し引き（無い改行を消す等）は当たらない扱い
  let removeEOFNL = false
  let addEOFNL = false
  let prev = ''
  for (const line of hunks[hunks.length - 1]!.lines) {
    if (line[0] === '\\') {
      if (prev[0] === '+') removeEOFNL = true
      else if (prev[0] === '-') addEOFNL = true
    }
    prev = line
  }
  if (removeEOFNL) {
    if (addEOFNL) {
      if (lines[lines.length - 1] === '') return false
    } else if (lines[lines.length - 1] === '') lines.pop()
    else return false
  } else if (addEOFNL) {
    if (lines[lines.length - 1] !== '') lines.push('')
    else return false
  }

  /** toPos から hunk が当たるなら、置き換え後の行と、消費した元の最後の行を返す。 */
  const fit = (hunkLines: string[], start: number): { patched: string[]; lastOld: number } | null => {
    let toPos = start
    const patched: string[] = []
    let trailingContext = 0
    for (const hunkLine of hunkLines) {
      const op = hunkLine.length > 0 ? hunkLine[0] : ' '
      const content = hunkLine.length > 0 ? hunkLine.substring(1) : hunkLine
      if (op === '-') {
        if (lines[toPos] !== content) return null
        toPos++
        trailingContext = 0
      } else if (op === '+') {
        patched.push(content)
        trailingContext = 0
      } else if (op === ' ') {
        if (lines[toPos] !== content) return null
        patched.push(lines[toPos]!)
        toPos++
        trailingContext++
      }
    }
    // 末尾の文脈行は消費しない（次の hunk がこの hunk の後ろの文脈から始まってもよいように）
    patched.length -= trailingContext
    return { patched, lastOld: toPos - trailingContext - 1 }
  }

  const result: string[] = []
  let minLine = 0
  let offset = 0
  for (const hunk of hunks) {
    const maxLine = lines.length - hunk.oldLines
    const start = hunk.oldStart + offset - 1
    let placed: { patched: string[]; lastOld: number } | null = null
    let at = start
    for (const candidate of byDistance(start, minLine, maxLine)) {
      placed = fit(hunk.lines, candidate)
      if (placed) {
        at = candidate
        break
      }
    }
    if (!placed) return false
    for (let k = minLine; k < at; k++) result.push(lines[k]!)
    result.push(...placed.patched)
    minLine = placed.lastOld + 1
    offset = at + 1 - hunk.oldStart
  }
  for (let k = minLine; k < lines.length; k++) result.push(lines[k]!)
  return result.join('\n')
}

/** start、start+1、start-1、start+2、start-2 … の順に [min, max] を回る。最初は start（範囲外でも試す）。 */
function* byDistance(start: number, min: number, max: number): Generator<number> {
  yield start
  for (let d = 1; start + d <= max || start - d >= min; d++) {
    if (start + d <= max) yield start + d
    if (start - d >= min) yield start - d
  }
}
