import { parse, partsToText, type Block } from '@synapstor/markdown-core'
import { isUlid, LIMITS, validateNodePath } from '@synapstor/shared'

/**
 * =============================================================================
 * 1 つの Markdown ファイルの解釈（取り込みの共通部分）
 * =============================================================================
 * `synapstor import <dir>`（既存のフォルダ）と、共有の `.md` / バンドル（decisions §26）の両方が使う。
 * DB には触らない。frontmatter はミラー（§18）と同じキーを読み、ほかのキーは本文にも残さず捨てる。
 *
 * frontmatter の author・protected・rev・created_at は読まない（作者は取り込んだ人、§8）。
 * rev は送り手の版として originRev にだけ持つ（再取り込みの照合用で、受け手の rev にはしない）。
 */

export interface PreparedMarkdown {
  file: string
  path: string
  /** frontmatter の path（prefix を付ける前）。無ければ null。 */
  sourcePath: string | null
  kind: string
  title: string | undefined
  tldr: string
  /** frontmatter に tldr が無く、本文から作った。 */
  tldrDerived: boolean
  tldrTruncated: boolean
  /** frontmatter で明示された（--update のとき既存の値を上書きするのはこれだけ）。 */
  explicit: { kind: boolean; tags: boolean; status: boolean; title: boolean; tldr: boolean }
  tags: string[]
  status: 'draft' | 'active'
  body: string
  /** frontmatter の id が ULID だったとき。 */
  id: string | null
  /** frontmatter の rev（送り手の版）。 */
  originRev: number | null
  /** frontmatter の relations（ULID の配列だけを拾う）。 */
  relations: { depends_on: string[]; supersedes: string[]; refs: string[] }
  notes: string[]
}

interface ImportFrontmatter {
  id?: string
  path?: string
  kind?: string
  title?: string
  tldr?: string
  tags?: string[]
  status?: string
  rev?: number
}

const TLDR_MAX = LIMITS.tldrMaxChars

/**
 * frontmatter と本文を読み、行き先のパス・tldr などを決める。パスが規則に合わなければ投げる。
 * prefix は frontmatter の path にも付ける（付けないと、ミラーやバンドルの .md だけ prefix の外に入ってしまう）。
 */
export function prepareMarkdown(
  text: string,
  relFile: string,
  prefix: string,
  defaults: { kind: string; status: 'draft' | 'active' },
): PreparedMarkdown {
  const notes: string[] = []
  const parsed = parse(text)
  const data = parsed.frontmatter?.data ?? {}
  const fm = readFrontmatter(data, notes)
  // ミラーは frontmatter の後に空行を 1 つ置く。原文が正なので本文の中身は変えず、先頭の空行だけ落とす
  const body = parsed.frontmatter ? parsed.body.replace(/^(?:[ \t]*\n)+/, '') : parsed.body

  const sourcePath = fm.path ?? null
  const path = sourcePath !== null ? `${prefix}${sourcePath}` : derivePath(relFile, prefix)
  const problem = validateNodePath(path)
  if (problem) throw new Error(`パス ${path} は使えません: ${problem}`)

  const title = fm.title ?? firstHeading(parsed.blocks)
  let tldr = fm.tldr?.trim()
  let tldrDerived = false
  let tldrTruncated = false
  if (!tldr) {
    const source = firstParagraph(parsed.blocks) ?? title ?? path.slice(path.lastIndexOf('/') + 1)
    const chars = Array.from(source)
    tldrTruncated = chars.length > TLDR_MAX
    tldr = tldrTruncated ? `${chars.slice(0, TLDR_MAX - 1).join('')}…` : source
    tldrDerived = true
    if (tldrTruncated) notes.push('tldr を 200 字で切りました')
  } else if (Array.from(tldr).length > TLDR_MAX) {
    tldr = `${Array.from(tldr).slice(0, TLDR_MAX - 1).join('')}…`
    tldrTruncated = true
    notes.push('frontmatter の tldr を 200 字で切りました')
  }

  let status = defaults.status
  if (fm.status !== undefined) {
    if (fm.status === 'draft' || fm.status === 'active') status = fm.status
    else notes.push(`status ${fm.status} は取り込めないので ${defaults.status} にしました`)
  }

  return {
    file: relFile,
    path,
    sourcePath,
    kind: fm.kind ?? defaults.kind,
    title: title && title.trim() !== '' ? title.trim().slice(0, LIMITS.titleMaxChars) : undefined,
    tldr,
    tldrDerived,
    tldrTruncated,
    explicit: { kind: fm.kind !== undefined, tags: fm.tags !== undefined, status: fm.status !== undefined, title: fm.title !== undefined, tldr: fm.tldr !== undefined },
    tags: fm.tags ?? [],
    status,
    body,
    id: fm.id && isUlid(fm.id) ? fm.id : null,
    originRev: fm.rev ?? null,
    relations: readRelations(data.relations),
    notes,
  }
}

