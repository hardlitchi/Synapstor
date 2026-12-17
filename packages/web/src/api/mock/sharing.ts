import {
  extractFileIds,
  IMPORT_SOURCE_TAG,
  validateNodePath,
  type Actor,
  type ExportPreview,
  type ExportPreviewNode,
  type ImportAction,
  type ImportPlan,
  type ImportPlanItem,
  type Revision,
  type SharingWarning,
} from '@synapstor/shared'

import { ApiError } from '../client'
import type { ExportDownload, ImportOptions, SynapstorApi } from '../types'
import type { MockNode, MockState } from './data'
import { mockUlid } from './ulid'
import { readZip, writeZip, type ZipEntry } from './zip'

/**
 * 見本の書き出し・取り込み（docs/design/sharing.md）。画面の流れ（下見 → 書き出し、計画 → 実行 → 結果）を
 * 本物と同じ形で試せるようにするためのもの。選びかた（§2）と衝突の扱い（§3 の skip / rename / update）は真似るが、
 * zip の検査・添付の受け直し・id の振り直しといった本物の守り（core/src/bundle）は真似しない。
 */

interface Deps {
  state: MockState
  actor: Actor
  headOf(node: MockNode): Revision
  nextRev(node: MockNode): number
  applyRevision(node: MockNode, revision: Revision): void
  recordChange(node: MockNode, revisionId: string): void
  createNode: SynapstorApi['createNode']
  delay<T>(value: T): Promise<T>
}

const SECRET_LIKE = /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|xox[bp]-[A-Za-z0-9-]{8,})|-----BEGIN [A-Z ]+-----|Bearer [A-Za-z0-9._-]{12,}/

function fail(status: number, code: string, message: string, hint: string): never {
  throw new ApiError(status, { code: code as ApiError['code'], severity: 'error', message, hint })
}

function within(path: string, prefix: string, depth: number | undefined): boolean {
  if (path === prefix) return true
  if (!path.startsWith(`${prefix}/`)) return false
  if (depth === undefined) return true
  return path.slice(prefix.length + 1).split('/').length <= depth
}

