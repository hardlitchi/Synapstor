import { fileLabel, fileUrl, type FileRecord, type MutationOp, type ValidationIssue } from '@synapstor/shared'
import { removeFileReferences, replaceFileReferences } from '@synapstor/markdown-core'
import { applyPatch, createTwoFilesPatch, diffLines, parsePatch } from 'diff'
import type { MarkdownAnalyzer } from '../markdown/analyzer.js'
import { truncateWithMarker } from '../util/text.js'

/**
 * propose_mutation の ops を本文とパスに当てる（decisions §11）。
 *
 * ops は共用体にできない（Gemini 互換のため単一の形）ので、op ごとの必須フィールドはここで検査する。
 * 失敗は位置（`ops.2.section`）つきの issue で返し、呼び手がまとめて VALIDATION_FAILED にする。
 * 1 つでも失敗したら何も当てない（途中まで当たった本文を版にしない）。
 */
export interface OpsResult {
  body: string
  path: string
  issues: ValidationIssue[]
  /** replace_file / remove_file で書き換えた参照の数と、コードの中などに残った数（結果の text でエージェントに見せる）。 */
  files: FileOpCount[]
}

export interface FileOpCount {
  op: 'replace_file' | 'remove_file'
  file_id: string
  new_file_id?: string
  changed: number
  remaining: number
}

/** 添付の行を引く（replace_file の新しい名前・種類を知るため）。purged は呼び手が null にする。 */
export type FileLookup = (id: string) => FileRecord | null

/** 本文を変える op のうち、添付の参照だけを書き換えるもの。これだけなら tldr は据え置いてよい（要約は変わらない）。 */
export const FILE_OPS: ReadonlySet<string> = new Set(['replace_file', 'remove_file'])

export function applyOps(body: string, path: string, ops: MutationOp[], analyzer: MarkdownAnalyzer, lookupFile: FileLookup = () => null): OpsResult {
  let current = body
  let currentPath = path
  const issues: ValidationIssue[] = []
  const files: FileOpCount[] = []
  const at = (index: number, field: string) => `ops.${index}.${field}`

  ops.forEach((op, index) => {
    switch (op.op) {
      case 'replace_body': {
        if (op.text === undefined) return void issues.push({ path: at(index, 'text'), message: 'replace_body needs text' })
        current = op.text
        return
      }
      case 'replace_section': {
        if (!op.section) return void issues.push({ path: at(index, 'section'), message: 'replace_section needs section' })
        if (op.text === undefined) return void issues.push({ path: at(index, 'text'), message: 'replace_section needs text' })
        // 節の範囲と差し替えは markdown-core（Web の目次と同じ解析）に任せる。text が同じレベルの
        // 見出しで始まるなら見出しごと（改名もこの op でできるように）、そうでなければ中身だけを差し替え、
        // 次の節との間の空行は保つ
        const replaced = analyzer.replaceSection(current, op.section, op.text)
        if (replaced === null) return void issues.push({ path: at(index, 'section'), message: sectionMissing(op.section, current, analyzer) })
        current = replaced
        return
      }
      case 'append': {
        if (op.text === undefined) return void issues.push({ path: at(index, 'text'), message: 'append needs text' })
        if (op.section) {
          const range = analyzer.section(current, op.section)
          if (!range) return void issues.push({ path: at(index, 'section'), message: sectionMissing(op.section, current, analyzer) })
          // 節の末尾の空行を詰めてから空行 1 つを挟む（本文末尾への append と同じ見た目にする）
          const before = current.slice(0, range.end).replace(/\n+$/, '')
          const rest = current.slice(range.end)
          current = `${before}\n\n${withTrailingNewline(op.text, true)}${rest === '' ? '' : `\n${rest}`}`
          return
        }
        // 段落としてつながらないよう、空行を 1 つ挟む
        const glue = current === '' ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
        current = current + glue + op.text
        return
      }
      case 'patch': {
        if (!op.diff) return void issues.push({ path: at(index, 'diff'), message: 'patch needs diff (unified diff)' })
        const patched = safeApplyPatch(current, op.diff)
        if (!patched.ok) return void issues.push({ path: at(index, 'diff'), message: patched.message })
        current = patched.body
        return
      }
      case 'move': {
        if (!op.new_path) return void issues.push({ path: at(index, 'new_path'), message: 'move needs new_path' })
        currentPath = op.new_path
        return
      }
      case 'replace_file': {
        // 本文の書き換えは Web の「本文の添付」（decisions §38）と同じ関数で行い、画面とエージェントで結果をそろえる
        if (!op.file_id) return void issues.push({ path: at(index, 'file_id'), message: 'replace_file needs file_id (the attachment id in the body)' })
        if (!op.new_file_id) return void issues.push({ path: at(index, 'new_file_id'), message: 'replace_file needs new_file_id (upload it with attach_file first)' })
        const old = lookupFile(op.file_id)
        const next = lookupFile(op.new_file_id)
        if (!next) return void issues.push({ path: at(index, 'new_file_id'), message: `attachment ${op.new_file_id} not found. Upload it with attach_file and use the returned id` })
        // 同じ id や、中身も名前も同じ添付への置き換えは意味のない版になるだけなので断る（名前だけ違えばリネーム）
        if (op.file_id === op.new_file_id || (old && old.sha256 === next.sha256 && old.name === next.name)) {
          return void issues.push({ path: at(index, 'new_file_id'), message: 'new_file_id has the same content and name as file_id; nothing to replace' })
        }
        const result = replaceFileReferences(current, op.file_id, {
          url: fileUrl(next.id, next.name),
          ...(old ? { label: { from: fileLabel(old.name), to: fileLabel(next.name) } } : {}),
          image: next.kind !== 'download',
        })
        if (result.changed === 0) return void issues.push({ path: at(index, 'file_id'), message: noReference(op.file_id, result.remaining) })
        current = result.body
        files.push({ op: 'replace_file', file_id: op.file_id, new_file_id: next.id, changed: result.changed, remaining: result.remaining })
        return
      }
      case 'remove_file': {
        if (!op.file_id) return void issues.push({ path: at(index, 'file_id'), message: 'remove_file needs file_id (the attachment id in the body)' })
        const result = removeFileReferences(current, op.file_id)
        if (result.changed === 0) return void issues.push({ path: at(index, 'file_id'), message: noReference(op.file_id, result.remaining) })
        current = result.body
        files.push({ op: 'remove_file', file_id: op.file_id, changed: result.changed, remaining: result.remaining })
        return
      }
    }
  })

  return issues.length > 0 ? { body, path, issues, files: [] } : { body: current, path: currentPath, issues, files }
}