function readFrontmatter(data: Record<string, unknown>, notes: string[]): ImportFrontmatter {
  const out: ImportFrontmatter = {}
  const str = (key: string): string | undefined => {
    const value = data[key]
    if (value === undefined || value === null) return undefined
    if (typeof value === 'string' || typeof value === 'number') return String(value)
    notes.push(`frontmatter の ${key} が文字列ではないので無視しました`)
    return undefined
  }
  out.id = str('id')
  out.path = str('path')
  out.kind = str('kind')
  out.title = str('title')
  out.tldr = str('tldr')
  out.status = str('status')
  const rev = data.rev
  if (typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 1) out.rev = rev
  const tags = data.tags
  if (Array.isArray(tags)) out.tags = tags.map((t) => String(t).trim().toLowerCase()).filter((t) => t !== '')
  else if (typeof tags === 'string') out.tags = tags.split(/[,\s]+/).map((t) => t.trim().toLowerCase()).filter((t) => t !== '')
  for (const key of Object.keys(out) as Array<keyof ImportFrontmatter>) if (out[key] === undefined) delete out[key]
  return out
}

function readRelations(value: unknown): PreparedMarkdown['relations'] {
  const out: PreparedMarkdown['relations'] = { depends_on: [], supersedes: [], refs: [] }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const type of ['depends_on', 'supersedes', 'refs'] as const) {
    const list = (value as Record<string, unknown>)[type]
    if (Array.isArray(list)) out[type] = list.filter((id): id is string => typeof id === 'string' && isUlid(id)).slice(0, LIMITS.relationsMax)
  }
  return out
}

/**
 * `design/API Spec.md` → `/design/api-spec`。各段を小文字にし、使えない文字を `-` に寄せる。
 * 小文字にするのはノードのパスが大文字を許さないため（ミラーを大文字小文字を区別しない FS に書く都合、shared/node.ts）。
 */
export function derivePath(relFile: string, prefix = ''): string {
  const withoutExt = relFile.replace(/\.(md|markdown)$/i, '')
  const segments = withoutExt
    .split('/')
    .map((segment) =>
      trimTrailingChars(
        segment
          .normalize('NFC')
          .toLowerCase()
          .replace(/[^\p{Ll}\p{Lm}\p{Lo}\p{N}\p{M}._-]+/gu, '-')
          .replace(/-{2,}/g, '-')
          .replace(/^[^\p{Ll}\p{Lo}\p{N}]+/u, ''),
        '-.',
      ),
    )
    .filter((segment) => segment !== '')
  return `${prefix}/${segments.join('/')}`
}

/** `/a/b/` や `a` を `/a/b` に。空と `/` は ''（付けない）。規則に合わなければ理由を返す。 */
export function normalizeImportPrefix(prefix: string | undefined): { prefix: string } | { error: string } {
  if (!prefix || prefix.trim() === '' || prefix.trim() === '/') return { prefix: '' }
  const p = `/${trimChars(prefix.trim(), '/')}`
  const problem = validateNodePath(p)
  return problem ? { error: problem } : { prefix: p }
}

/** 末尾の指定文字を線形走査で削る（末尾アンカー正規表現の多項式バックトラックを避けるため）。 */
function trimTrailingChars(value: string, chars: string): string {
  let end = value.length
  while (end > 0 && chars.includes(value[end - 1]!)) end--
  return end === value.length ? value : value.slice(0, end)
}

function trimChars(value: string, chars: string): string {
  let start = 0
  let end = value.length
  while (start < end && chars.includes(value[start]!)) start++
  while (end > start && chars.includes(value[end - 1]!)) end--
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

function firstHeading(blocks: Block[]): string | undefined {
  const h1 = blocks.find((b) => b.type === 'h' && b.level === 1)
  const text = h1?.text?.trim()
  return text ? text.slice(0, LIMITS.titleMaxChars) : undefined
}

/** 最初の段落の文字列（書式を外し、改行を空白に）。見出し・表・コードなどは飛ばす。 */
function firstParagraph(blocks: Block[]): string | undefined {
  for (const block of blocks) {
    if (block.type !== 'p') continue
    const text = partsToText(block.parts).replace(/\s+/g, ' ').trim()
    if (text !== '') return text
  }
  return undefined
}
