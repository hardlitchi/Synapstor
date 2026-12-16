import { internalLinkTarget } from '@synapstor/markdown-core'
import {
  BUNDLE_EXTENSION,
  BUNDLE_FORMAT,
  BUNDLE_MANIFEST_FILE,
  BUNDLE_VERSION,
  EXPORT_DROPPED_TAG_NAMESPACES,
  ExportRequest,
  LIMITS,
  extractFileIds,
  type BundleManifest,
  type ExportPreview,
  type ExportPreviewFile,
  type FileRecord,
  type NodeWithBody,
  type Relations,
  type SharingWarning,
} from '@synapstor/shared'
import type { z } from 'zod'

import type { FileStore } from '../files/store.js'
import type { MarkdownAnalyzer } from '../markdown/analyzer.js'
import type { Repositories } from '../repositories.js'
import { parseInput, validationFailed } from '../service/errors.js'
import type { Clock } from '../util/clock.js'
import { sha256Hex } from '../util/text.js'
import { payloadTooLarge, writeZip, type ZipInput } from './zip.js'

/**
 * =============================================================================
 * 書き出し（.md 1 件とバンドル、decisions §26 / sharing.md §1・§2）
 * =============================================================================
 * 選ぶ → 確かめる（preview）→ 出す、の 3 つ。どれも同じ選択（select）から作るので、
 * 画面で見せた一覧と実際に出るものが食い違わない。
 *
 * - head だけを出す。版の履歴・提案中の版・作者は出さない（作者 `agent:<client>.<host>` にはホスト名が入るため）
 * - 保管済みと scratchpad は常に、下書きは include_drafts が無ければ入れない
 * - relations はバンドルに入るノードを指すものだけを残す（受け手には無い id を渡しても辿れない）
 * - 本文は書き換えない。id の付け替えは受け手（importer）がする
 */

export interface BundleExporterDeps {
  repos: Repositories
  analyzer: MarkdownAnalyzer
  clock: Clock
  /** 添付の実体。null なら添付は入れず file_missing の警告にする。 */
  files: FileStore | null
}

export interface ExportSelection {
  request: ExportRequest
  /** パスの順。 */
  nodes: NodeWithBody[]
  /** 入れる添付（実体があり、file_ids で選ばれたもの）。 */
  files: Array<{ record: FileRecord; path: string }>
  /** 本文が指す添付の候補の全部（選ばなかったものも）。画面で入れるかを選ばせるため。 */
  candidates: ExportPreviewFile[]
  /** 中身の合計（同じ sha256 は 1 回）。 */
  fileBytes: number
  outsideLinks: number
  warnings: SharingWarning[]
}

/** 秘密らしい文字列。止めずに警告だけを出す（誤検知があっても書き出せるように）。値そのものは警告に入れない。 */
const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'OpenAI / Anthropic style key (sk-)', pattern: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: 'GitHub token (ghp_)', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: 'GitHub fine-grained token (github_pat_)', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { name: 'AWS access key (AKIA)', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'PEM block (-----BEGIN)', pattern: /-----BEGIN [A-Z0-9 ]+-----/ },
  { name: 'Bearer token', pattern: /\bBearer [A-Za-z0-9._~+/=-]{16,}/ },
  { name: 'Slack token (xoxb- / xoxp-)', pattern: /\bxox[bp]-[A-Za-z0-9-]{10,}/ },
]

export class BundleExporter {
  constructor(private readonly deps: BundleExporterDeps) {}