function noReference(id: string, remaining: number): string {
  return remaining > 0
    ? `attachment ${id} appears only inside code or as a bare URL (${remaining}); edit those with patch or replace_section`
    : `attachment ${id} is not referenced in the body (see the attachments list in fetch_node)`
}

type PatchResult = { ok: true; body: string } | { ok: false; message: string }

const PATCH_NOT_APPLIED = 'diff does not apply to the current body. Re-read with fetch_node and rebuild the diff, or use replace_section'
const PATCH_NO_HUNKS =
  'diff has no hunks. Each hunk needs a header with line numbers, e.g. "@@ -12,3 +12,4 @@" (a bare "@@" is not read as a hunk). Or use replace_section'

function safeApplyPatch(body: string, diff: string): PatchResult {
  try {
    // diff@9 は行番号の無い `@@` を hunk と読まず、hunk 0 件のまま元の本文を返す（diff@8 は false を返していた）。
    // そのまま成功扱いにすると、ほかの op と一緒に送られた patch だけが黙って落ちる。hunk が無い diff は先に断る
    const hunks = parsePatch(diff).reduce((sum, file) => sum + file.hunks.length, 0)
    if (hunks === 0) return { ok: false, message: PATCH_NO_HUNKS }
    const patched = applyPatch(body, diff)
    return patched === false ? { ok: false, message: PATCH_NOT_APPLIED } : { ok: true, body: patched }
  } catch {
    // 壊れた diff（行数の食い違い・複数ファイル）は diff パッケージが投げる。失敗として扱う
    return { ok: false, message: PATCH_NOT_APPLIED }
  }
}

function withTrailingNewline(text: string, needed: boolean): string {
  return needed && !text.endsWith('\n') ? `${text}\n` : text
}

function sectionMissing(section: string, body: string, analyzer: MarkdownAnalyzer): string {
  const anchors = analyzer.outline(body).map((entry) => entry.anchor)
  const shown = anchors.slice(0, 15).join(', ')
  return `section "${section}" not found. Available anchors: ${shown || '(no headings)'}`
}

/** 本文の unified diff。 */
export function unifiedDiff(fromLabel: string, toLabel: string, before: string, after: string): string {
  return createTwoFilesPatch(fromLabel, toLabel, before, after, undefined, undefined, { context: 3 })
}

/** REVISION_CONFLICT に添える diff の上限（エラー 1 件で予算を食い潰さないため）。 */
export const CONFLICT_DIFF_MAX_CHARS = 2000

export function conflictDiff(fromLabel: string, toLabel: string, before: string, after: string): string {
  return truncateWithMarker(unifiedDiff(fromLabel, toLabel, before, after), CONFLICT_DIFF_MAX_CHARS)
}

/**
 * どれだけ書き換わったか（0〜1）。行単位の diff で、足した文字数と消した文字数の多いほうを
 * 長いほうの本文の長さで割る。1 行の置き換えを「消した + 足した」で二重に数えないようにするため。
 */
export function changeRatio(before: string, after: string): number {
  if (before === after) return 0
  let added = 0
  let removed = 0
  for (const part of diffLines(before, after)) {
    if (part.added) added += part.value.length
    else if (part.removed) removed += part.value.length
  }
  return Math.max(added, removed) / Math.max(before.length, after.length, 1)
}