export function createMockSharing(deps: Deps): Pick<SynapstorApi, 'exportPreview' | 'exportDownload' | 'importFiles'> {
  const { state } = deps

  function select(body: Parameters<SynapstorApi['exportPreview']>[0]): { nodes: MockNode[]; warnings: SharingWarning[] } {
    const warnings: SharingWarning[] = []
    const allowed = (node: MockNode) =>
      node.meta.status !== 'archived' && node.meta.kind !== 'scratchpad' && (body.include_drafts || node.meta.status !== 'draft')
    const picked = new Map<string, MockNode>()
    for (const id of body.ids ?? []) {
      const node = state.nodes.find((candidate) => candidate.meta.id === id)
      if (node && allowed(node)) picked.set(id, node)
      else warnings.push({ code: 'excluded', message: `${node?.meta.path ?? id} は入れませんでした（無い・保管済み・メモ・下書きのどれか）`, ...(node ? { path: node.meta.path } : {}) })
    }
    if (body.prefix) {
      for (const node of state.nodes) {
        if (allowed(node) && within(node.meta.path, body.prefix, body.depth)) picked.set(node.meta.id, node)
      }
    }
    const nodes = [...picked.values()].sort((a, b) => a.meta.path.localeCompare(b.meta.path))
    if (nodes.length === 0) fail(400, 'VALIDATION_FAILED', '書き出すノードがありません', '範囲を広げるか、下書きを含めてください')
    return { nodes, warnings }
  }

  function outsideLinks(nodes: MockNode[]): number {
    const paths = new Set(nodes.map((node) => node.meta.path))
    let count = 0
    for (const node of nodes) {
      const body = deps.headOf(node).body
      for (const match of body.matchAll(/\]\((\/[^)\s#]+)|\[\[([^\]|#]+)/g)) {
        const target = (match[1] ?? match[2] ?? '').trim()
        if (target.startsWith('/files/')) continue
        if (target.startsWith('/') && !paths.has(target)) count += 1
      }
    }
    return count
  }

  function previewOf(nodes: MockNode[], warnings: SharingWarning[], fileIds?: string[]): ExportPreview {
    const referenced = new Set(nodes.flatMap((node) => extractFileIds(deps.headOf(node).body)))
    const candidates = [...referenced].flatMap((id) => state.files.get(id)?.record ?? []).filter((file) => file.status !== 'purged')
    const chosen = fileIds ? new Set(fileIds) : null
    const files = candidates.filter((file) => !chosen || chosen.has(file.id))
    const outside = outsideLinks(nodes)
    const all = [...warnings]
    if (outside > 0) all.push({ code: 'outside_links', message: `範囲の外を指すリンクが ${outside} 件あります（受け手では辿れません）` })
    for (const node of nodes) {
      if (SECRET_LIKE.test(deps.headOf(node).body)) all.push({ code: 'secret_like', message: '本文に秘密らしい文字列があります', path: node.meta.path })
    }
    const kept = files.filter((file) => file.metadata_kept).length
    if (kept > 0) all.push({ code: 'metadata_kept', message: `位置情報などを消せなかったかもしれない添付が ${kept} 件あります` })
    return {
      nodes: nodes.map((node): ExportPreviewNode => ({ id: node.meta.id, path: node.meta.path, kind: node.meta.kind, status: node.meta.status, title: node.meta.title ?? null, tldr: node.meta.tldr })),
      files: {
        count: files.length,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
        items: candidates.map((file) => ({ id: file.id, name: file.name, kind: file.kind, size: file.size, metadata_kept: file.metadata_kept, selected: !chosen || chosen.has(file.id) })),
      },
      outside_links: outside,
      warnings: all,
    }
  }

  function markdownOf(node: MockNode): string {
    const head = deps.headOf(node)
    const meta = node.meta
    const lines = [
      '---',
      `id: ${meta.id}`,
      `path: ${JSON.stringify(meta.path)}`,
      `kind: ${meta.kind}`,
      ...(meta.title ? [`title: ${JSON.stringify(meta.title)}`] : []),
      `tldr: ${JSON.stringify(meta.tldr)}`,
      `tags: ${JSON.stringify(meta.tags)}`,
      `status: ${meta.status}`,
      `rev: ${meta.rev}`,
      '---',
      '',
    ]
    return `${lines.join('\n')}${head.body}`
  }

  async function sha256(data: ArrayBuffer | Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', data instanceof Uint8Array ? data.slice().buffer as ArrayBuffer : data)
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  }

  async function exportDownload(body: Parameters<SynapstorApi['exportDownload']>[0]): Promise<ExportDownload> {
    const { nodes } = select(body)
    await deps.delay(null)
    const encoder = new TextEncoder()
    if (body.format === 'md') {
      if (nodes.length !== 1) fail(400, 'VALIDATION_FAILED', 'Markdown の書き出しは 1 件だけです', '複数のときはバンドル（.synapstor.zip）にしてください')
      const node = nodes[0] as MockNode
      return { blob: new Blob([markdownOf(node)], { type: 'text/markdown' }), filename: `${node.meta.path.split('/').pop() ?? 'node'}.md` }
    }
    const entries: ZipEntry[] = []
    const manifestNodes = []
    for (const node of nodes) {
      const data = encoder.encode(markdownOf(node))
      const file = `nodes${node.meta.path}.md`
      entries.push({ name: file, data })
      manifestNodes.push({ id: node.meta.id, path: node.meta.path, file, rev: node.meta.rev, sha256: await sha256(data) })
    }
    const manifestFiles = []
    for (const id of new Set(nodes.flatMap((node) => extractFileIds(deps.headOf(node).body)))) {
      const entry = state.files.get(id)
      if (!entry) continue
      const data = new Uint8Array(await (await fetch(entry.href)).arrayBuffer())
      const hash = await sha256(data)
      const file = `files/${hash}/${entry.record.name}`
      entries.push({ name: file, data })
      manifestFiles.push({ id, name: entry.record.name, sha256: hash, size: data.length, file })
    }
    const paths = nodes.map((node) => node.meta.path)
    const manifest = {
      format: 'synapstor-bundle',
      version: 1,
      exported_at: new Date().toISOString(),
      exported_by: body.exported_by ?? null,
      root: commonPrefix(paths),
      nodes: manifestNodes,
      files: manifestFiles,
    }
    entries.unshift({ name: 'bundle.json', data: encoder.encode(JSON.stringify(manifest, null, 2)) })
    return { blob: writeZip(entries), filename: `${(manifest.root.split('/').pop() || 'synapstor')}.synapstor.zip` }
  }

  interface Incoming {
    file: string
    sourcePath: string | null
    meta: Record<string, unknown>
    body: string
    error?: string
  }

  async function readIncoming(files: File[]): Promise<{ incoming: Incoming[]; exportedBy: string | null; attachments: { count: number; bytes: number } }> {
    const incoming: Incoming[] = []
    let exportedBy: string | null = null
    const attachments = { count: 0, bytes: 0 }
    const decoder = new TextDecoder()
    for (const file of files) {
      if (/\.md$/i.test(file.name)) {
        incoming.push(parseMarkdown(file.name, await file.text()))
      } else if (/\.zip$/i.test(file.name)) {
        let entries: ZipEntry[]
        try {
          entries = await readZip(await file.arrayBuffer())
        } catch (e) {
          fail(400, 'BUNDLE_INVALID', `${file.name} を読めませんでした`, e instanceof Error ? e.message : String(e))
        }
        const manifestEntry = entries.find((entry) => entry.name === 'bundle.json')
        if (!manifestEntry) fail(400, 'BUNDLE_INVALID', `${file.name} に bundle.json がありません`, 'Synapstor で書き出したバンドルか確かめてください')
        const manifest = JSON.parse(decoder.decode(manifestEntry.data)) as { exported_by?: string | null; nodes?: { file: string }[]; files?: { size: number }[] }
        exportedBy = manifest.exported_by ?? exportedBy
        for (const node of manifest.nodes ?? []) {
          const entry = entries.find((candidate) => candidate.name === node.file)
          if (!entry) incoming.push({ file: `${file.name}:${node.file}`, sourcePath: null, meta: {}, body: '', error: 'バンドルにファイルがありません' })
          else incoming.push(parseMarkdown(`${file.name}:${node.file}`, decoder.decode(entry.data)))
        }
        for (const attachment of manifest.files ?? []) {
          attachments.count += 1
          attachments.bytes += attachment.size
        }
      } else {
        incoming.push({ file: file.name, sourcePath: null, meta: {}, body: '', error: '.md か .zip だけを取り込めます' })
      }
    }
    return { incoming, exportedBy, attachments }
  }

  async function importFiles(files: File[], options: ImportOptions): Promise<ImportPlan> {
    await deps.delay(null)
    if (files.length === 0) fail(400, 'VALIDATION_FAILED', 'ファイルがありません', '.md か .zip を選んでください')
    const prefix = (options.prefix ?? '').replace(/\/+$/, '')
    if (prefix && validateNodePath(prefix)) fail(400, 'VALIDATION_FAILED', `取り込み先 ${prefix} は使えません`, validateNodePath(prefix) ?? '')
    const conflict = options.conflict ?? 'skip'
    const status = options.status ?? 'draft'

    const buffers = await Promise.all(files.map((file) => file.arrayBuffer()))
    const joined = new Uint8Array(buffers.reduce((sum, buffer) => sum + buffer.byteLength, 0) + 64)
    let at = 0
    for (const buffer of buffers) {
      joined.set(new Uint8Array(buffer), at)
      at += buffer.byteLength
    }
    joined.set(new TextEncoder().encode(`${prefix}|${conflict}|${status}`).slice(0, 64), at)
    const hash = await sha256(joined)
    // serve と同じく、実行には計画の sha256 が要る（計画を見ないで入れる経路を作らない）
    if (!options.dryRun && !options.expect) {
      fail(400, 'VALIDATION_FAILED', '取り込む前に計画（dry_run）を確かめてください', 'Send the same files with dry_run=1 first, then import with expect=<plan.sha256>.')
    }
    if (!options.dryRun && options.expect && options.expect !== hash) {
      fail(409, 'IMPORT_PLAN_STALE', '計画を出したときとファイルか選択が違います', 'もう一度計画を出してから取り込んでください')
    }

    const { incoming, exportedBy, attachments } = await readIncoming(files)
    const warnings: SharingWarning[] = []
    const items: ImportPlanItem[] = []
    const taken = new Set(state.nodes.filter((node) => node.meta.status !== 'archived').map((node) => node.meta.path))

    for (const entry of incoming) {
      if (entry.error || !entry.sourcePath) {
        items.push({ file: entry.file, source_path: entry.sourcePath, path: null, node_id: null, action: 'failed', notes: [entry.error ?? 'path がありません'] })
        continue
      }
      let path = `${prefix}${entry.sourcePath}`
      const notes: string[] = []
      const existing = state.nodes.find((node) => node.meta.path === path && node.meta.status !== 'archived')
      let action: ImportAction = 'create'
      if (existing) {
        if (conflict === 'skip') action = 'skip'
        else if (conflict === 'update') action = deps.headOf(existing).body === entry.body ? 'unchanged' : 'update'
        else {
          let n = 2
          while (taken.has(`${path}-${n}`)) n += 1
          path = `${path}-${n}`
          notes.push(`同じパスがあるので ${path} にします`)
        }
        if (action === 'skip') notes.push('同じパスに既にあります')
      }
      const kind = typeof entry.meta.kind === 'string' ? entry.meta.kind : 'spec'
      if (['project', 'app', 'scratchpad'].includes(kind)) notes.push(`種類 ${kind} は memory にします`)
      taken.add(path)
      items.push({ file: entry.file, source_path: entry.sourcePath, path, node_id: existing && action !== 'create' ? existing.meta.id : null, action, notes })
    }

    if (!options.dryRun) {
      for (const [index, item] of items.entries()) {
        const entry = incoming[index] as Incoming
        const tldr = typeof entry.meta.tldr === 'string' && entry.meta.tldr ? entry.meta.tldr : (item.path ?? '')
        const title = typeof entry.meta.title === 'string' ? entry.meta.title : undefined
        const rawKind = typeof entry.meta.kind === 'string' ? entry.meta.kind : 'spec'
        const kind = ['project', 'app', 'scratchpad'].includes(rawKind) ? 'memory' : rawKind
        const tags = [
          ...(Array.isArray(entry.meta.tags) ? (entry.meta.tags as unknown[]).filter((tag): tag is string => typeof tag === 'string' && !/^(state|assignee|repo|project):/.test(tag)) : []),
          IMPORT_SOURCE_TAG,
        ]
        if (item.action === 'create' && item.path) {
          const result = await deps.createNode({ path: item.path, kind, tldr, tags: [...new Set(tags)], status, body: entry.body, ...(title ? { title } : {}) })
          item.node_id = result.node.id
        } else if (item.action === 'update' && item.node_id) {
          const node = state.nodes.find((candidate) => candidate.meta.id === item.node_id) as MockNode
          const head = deps.headOf(node)
          const revision: Revision = {
            ...head,
            id: mockUlid(Date.now()),
            rev: deps.nextRev(node),
            parent_revision_id: head.id,
            author: deps.actor,
            source: 'web',
            message: `取り込み: ${item.file}（送り手 ${exportedBy ?? '不明'}）`,
            created_at: new Date().toISOString(),
            body: entry.body,
            tldr,
            ...(title ? { title } : {}),
          }
          node.revisions.push(revision)
          deps.applyRevision(node, revision)
          deps.recordChange(node, revision.id)
        }
      }
    }

    const counts: Record<ImportAction, number> = { create: 0, update: 0, unchanged: 0, skip: 0, failed: 0 }
    for (const item of items) counts[item.action] += 1
    if (items.some((item) => item.notes.some((note) => note.includes('memory')))) warnings.push({ code: 'kind_changed', message: '種類を読み替えたノードがあります' })
    return { sha256: hash, applied: !options.dryRun, exported_by: exportedBy, items, counts, files: { ...attachments, reused: 0 }, warnings }
  }

  return {
    async exportPreview(body) {
      const { nodes, warnings } = select(body)
      return deps.delay(previewOf(nodes, warnings, body.file_ids))
    },
    exportDownload,
    importFiles,
  }
}

/** frontmatter の写し（見本は 1 行 1 項目の JSON 値だけを読む。本物は markdown-core の frontmatter）。 */
function parseMarkdown(file: string, text: string): { file: string; sourcePath: string | null; meta: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  const meta: Record<string, unknown> = {}
  if (match) {
    for (const line of (match[1] ?? '').split(/\r?\n/)) {
      const kv = /^([a-z_]+):\s*(.*)$/.exec(line)
      if (!kv?.[1]) continue
      const raw = kv[2] ?? ''
      try {
        meta[kv[1]] = JSON.parse(raw)
      } catch {
        meta[kv[1]] = raw
      }
    }
  }
  const body = match ? (match[2] ?? '') : text
  const path = typeof meta.path === 'string' ? meta.path : `/${file.replace(/^.*[:/]/, '').replace(/\.md$/i, '').toLowerCase()}`
  return { file, sourcePath: validateNodePath(path) ? null : path, meta, body }
}

function commonPrefix(paths: string[]): string {
  const split = paths.map((path) => path.split('/').filter(Boolean))
  const first = split[0] ?? []
  let depth = 0
  while (depth < first.length - 1 && split.every((segments) => segments[depth] === first[depth])) depth += 1
  return depth === 0 ? '/' : `/${first.slice(0, depth).join('/')}`
}