  select(input: z.input<typeof ExportRequest>): ExportSelection {
    const request = parseInput(ExportRequest, input, 'export')
    const warnings: SharingWarning[] = []
    const picked = new Map<string, NodeWithBody>()
    const excluded = { draft: 0, scratchpad: 0 }
    const consider = (node: NodeWithBody, explicit: boolean): void => {
      if (picked.has(node.id)) return
      const reason =
        node.status === 'archived' ? 'archived'
        : node.kind === 'scratchpad' ? 'scratchpad'
        : node.status === 'draft' && request.include_drafts !== true ? 'draft'
        : null
      if (reason === null) return void picked.set(node.id, node)
      if (explicit) {
        warnings.push({ code: 'excluded', path: node.path, message: excludedMessage(reason) })
      } else if (reason !== 'archived') {
        excluded[reason]++
      }
    }

    for (const id of new Set(request.ids ?? [])) {
      const node = this.deps.repos.nodes.findById(id)
      if (!node) warnings.push({ code: 'excluded', message: `id ${id} のノードがありません` })
      else consider(node, true)
    }
    if (request.prefix !== undefined) {
      const prefix = request.prefix
      const baseDepth = prefix.split('/').length
      for (const node of this.deps.repos.nodes.iterateLive()) {
        if (node.path !== prefix && !node.path.startsWith(`${prefix}/`)) continue
        if (request.depth !== undefined && node.path.split('/').length - baseDepth > request.depth) continue
        consider(node, false)
        // 上限を超えたら数え続けない（大きな DB で全件の本文を持たないように）
        if (picked.size > LIMITS.exportNodesMax) break
      }
    }
    if (excluded.draft > 0) warnings.push({ code: 'excluded', message: `下書き ${excluded.draft} 件は入れていません（下書きも含めると入ります）` })
    if (excluded.scratchpad > 0) warnings.push({ code: 'excluded', message: `メモ（scratchpad）${excluded.scratchpad} 件は入れていません（メモは個人のものなので共有しません）` })

    if (picked.size === 0) {
      throw validationFailed(
        '書き出すノードがありません',
        [{ path: request.ids ? 'ids' : 'prefix', message: 'nothing selected (archived, scratchpad and drafts are excluded)' }],
        'Choose ids or a prefix that has active nodes, or set include_drafts: true to include drafts.',
      )
    }
    if (picked.size > LIMITS.exportNodesMax) {
      throw payloadTooLarge(
        `書き出すノードが多すぎます（上限 ${LIMITS.exportNodesMax} 件）`,
        `Choose a narrower prefix or a smaller depth (at most ${LIMITS.exportNodesMax} nodes per export).`,
      )
    }
    const nodes = [...picked.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    // 添付: 本文が指す、purge されていないもの。実体が無いものは入れずに警告
    const fileIds = [...new Set(nodes.flatMap((node) => extractFileIds(node.body)))]
    const files: ExportSelection['files'] = []
    const shas = new Map<string, number>()
    let metadataKept = 0
    // 入れる添付を人が選べる（decisions §38）。省けば全部（これまでどおり）。本文が指していない id は候補に無いので無視される
    const chosen = request.file_ids ? new Set(request.file_ids) : null
    const candidates: ExportPreviewFile[] = []
    let skipped = 0
    for (const record of this.deps.repos.files.findByIds(fileIds)) {
      if (record.status === 'purged') continue
      const found = this.deps.files?.find(record.id) ?? null
      if (!found) {
        warnings.push({ code: 'file_missing', message: `添付 ${record.name}（${record.id}）の実体がこのサーバーに無いので入れません` })
        continue
      }
      const selected = !chosen || chosen.has(record.id)
      candidates.push({ id: record.id, name: record.name, kind: record.kind, size: record.size, metadata_kept: record.metadata_kept, selected })
      if (!selected) {
        skipped++
        continue
      }
      files.push({ record, path: found.path })
      shas.set(record.sha256, record.size)
      if (record.metadata_kept) metadataKept++
    }
    const fileBytes = [...shas.values()].reduce((sum, size) => sum + size, 0)
    // 受け手（自分も含む）の zip の読み手が断る大きさのバンドルは作らない。エントリはノード + 中身の違う添付 + bundle.json
    if (files.length > LIMITS.exportFilesMax || nodes.length + shas.size + 1 > LIMITS.zipEntriesMax) {
      throw payloadTooLarge(
        `添付が多すぎます（${files.length} 件。1 回の書き出しは添付 ${LIMITS.exportFilesMax} 件、zip のエントリ ${LIMITS.zipEntriesMax} 個まで）`,
        'Choose fewer nodes, or split the export into several bundles.',
      )
    }
    if (fileBytes > LIMITS.exportFilesMaxBytes) {
      throw payloadTooLarge(
        `添付の合計が上限（${Math.floor(LIMITS.exportFilesMaxBytes / 1024 / 1024)}MB）を超えます`,
        'Choose fewer nodes, or split the export into several bundles.',
      )
    }
    if (metadataKept > 0) {
      warnings.push({ code: 'metadata_kept', message: `位置情報などを消せなかったかもしれない添付が ${metadataKept} 件あります（JPEG・PNG・WebP 以外は、上げたままの中身を保存しています）` })
    }
    if (skipped > 0 && request.format !== 'md') {
      warnings.push({ code: 'attachments_not_included', message: `選ばなかった添付 ${skipped} 件は入れていません（受け手ではリンクが切れます）` })
    }
    if (request.format === 'md' && files.length > 0) {
      warnings.push({ code: 'attachments_not_included', message: `.md には添付 ${files.length} 件が入りません（受け手ではリンクが切れます。バンドルなら入ります）` })
    }

    // 範囲の外を指すリンクと、秘密らしい文字列
    const ids = new Set(nodes.map((node) => node.id))
    const paths = new Set(nodes.map((node) => node.path))
    let outsideLinks = 0
    for (const node of nodes) {
      for (const link of this.deps.analyzer.extractLinks(node.body)) {
        const target = internalLinkTarget(link.target, link.origin === 'markdown' ? 'md' : link.origin, node.path)
        if (!target) continue
        if (target.kind === 'node' ? !ids.has(target.value) : !paths.has(target.value)) outsideLinks++
      }
      const secret = SECRET_PATTERNS.find(({ pattern }) => pattern.test(node.body) || pattern.test(node.tldr) || pattern.test(node.title ?? ''))
      if (secret) warnings.push({ code: 'secret_like', path: node.path, message: `秘密らしい文字列があります（${secret.name}）。書き出す前に本文を確かめてください` })
    }
    if (outsideLinks > 0) warnings.push({ code: 'outside_links', message: `範囲の外を指すリンクが ${outsideLinks} 個あります（受け手では辿れません）` })
    if (request.format === 'md' && nodes.length !== 1) {
      // preview では一覧を見せたいので、ここでは止めず、本体を出すときに断る（markdown()）
      warnings.push({ code: 'excluded', message: `.md は 1 件だけ書き出せます（いま ${nodes.length} 件。複数はバンドルにしてください）` })
    }
    return { request, nodes, files, candidates, fileBytes, outsideLinks, warnings }
  }

  preview(input: z.input<typeof ExportRequest>): ExportPreview {
    return this.summarize(this.select(input))
  }

  /** 選んだものの一覧（preview の形）。本体を出す前に同じ選択から見せるため。 */
  summarize(selection: ExportSelection): ExportPreview {
    return {
      nodes: selection.nodes.map((node) => ({ id: node.id, path: node.path, kind: node.kind, status: node.status, title: node.title ?? null, tldr: node.tldr })),
      files: { count: selection.files.length, bytes: selection.fileBytes, items: selection.candidates },
      outside_links: selection.outsideLinks,
      warnings: selection.warnings,
    }
  }

  /** `.md` 1 件。添付は入らない（警告は preview で見せている）。 */
  markdown(selection: ExportSelection): { filename: string; text: string } {
    if (selection.nodes.length !== 1) {
      throw validationFailed(
        '.md は 1 件だけ書き出せます',
        [{ path: 'format', message: `md exports exactly one node (selected ${selection.nodes.length})` }],
        "Use format: 'bundle' to export several nodes.",
      )
    }
    const node = selection.nodes[0]!
    return { filename: `${baseName(node.path)}.md`, text: renderBundleNode(node, new Set()) }
  }

  /** バンドル（zip）を流す。manifest も返す（CLI が件数を出すため）。 */
  bundle(selection: ExportSelection): { filename: string; manifest: BundleManifest; stream: AsyncGenerator<Buffer> } {
    const { filename, manifest, inputs } = this.bundleEntries(selection)
    return { filename, manifest, stream: writeZip(inputs, { mtime: this.deps.clock.now() }) }
  }

  /**
   * バンドルの中身（先頭が bundle.json）。zip にするか、フォルダに展開するか（writeBundleDirectory、decisions §47）は
   * 呼び手が選ぶ。どちらも同じ並び・同じ名前になるので、zip を展開したものとフォルダの木は同じになる。
   */
  bundleEntries(selection: ExportSelection): { filename: string; manifest: BundleManifest; inputs: ZipInput[] } {
    const ids = new Set(selection.nodes.map((node) => node.id))
    const inputs: ZipInput[] = []
    const manifest: BundleManifest = {
      format: BUNDLE_FORMAT,
      version: BUNDLE_VERSION,
      exported_at: this.deps.clock.now().toISOString(),
      exported_by: selection.request.exported_by && selection.request.exported_by !== '' ? selection.request.exported_by : null,
      root: commonRoot(selection.nodes.map((node) => node.path)),
      nodes: [],
      files: [],
    }
    for (const node of selection.nodes) {
      const text = renderBundleNode(node, ids)
      const file = `nodes${node.path}.md`
      inputs.push({ name: file, data: Buffer.from(text, 'utf8') })
      manifest.nodes.push({ id: node.id, path: node.path, file, rev: node.rev, sha256: sha256Hex(text) })
    }
    // 同じ中身は 1 つにまとめる。名前は最初に出てきた添付のもの（受け手は manifest の各行の name を使う）
    const placed = new Map<string, string>()
    for (const { record, path } of selection.files) {
      let entry = placed.get(record.sha256)
      if (!entry) {
        entry = `files/${record.sha256}/${zipSafeName(record.name)}`
        placed.set(record.sha256, entry)
        inputs.push({ name: entry, path })
      }
      manifest.files.push({ id: record.id, name: record.name, sha256: record.sha256, size: record.size, file: entry })
    }
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    if (manifestBytes.length > LIMITS.bundleManifestMaxBytes) {
      throw payloadTooLarge(`${BUNDLE_MANIFEST_FILE} が大きすぎます（長いパスが多い）`, 'Choose fewer nodes, or split the export into several bundles.')
    }
    inputs.unshift({ name: BUNDLE_MANIFEST_FILE, data: manifestBytes })
    const name = manifest.root === '/' ? 'synapstor' : baseName(manifest.root)
    return { filename: `${name}${BUNDLE_EXTENSION}`, manifest, inputs }
  }
}

const FRONTMATTER_KEYS = ['id', 'path', 'kind', 'title', 'tldr', 'tags', 'status', 'relations', 'rev'] as const

/**
 * バンドルの 1 ノード。ミラー（renderMirrorFile）と同じ「値は JSON で書く」形で、キーは
 * id path kind title tldr tags status relations rev。author と updated_at は入れない（sharing.md §1）。
 * inside が空でなければ、その中を指す relations だけを残す（.md 1 件のときは relations を空にする）。
 */
export function renderBundleNode(node: NodeWithBody, inside: ReadonlySet<string>): string {
  const relations: Relations = {}
  for (const type of ['depends_on', 'supersedes', 'refs'] as const) {
    const kept = (node.relations[type] ?? []).filter((id) => inside.has(id))
    if (kept.length > 0) relations[type] = kept
  }
  const values: Record<(typeof FRONTMATTER_KEYS)[number], unknown> = {
    id: node.id,
    path: node.path,
    kind: node.kind,
    title: node.title ?? null,
    tldr: node.tldr,
    // repo: と assignee: は受け手に渡さない（非公開のリポジトリ名・担当の漏れ）。受け手も取り込みで捨てる
    tags: node.tags.filter((tag) => !(EXPORT_DROPPED_TAG_NAMESPACES as readonly string[]).some((ns) => tag.startsWith(`${ns}:`))),
    status: node.status,
    relations,
    rev: node.rev,
  }
  const lines = FRONTMATTER_KEYS.map((key) => `${key}: ${JSON.stringify(values[key])}`)
  const body = node.body.endsWith('\n') || node.body === '' ? node.body : `${node.body}\n`
  return `---\n${lines.join('\n')}\n---\n\n${body}`
}

function excludedMessage(reason: 'archived' | 'scratchpad' | 'draft'): string {
  return reason === 'archived'
    ? '保管済みのノードは書き出しません'
    : reason === 'scratchpad'
      ? 'メモ（scratchpad）は個人のものなので書き出しません'
      : '下書きです（下書きも含めると入ります）'
}

/** 共通の根。`/a/b/c` と `/a/b/d` → `/a/b`。1 件ならその親（`/a/b/c` → `/a/b`）。 */
export function commonRoot(paths: string[]): string {
  if (paths.length === 0) return '/'
  const split = paths.map((path) => path.slice(1).split('/'))
  const first = split[0]!
  let n = paths.length === 1 ? first.length - 1 : first.length
  for (const segs of split.slice(1)) {
    let i = 0
    while (i < n && i < segs.length && segs[i] === first[i]) i++
    n = i
  }
  return n === 0 ? '/' : `/${first.slice(0, n).join('/')}`
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || 'synapstor'
}

/** zip の中の添付の名前。受け手は使わない（内容アドレスで置く）が、展開して見る人のために読める名前にする。 */
function zipSafeName(name: string): string {
  const cleaned = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
    .replace(/^\.+/, '_')
    .trim()
    .slice(0, 120)
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'file' : cleaned
}
