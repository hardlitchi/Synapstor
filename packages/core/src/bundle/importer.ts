import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, statSync } from 'node:fs'

import { rewriteLinks } from '@synapstor/markdown-core'
import {
  BUNDLE_MANIFEST_FILE,
  BundleManifestSchema,
  IMPORT_DROPPED_TAG_NAMESPACES,
  IMPORT_SOURCE_TAG,
  LIMITS,
  SynapstorError,
  TagSchema,
  extractFileIds,
  isSynapstorError,
  validateNodePath,
  type BundleManifest,
  type ImportConflictMode,
  type ImportPlan,
  type ImportPlanItem,
  type ImportStatus,
  type NodeWithBody,
  type Principal,
  type RevisionSource,
  type SharingWarning,
} from '@synapstor/shared'

import type { FileStore } from '../files/store.js'
import type { ImportOriginRecord } from '../repositories.js'
import type { SynapstorCore } from '../service/core.js'
import { forbidden, validationFailed } from '../service/errors.js'
import { createUlidGenerator, type IdGenerator } from '../util/ulid.js'
import { DirectoryBundleReader, directoryBundleHash, type BundleEntryReader } from './directory.js'
import { normalizeImportPrefix, prepareMarkdown, type PreparedMarkdown } from './markdown-file.js'
import { ZipReader, bufferSource, bundleInvalid, fileSource, payloadTooLarge, type ZipSource } from './zip.js'

/**
 * =============================================================================
 * 取り込み（.md と バンドル、decisions §26 / sharing.md §3）
 * =============================================================================
 * Web（POST /api/import）と CLI（synapstor import <file>）が同じこれを呼ぶ。
 *
 * 2 段階: dryRun で計画（作成 / 更新 / 変更なし / 飛ばし / 失敗）を返し、人が確かめてから同じ入力と選択で実行する。
 * 計画の sha256 は入力の中身と選択から作るので、実行時に expect で照合すれば、確かめたものと違うものは入らない。
 *
 * 進めかた（どれも、ノードを 1 つ書く前に終える）:
 *   1. 読む: zip の構造・名前・マニフェスト・各 .md の CRC と sha256。zip が壊れていれば全体を断る
 *   2. 決める: 行き先のパス（prefix・衝突の扱い）、kind・タグ・status の読み替え、受け手の id（先に振る）
 *   3. 添付: 本文が指すものだけ展開して sha256 を確かめ、実行なら FileStore.save に通す（種類の判定・Exif の除去・
 *      上限を受け手でやり直す。zip の中の拡張子や名前は信じない）。内容アドレスなので、ここで止まっても残って無害
 *   4. 書く: 作成 → 更新 → 後回しにした relations。1 件の失敗は items に出し、残りは続ける
 *
 * 送り手の id は使わず振り直し、送り手の id → 受け手の id の対応で本文のリンクと relations を書き換える。
 * 再取り込みは import_origins（送り手の id）で照合し、パスが変わっていても同じノードの更新とみなす。ただし
 * 前の取り込みと送り手の表示名が同じで、そのノードが今回の prefix の下にあるときだけ。id は誰でも名乗れるので、
 * id だけで当てると、別の送り手のバンドルで prefix の外の（前に別の人から取り込んだ）ノードを上書きできてしまう。
 * 受け手が取り込んだ後に本文・tldr・タグを直していたら、update でも上書きしない（skip）。
 */

export interface ImportInputFile {
  /** アップロードやファイルの名前（`a.md`、`foo.synapstor.zip`）。表示と種類の判定に使い、保存先には使わない。 */
  name: string
  /** 中身のファイル（大きな zip をメモリに載せないため）。bytes とどちらか。 */
  path?: string
  bytes?: Uint8Array
  /**
   * 展開したバンドルのフォルダ（bundle.json がある。git に置いて受け渡す形、decisions §47）。path・bytes の代わり。
   * 中身は zip と同じ検査で読む（DirectoryBundleReader）。
   */
  dir?: string
}

export interface BundleImportOptions {
  prefix?: string
  conflict?: ImportConflictMode
  status?: ImportStatus
  dryRun?: boolean
  /** 計画の sha256。違えば IMPORT_PLAN_STALE。 */
  expect?: string
  /** 版の source（web / cli）。 */
  source?: RevisionSource
  /**
   * 件数ごとにイベントループを返す（serve から呼ぶとき）。2000 件の解析と書き込みを同期で続けると、
   * その間ほかの API（MCP も）がすべて止まるため。CLI は 1 本だけなので要らない。
   */
  yieldToEventLoop?: boolean
}

export interface BundleImporterDeps {
  core: SynapstorCore
  /** 添付の置き場。null なら添付は入れず、警告にする。 */
  files: FileStore | null
  newId?: IdGenerator
  /** 1 回の取り込みで展開する .md の合計（既定 LIMITS.importBodiesMaxBytes。テストで小さくする）。 */
  bodiesMaxBytes?: number
}

/** `.md` 1 件の上限。本文の上限に frontmatter のぶんを足したもの（本文そのものは createNode が上限で見る）。 */
const MD_MAX_BYTES = LIMITS.bodyMaxBytes + 64 * 1024
/** 取り込んだノードに付けない kind。project / app は状況画面の、scratchpad は個人のもの。 */
const DEMOTED_KINDS = new Set(['project', 'app', 'scratchpad'])
/** 再取り込みの照合で見る、同じ送り手の id の記録の数（新しい順）。 */
const ORIGIN_LOOKUP_MAX = 50
/** 送り手のバンドルから無くなったノードを探すときに見る、同じ送り手の記録の数（新しい順）。 */
const UPSTREAM_LOOKUP_MAX = 10_000
/** 無くなったノードを 1 件ずつ警告に出す数。超えた分は件数だけ。 */
const UPSTREAM_LIST_MAX = 20
/** イベントループを返す間隔（件数）。 */
const YIELD_EVERY = 20

interface LoadedBundle {
  name: string
  reader: BundleEntryReader
  manifest: BundleManifest
  close(): void
}

interface Candidate {
  file: string
  sourceName: string
  sourcePath: string | null
  prepared: PreparedMarkdown | null
  error: string | null
  originId: string | null
  originRev: number | null
  exportedBy: string | null
  bundle: LoadedBundle | null
}

type Target = { mode: 'create'; id: string; path: string } | { mode: 'update'; node: NodeWithBody } | { mode: 'none' }

interface Planned {
  item: ImportPlanItem
  cand: Candidate
  target: Target
  kind: string
  tags: string[]
  /** 再取り込みで当たった、受け手の同じノード（送り手の id で照合したもの）。リンクの付け替え先になる。 */
  same?: string
}

/** 1 回の取り込みの間の状態（本文の合計と、イベントループを返す間隔）。 */
interface RunState {
  bodyBytes: number
  bodiesMaxBytes: number
  steps: number
  pause: () => Promise<void>
}

export class BundleImporter {
  private readonly core: SynapstorCore
  private readonly files: FileStore | null
  private readonly newId: IdGenerator
  private readonly bodiesMaxBytes: number

  constructor(deps: BundleImporterDeps) {
    this.core = deps.core
    this.files = deps.files
    this.newId = deps.newId ?? createUlidGenerator(deps.core.clock)
    this.bodiesMaxBytes = deps.bodiesMaxBytes ?? LIMITS.importBodiesMaxBytes
  }

  async run(principal: Principal, inputs: ImportInputFile[], options: BundleImportOptions = {}): Promise<ImportPlan> {
    // 共有は人が行う（sharing.md §5）。エージェントのトークンからは入れさせない
    if (principal.role !== 'human') throw forbidden('取り込みは人だけができます', 'Import shared bundles in the web UI or with `synapstor import` on the host.')
    if (inputs.length === 0) throw validationFailed('取り込むファイルがありません', [{ path: 'file', message: 'at least one .md or .zip is required' }], 'Attach one or more .md / .zip files.')
    const normalized = normalizeImportPrefix(options.prefix)
    if ('error' in normalized) {
      throw validationFailed(`prefix ${options.prefix} は使えません: ${normalized.error}`, [{ path: 'prefix', message: normalized.error }], 'Use a lowercase path such as /shared/taro, or leave it empty.')
    }
    const prefix = normalized.prefix
    const conflict = options.conflict ?? 'skip'
    const status = options.status ?? 'draft'
    for (const input of inputs) {
      if (input.dir === undefined && !/\.(md|markdown|zip)$/i.test(input.name)) {
        throw validationFailed(`${input.name} は取り込めません`, [{ path: 'file', message: 'only .md and .zip are accepted' }], 'Import .md files or .synapstor.zip bundles (HTML and PDF are read-only exports).')
      }
    }

    const sha256 = await planHash(inputs, { prefix, conflict, status })
    if (options.expect !== undefined && options.expect !== sha256) {
      throw new SynapstorError(
        'IMPORT_PLAN_STALE',
        '確かめた計画とアップロードが違います',
        'The files or options changed after the dry run. Run the dry run again, review the plan, and import with its sha256.',
      )
    }

    const warnings: SharingWarning[] = []
    const bundles: LoadedBundle[] = []
    const state: RunState = { bodyBytes: 0, bodiesMaxBytes: this.bodiesMaxBytes, steps: 0, pause: async () => undefined }
    if (options.yieldToEventLoop) {
      state.pause = () => (++state.steps % YIELD_EVERY === 0 ? new Promise<void>((resolve) => setImmediate(resolve)) : Promise.resolve())
    }
    try {
      // 1. 読む（zip が壊れていれば、ここで全体を断る）
      const candidates: Candidate[] = []
      for (const input of inputs) {
        if (isBundleInput(input)) {
          const bundle = this.openBundle(input)
          bundles.push(bundle)
          candidates.push(...(await this.readBundle(bundle, prefix, warnings, state)))
        } else {
          candidates.push(this.readMarkdown(input, prefix, state))
          await state.pause()
        }
      }

      // 2. 決める
      const planned = this.plan(candidates, conflict, status, prefix, warnings)
      for (const bundle of bundles) this.reportUpstreamRemoved(bundle, prefix, warnings)

      // 3. 添付
      const fileMap = new Map<string, string>()
      const files = await this.attachments(principal, planned, bundles, options.dryRun === true, fileMap, warnings, state)

      const plan: ImportPlan = {
        sha256,
        applied: false,
        exported_by: bundles.find((b) => b.manifest.exported_by)?.manifest.exported_by ?? null,
        items: planned.map((p) => p.item),
        counts: { create: 0, update: 0, unchanged: 0, skip: 0, failed: 0 },
        files,
        warnings,
      }

      // 4. 書く
      if (options.dryRun !== true) {
        await this.write(principal, planned, fileMap, sha256, options.source ?? 'web', state)
        plan.applied = true
      }
      for (const item of plan.items) plan.counts[item.action]++
      return plan
    } finally {
      for (const bundle of bundles) bundle.close()
    }
  }

  /**
   * バンドルのマニフェストにある送り手の表示名（最初に見つかったもの）。CLI が既定の取り込み先（`/shared/<slug>`）を
   * 決めるのに使う。中身は展開しない（中央ディレクトリとマニフェストだけを読む）。
   */
  exportedByOf(inputs: ImportInputFile[]): string | null {
    for (const input of inputs) {
      if (!isBundleInput(input)) continue
      const bundle = this.openBundle(input)
      try {
        if (bundle.manifest.exported_by) return bundle.manifest.exported_by
      } finally {
        bundle.close()
      }
    }
    return null
  }

  // --- 1. 読む ---------------------------------------------------------------------

  private openBundle(input: ImportInputFile): LoadedBundle {
    let source: ZipSource & { close?(): void }
    if (input.dir !== undefined) return this.openDirectory(input.name, input.dir)
    if (input.bytes) source = bufferSource(input.bytes)
    else if (input.path) source = fileSource(input.path)
    else throw validationFailed(`${input.name} の中身がありません`, [{ path: 'file', message: 'empty' }])
    const close = () => source.close?.()
    try {
      return this.loadManifest(input.name, ZipReader.open(source), close)
    } catch (error) {
      close()
      throw error
    }
  }

  private openDirectory(name: string, dir: string): LoadedBundle {
    let reader: DirectoryBundleReader
    try {
      reader = DirectoryBundleReader.open(dir)
    } catch (error) {
      if (isSynapstorError(error)) throw error
      throw bundleInvalid(`cannot read the folder (${(error as Error).message})`)
    }
    return this.loadManifest(name, reader, () => undefined)
  }

  /** マニフェストを読んで確かめる（zip とフォルダで同じ）。 */
  private loadManifest(name: string, reader: BundleEntryReader, close: () => void): LoadedBundle {
    const entry = reader.get(BUNDLE_MANIFEST_FILE)
    if (!entry) throw bundleInvalid(`${BUNDLE_MANIFEST_FILE} is missing (not a Synapstor bundle)`)
    if (entry.size > LIMITS.bundleManifestMaxBytes) throw bundleInvalid(`${BUNDLE_MANIFEST_FILE} is too large`)
    let json: unknown
    try {
      json = JSON.parse(decodeUtf8(reader.read(entry, LIMITS.bundleManifestMaxBytes)) ?? '')
    } catch (error) {
      if (isSynapstorError(error)) throw error
      throw bundleInvalid(`${BUNDLE_MANIFEST_FILE} is not valid JSON`)
    }
    const parsed = BundleManifestSchema.safeParse(json)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!
      throw bundleInvalid(`${BUNDLE_MANIFEST_FILE}: ${issue.path.join('.') || '(root)'} ${issue.message}`)
    }
    const manifest = parsed.data
    // マニフェストの指すエントリはすべて在ること。重複も断る（どちらを正とするかが決められないため）
    const names = new Set<string>()
    for (const ref of [...manifest.nodes.map((n) => n.file)]) {
      if (names.has(ref)) throw bundleInvalid(`${BUNDLE_MANIFEST_FILE}: duplicate file ${ref}`)
      names.add(ref)
    }
    for (const ref of [...manifest.nodes.map((n) => n.file), ...manifest.files.map((f) => f.file)]) {
      const found = reader.get(ref)
      if (!found || found.directory) throw bundleInvalid(`${BUNDLE_MANIFEST_FILE} lists ${ref}, which is not in the bundle`)
    }
    if (new Set(manifest.nodes.map((n) => n.id)).size !== manifest.nodes.length) throw bundleInvalid(`${BUNDLE_MANIFEST_FILE}: duplicate node id`)
    return { name, reader, manifest, close }
  }

  /**
   * 同じ送り手から前に取り込み、今回のバンドルに無いノードを知らせる（decisions §47）。git で受け渡すと、送り手が
   * 外したノードは木から消えるだけで、受け手は気づけないため。手元のノードは触らない（引退・保管は受け手が選ぶ）。
   * 対象は、送り手の今回の範囲（manifest.root）の下にあったもの・最後に書いたのがこの送り手の取り込み・今回の
   * prefix の下にあって現役のもの。送り手が範囲を狭めて書き出したときに、範囲の外を「無くなった」と言わないため。
   */
  private reportUpstreamRemoved(bundle: LoadedBundle, prefix: string, warnings: SharingWarning[]): void {
    const sender = bundle.manifest.exported_by
    if (!sender) return
    const present = new Set(bundle.manifest.nodes.map((n) => n.id))
    const root = bundle.manifest.root === '/' ? '' : bundle.manifest.root
    const origins = this.core.repos.importOrigins
    const seen = new Set<string>()
    const gone: string[] = []
    for (const record of origins.listBySender(sender, UPSTREAM_LOOKUP_MAX)) {
      if (seen.has(record.node_id)) continue
      seen.add(record.node_id)
      if (!record.origin_id || present.has(record.origin_id)) continue
      if (record.origin_path === null || !underPrefix(record.origin_path, root)) continue
      if (origins.latestForNode(record.node_id)?.id !== record.id) continue
      const node = this.core.repos.nodes.findById(record.node_id)
      if (!node || node.status === 'archived' || node.status === 'deprecated' || !underPrefix(node.path, prefix)) continue
      gone.push(node.path)
    }
    gone.sort()
    for (const path of gone.slice(0, UPSTREAM_LIST_MAX)) {
      warnings.push({ code: 'upstream_removed', path, message: `送り手（${sender}）のバンドルにありません。手元はそのままです（要らなければ引退にしてください）` })
    }
    if (gone.length > UPSTREAM_LIST_MAX) {
      warnings.push({ code: 'upstream_removed', message: `送り手（${sender}）のバンドルに無いノードがほかに ${gone.length - UPSTREAM_LIST_MAX} 件あります（手元はそのままです）` })
    }
  }

  private async readBundle(bundle: LoadedBundle, prefix: string, warnings: SharingWarning[], state: RunState): Promise<Candidate[]> {
    const { reader, manifest } = bundle
    const listed = new Set([BUNDLE_MANIFEST_FILE, ...manifest.nodes.map((n) => n.file), ...manifest.files.map((f) => f.file)])
    const unlisted = reader.entries.filter((entry) => !entry.directory && !listed.has(entry.name)).length
    if (unlisted > 0) warnings.push({ code: 'unlisted_entry', message: `${bundle.name}: マニフェストに無いエントリ ${unlisted} 個は読みませんでした` })

    const out: Candidate[] = []
    for (const node of manifest.nodes) {
      await state.pause()
      const entry = reader.get(node.file)!
      const base: Candidate = {
        file: `${bundle.name}:${node.file}`,
        sourceName: bundle.name,
        sourcePath: node.path,
        prepared: null,
        error: null,
        originId: node.id,
        originRev: node.rev,
        exportedBy: manifest.exported_by,
        bundle,
      }
      // 1 件だけ大きすぎる .md は、その 1 件を失敗にする（残りは取り込める。壊れているわけではないため）
      if (entry.size > MD_MAX_BYTES) {
        out.push({ ...base, error: tooLargeNote() })
        continue
      }
      takeBodyBudget(state, entry.size)
      const data = reader.read(entry, MD_MAX_BYTES)
      if (createHash('sha256').update(data).digest('hex') !== node.sha256) throw bundleInvalid(`sha256 mismatch: ${node.file}`)
      const text = decodeUtf8(data)
      if (text === null) throw bundleInvalid(`not UTF-8: ${node.file}`)
      try {
        // パスはマニフェストを正とする（frontmatter と食い違っても、zip の構造と sha256 で確かめた方を使う）
        const prepared = prepareMarkdown(text, node.file.replace(/^nodes\//, ''), '', { kind: 'spec', status: 'draft' })
        const path = `${prefix}${node.path}`
        const problem = validateNodePath(path)
        if (problem) throw new Error(`パス ${path} は使えません: ${problem}`)
        prepared.path = path
        prepared.sourcePath = node.path
        out.push({ ...base, prepared })
      } catch (error) {
        out.push({ ...base, error: (error as Error).message })
      }
    }
    return out
  }

  private readMarkdown(input: ImportInputFile, prefix: string, state: RunState): Candidate {
    const base: Candidate = { file: input.name, sourceName: input.name, sourcePath: null, prepared: null, error: null, originId: null, originRev: null, exportedBy: null, bundle: null }
    let data: Buffer
    try {
      if (input.bytes) data = Buffer.from(input.bytes)
      else {
        if (statSync(input.path!).size > MD_MAX_BYTES) return { ...base, error: tooLargeNote() }
        data = readFileSync(input.path!)
      }
    } catch {
      return { ...base, error: '読めませんでした' }
    }
    if (data.length > MD_MAX_BYTES) return { ...base, error: tooLargeNote() }
    takeBodyBudget(state, data.length)
    const text = decodeUtf8(data)
    if (text === null) return { ...base, error: 'UTF-8 のテキストではありません' }
    try {
      const prepared = prepareMarkdown(text, relativeName(input.name), prefix, { kind: 'spec', status: 'draft' })
      return { ...base, prepared, sourcePath: prepared.sourcePath, originId: prepared.id, originRev: prepared.originRev }
    } catch (error) {
      return { ...base, error: (error as Error).message }
    }
  }

  // --- 2. 決める -------------------------------------------------------------------

  private plan(candidates: Candidate[], conflict: ImportConflictMode, status: ImportStatus, prefix: string, warnings: SharingWarning[]): Planned[] {
    const repos = this.core.repos
    const reserved = new Set<string>()
    const seenOrigins = new Set<string>()
    const planned: Planned[] = []
    for (const cand of candidates) {
      const item: ImportPlanItem = { file: cand.file, source_path: cand.sourcePath, path: null, node_id: null, action: 'failed', notes: [] }
      const none: Planned = { item, cand, target: { mode: 'none' }, kind: 'spec', tags: [] }
      if (!cand.prepared) {
        item.notes.push(cand.error ?? '読めませんでした')
        planned.push(none)
        continue
      }
      const prepared = cand.prepared
      item.notes.push(...prepared.notes)
      const kind = this.normalizeKind(prepared.kind, item, warnings, prepared.path)
      const tags = normalizeTags(prepared.tags, item, warnings, prepared.path)
      prepared.status = status
      const entry: Planned = { item, cand, target: { mode: 'none' }, kind, tags }
      planned.push(entry)

      if (cand.originId !== null) {
        if (seenOrigins.has(cand.originId)) {
          item.action = 'skip'
          item.path = prepared.path
          item.notes.push('同じノードが入力の中に 2 回あります（先のものを使います）')
          continue
        }
        seenOrigins.add(cand.originId)
        // 再取り込み: 送り手の id で前に取り込んだノードを探す（パスが変わっていても同じノード）
        const found = this.findOrigin(cand, prefix)
        if (found.mismatch) {
          item.notes.push('送り手の id は前に取り込んだノードと同じですが、送り手か取り込み先が違うので別のノードとして扱います')
          warnings.push({
            code: 'origin_mismatch',
            path: prepared.path,
            message: `${cand.file}: 前に取り込んだノード（${found.mismatch}）と送り手の id が同じですが、送り手の表示名が違うか今回の取り込み先の外にあるので、同じノードとはみなしません`,
          })
        }
        const previous = found.node
        if (previous && found.record) {
          item.path = previous.path
          item.node_id = previous.id
          entry.same = previous.id
          reserved.add(previous.path)
          if (conflict !== 'update') {
            item.action = 'skip'
            item.notes.push(`取り込み済みです（${previous.path} r${previous.rev}。差し替えるには「更新」を選びます）`)
            continue
          }
          const recorded = found.record.origin_rev
          if (recorded !== null && cand.originRev !== null && cand.originRev <= recorded) {
            item.action = 'unchanged'
            item.notes.push(`前に取り込んだ版（元の rev ${recorded}）から新しくなっていません`)
            continue
          }
          // 受け手が取り込んだ後に直していたら、送り手の新しい版で黙って消さない
          const edited = this.editedSinceImport(previous)
          if (edited) {
            item.action = 'skip'
            item.notes.push(`手元で編集されています（r${edited.from} → r${edited.to}）。送り手の新しい版は入れません（別の名前で入れるには取り込み先を変えます）`)
            continue
          }
          item.action = 'update'
          entry.target = { mode: 'update', node: previous }
          continue
        }
      }

      const existing = repos.nodes.findByPath(prepared.path)
      if (!existing && !reserved.has(prepared.path)) {
        reserved.add(prepared.path)
        item.action = 'create'
        item.path = prepared.path
        entry.target = { mode: 'create', id: this.newId(), path: prepared.path }
        continue
      }
      if (conflict === 'skip' || (conflict === 'update' && !existing)) {
        item.action = existing ? 'skip' : 'failed'
        item.path = prepared.path
        if (existing) item.node_id = existing.id
        item.notes.push(existing ? `${prepared.path} に既にあります（r${existing.rev}）` : `${prepared.path} が入力の中で重なっています`)
        continue
      }
      if (conflict === 'rename') {
        const renamed = freePath(prepared.path, (p) => reserved.has(p) || repos.nodes.findByPath(p) !== null)
        if (!renamed) {
          item.notes.push(`${prepared.path} の空いた名前が見つかりません`)
          continue
        }
        reserved.add(renamed)
        item.action = 'create'
        item.path = renamed
        item.notes.push(`${prepared.path} に既にあるので ${renamed} にしました`)
        entry.target = { mode: 'create', id: this.newId(), path: renamed }
        continue
      }
      // update: 同じパスの既存のノードを差し替える
      item.action = 'update'
      item.path = existing!.path
      item.node_id = existing!.id
      reserved.add(existing!.path)
      entry.target = { mode: 'update', node: existing! }
    }
    return planned
  }

  /**
   * 送り手の id の記録から、同じノードとみなせるものを探す。前の取り込みと送り手の表示名が同じ（.md 同士なら
   * どちらも無し）で、そのノードが今回の prefix の下に生きているものだけ。記録はあるのに当たらなかったときは
   * mismatch にそのノードのパスを返す（警告にする。黙って別のノードを作ると、利用者には理由が分からないため）。
   */
  private findOrigin(cand: Candidate, prefix: string): { record: ImportOriginRecord | null; node: NodeWithBody | null; mismatch: string | null } {
    const repos = this.core.repos
    let mismatch: string | null = null
    for (const record of repos.importOrigins.listByOrigin(cand.originId!, ORIGIN_LOOKUP_MAX)) {
      const node = repos.nodes.findById(record.node_id)
      if (!node || node.status === 'archived') continue
      if (record.exported_by === cand.exportedBy && underPrefix(node.path, prefix)) return { record, node, mismatch: null }
      mismatch ??= node.path
    }
    return { record: null, node: null, mismatch }
  }

  /**
   * 取り込んだ後に受け手が本文・tldr・表題・タグを直したか。そのノードに取り込みが最後に書いた版と head を比べる
   * （パスの移動や status の変更は「直した」に数えない。置き場所を変えても、送り手の新しい版は受け取れるように）。
   */
  private editedSinceImport(node: NodeWithBody): { from: number; to: number } | null {
    const repos = this.core.repos
    const record = repos.importOrigins.latestForNode(node.id)
    if (!record || record.revision_id === node.head_revision_id) return null
    const written = repos.revisions.findById(record.revision_id)
    if (!written) return null
    const same =
      withFinalNewline(written.body) === withFinalNewline(node.body) &&
      written.tldr === node.tldr &&
      (written.title ?? null) === (node.title ?? null) &&
      sameList(written.tags, node.tags)
    return same ? null : { from: written.rev, to: node.rev }
  }

  private normalizeKind(kind: string, item: ImportPlanItem, warnings: SharingWarning[], path: string): string {
    if (DEMOTED_KINDS.has(kind)) {
      item.notes.push(`kind ${kind} は memory にしました`)
      warnings.push({ code: 'kind_changed', path, message: `kind ${kind} は取り込めないので memory にしました（${kind} は手元の状況画面・個人のメモのためのもの）` })
      return 'memory'
    }
    if (!this.core.plugins.getKind(kind)) {
      item.notes.push(`知らない kind ${kind} は spec にしました`)
      warnings.push({ code: 'kind_changed', path, message: `この Synapstor に無い kind ${kind} は spec にしました（プラグインを入れれば同じ kind で取り込めます）` })
      return 'spec'
    }
    return kind
  }

  // --- 3. 添付 ---------------------------------------------------------------------

  private async attachments(
    principal: Principal,
    planned: Planned[],
    bundles: LoadedBundle[],
    dryRun: boolean,
    fileMap: Map<string, string>,
    warnings: SharingWarning[],
    state: RunState,
  ): Promise<ImportPlan['files']> {
    // 書く本文が指すものだけ（飛ばすノードの添付まで入れない）
    const wanted = new Map<LoadedBundle, Set<string>>()
    const mdLinked = new Set<string>()
    for (const p of planned) {
      if (p.target.mode === 'none' || !p.cand.prepared) continue
      for (const id of extractFileIds(p.cand.prepared.body)) {
        if (p.cand.bundle) {
          const set = wanted.get(p.cand.bundle) ?? new Set<string>()
          set.add(id)
          wanted.set(p.cand.bundle, set)
        } else mdLinked.add(id)
      }
    }
    if (mdLinked.size > 0) warnings.push({ code: 'file_missing', message: `.md の本文が指す添付 ${mdLinked.size} 件は入っていません（リンクはそのまま残ります）` })

    const result = { count: 0, bytes: 0, reused: 0 }
    const shas = new Set<string>()
    const jobs: Array<{ bundle: LoadedBundle; row: BundleManifest['files'][number] }> = []
    for (const bundle of bundles) {
      const ids = wanted.get(bundle)
      if (!ids) continue
      for (const row of bundle.manifest.files) {
        if (!ids.has(row.id)) continue
        jobs.push({ bundle, row })
        result.count++
        if (!shas.has(row.sha256)) {
          shas.add(row.sha256)
          result.bytes += row.size
        }
      }
    }
    const maxBytes = this.files?.maxBytes ?? LIMITS.fileMaxBytesDefault
    // 先に全部の中身を確かめる（壊れた添付が 1 つでもあれば、何も置かないうちに断る）。
    // 値が false のものは大きすぎて確かめていない。宣言の sha256 は誰でも書けるので、確かめていないものを
    // 「同じ中身が手元にある」として受け手の既存の添付に付け替えてはいけない（他人の添付を指させ、再書き出しで漏らせる）
    const verified = new Map<string, boolean>()
    for (const { bundle, row } of jobs) {
      const key = `${bundle.name}\0${row.file}`
      if (verified.has(key)) continue
      const entry = bundle.reader.get(row.file)!
      if (row.size !== entry.size) throw bundleInvalid(`size mismatch: ${row.file}`)
      if (entry.size > maxBytes) {
        warnings.push({ code: 'file_missing', message: `添付 ${row.name} は大きすぎるので入れません（上限 ${Math.floor(maxBytes / 1024 / 1024)}MB）` })
        verified.set(key, false)
        continue
      }
      const data = bundle.reader.read(entry, maxBytes)
      if (createHash('sha256').update(data).digest('hex') !== row.sha256) throw bundleInvalid(`sha256 mismatch: ${row.file}`)
      verified.set(key, true)
      await state.pause()
    }

    for (const { bundle, row } of jobs) {
      if (verified.get(`${bundle.name}\0${row.file}`) !== true) continue
      const reuse = this.reusable(row.sha256)
      if (reuse) {
        result.reused++
        fileMap.set(row.id, reuse)
        continue
      }
      if (!this.files) {
        warnings.push({ code: 'file_missing', message: `添付 ${row.name} は入れられません（この Synapstor では添付が無効です）` })
        continue
      }
      const entry = bundle.reader.get(row.file)!
      if (dryRun) continue
      try {
        const data = bundle.reader.read(entry, maxBytes)
        // フォルダは確かめた後に差し替えられ得るので、置く直前にもう一度確かめる
        if (createHash('sha256').update(data).digest('hex') !== row.sha256) throw bundleInvalid(`sha256 mismatch: ${row.file}`)
        const saved = await this.files.save(principal, row.name, oneChunk(data), data.length)
        fileMap.set(row.id, saved.file.id)
      } catch (error) {
        if (!isSynapstorError(error)) throw error
        warnings.push({ code: 'file_missing', message: `添付 ${row.name} を入れられませんでした: ${error.message}` })
      }
    }
    return result
  }

  /** 同じ中身が既にこのサーバーにあれば、その添付の id（行を増やさない。再取り込みで添付が重ならないように）。 */
  private reusable(sha256: string): string | null {
    for (const row of this.core.repos.files.findBySha(sha256)) {
      if (row.status === 'purged') continue
      if (!this.files || this.files.find(row.id)) return row.id
    }
    return null
  }

  // --- 4. 書く ---------------------------------------------------------------------

  private async write(principal: Principal, planned: Planned[], fileMap: Map<string, string>, uploadSha: string, source: RevisionSource, state: RunState): Promise<void> {
    const core = this.core
    const repos = core.repos
    const nodeMap = new Map<string, string>()
    const pathMap = new Map<string, string>()
    for (const p of planned) {
      const id = p.target.mode === 'create' ? p.target.id : p.target.mode === 'update' ? p.target.node.id : (p.same ?? null)
      if (!id) continue
      if (p.cand.originId) nodeMap.set(p.cand.originId, id)
      const path = p.target.mode === 'create' ? p.target.path : p.target.mode === 'update' ? p.target.node.path : p.item.path
      if (p.cand.sourcePath && path) pathMap.set(p.cand.sourcePath, path)
    }
    // 1 件だけの .md は送り手のパスを持たないことがある。対応の無いパスは触らない（null → untouched）
    const map = { node: nodeMap, file: fileMap, path: (path: string) => pathMap.get(path) ?? null }
    const deferred: Array<{ p: Planned; relations: Record<'depends_on' | 'supersedes' | 'refs', string[]> }> = []

    const reasonOf = (p: Planned) =>
      `取り込み: ${p.cand.sourceName}（送り手 ${p.cand.exportedBy ?? '不明'}、元の rev ${p.cand.originRev ?? '-'}）`.slice(0, LIMITS.reasonMaxChars)
    const originOf = (p: Planned, nodeId: string, revisionId: string) => ({
      id: this.newId(),
      node_id: nodeId,
      revision_id: revisionId,
      origin_id: p.cand.originId,
      origin_rev: p.cand.originRev,
      origin_path: p.cand.sourcePath,
      source_name: p.cand.sourceName.slice(0, 300),
      exported_by: p.cand.exportedBy,
      upload_sha256: uploadSha,
      imported_by: principal.actor,
      imported_at: core.clock.now().toISOString(),
      origin_tags: p.tags.filter((tag) => tag !== IMPORT_SOURCE_TAG),
    })
    const fail = (p: Planned, error: unknown) => {
      p.item.action = 'failed'
      p.item.notes.push(messageOf(error))
    }

    const prepare = (p: Planned) => {
      const prepared = p.cand.prepared!
      const rewritten = rewriteLinks(prepared.body, map)
      if (rewritten.untouched > 0) p.item.notes.push(`取り込んだ範囲の外を指すリンク ${rewritten.untouched} 個はそのままです`)
      const relations = { depends_on: [] as string[], supersedes: [] as string[], refs: [] as string[] }
      let dropped = 0
      for (const type of ['depends_on', 'supersedes', 'refs'] as const) {
        for (const id of prepared.relations[type]) {
          const mapped = nodeMap.get(id)
          if (mapped) relations[type].push(mapped)
          else dropped++
        }
      }
      if (dropped > 0) p.item.notes.push(`取り込んだ範囲の外を指す relations ${dropped} 個は外しました`)
      return { prepared, body: rewritten.body, relations }
    }

    // 作成。relations の相手がまだ無ければ後回し（全部作ってから足す）
    for (const p of planned) {
      if (p.target.mode !== 'create') continue
      const target = p.target
      await state.pause()
      try {
        const { prepared, body, relations } = prepare(p)
        const now: Partial<Record<'depends_on' | 'supersedes' | 'refs', string[]>> = {}
        let later = false
        for (const type of ['depends_on', 'supersedes', 'refs'] as const) {
          const exists = relations[type].filter((id) => repos.nodes.findById(id) !== null)
          if (exists.length > 0) now[type] = exists
          if (exists.length !== relations[type].length) later = true
        }
        const outcome = core.bulkWrite(principal, () =>
          repos.transaction(() => {
            const result = core.createNode(
              principal,
              {
                path: target.path,
                kind: p.kind,
                tldr: prepared.tldr,
                body,
                tags: p.tags,
                status: prepared.status,
                ...(prepared.title !== undefined ? { title: prepared.title } : {}),
                ...now,
              },
              { id: target.id, message: reasonOf(p), source },
            )
            repos.importOrigins.insert(originOf(p, result.node.id, result.revision.id))
            return result
          }),
        )
        p.item.node_id = outcome.node.id
        if (later) deferred.push({ p, relations })
      } catch (error) {
        fail(p, error)
      }
    }

    // 更新（既存のノードを base_rev 付きで差し替える。人の書き込みなので即反映）
    for (const p of planned) {
      if (p.target.mode !== 'update') continue
      await state.pause()
      const node = repos.nodes.findById(p.target.node.id)
      if (!node) {
        fail(p, new Error('ノードが見つかりません'))
        continue
      }
      try {
        const { prepared, body, relations } = prepare(p)
        const input: Record<string, unknown> = { ref: node.id, base_rev: node.rev, reason: reasonOf(p) }
        const bodyChanged = withFinalNewline(node.body) !== withFinalNewline(body)
        if (bodyChanged) input.ops = [{ op: 'replace_body', text: body }]
        if (prepared.tldr !== node.tldr) input.tldr = prepared.tldr
        else if (bodyChanged) input.tldr_unchanged_ack = true
        const tags = mergeTags(p.tags, node, repos.importOrigins.latestForNode(node.id), repos)
        if (!sameList(tags, node.tags)) input.tags = tags
        if ((prepared.title ?? undefined) !== node.title) input.title = prepared.title ?? ''
        for (const type of ['depends_on', 'supersedes', 'refs'] as const) {
          if (!sameList(relations[type], node.relations[type] ?? [])) input[type] = relations[type]
        }
        const changed = Object.keys(input).some((key) => !['ref', 'base_rev', 'reason', 'tldr_unchanged_ack'].includes(key))
        if (!changed) {
          p.item.action = 'unchanged'
          p.item.notes.push('中身は同じです')
          continue
        }
        if (p.kind !== node.kind) p.item.notes.push(`kind は変えません（${node.kind} のまま）`)
        core.bulkWrite(principal, () =>
          repos.transaction(() => {
            const result = core.proposeMutation(principal, input as Parameters<SynapstorCore['proposeMutation']>[1], { source })
            repos.importOrigins.insert(originOf(p, node.id, result.revision.id))
            if (result.outcome === 'proposed') p.item.notes.push('変更は提案になりました（承認待ち）')
          }),
        )
        p.item.node_id = node.id
      } catch (error) {
        fail(p, error)
      }
    }

    // 後回しにした relations（作ったノード同士が指し合うもの）
    for (const { p, relations } of deferred) {
      if (p.item.action !== 'create' || !p.item.node_id) continue
      await state.pause()
      try {
        const node = repos.nodes.findById(p.item.node_id)!
        const input: Record<string, unknown> = { ref: node.id, base_rev: node.rev, reason: `${reasonOf(p)}: relations` }
        let changed = false
        for (const type of ['depends_on', 'supersedes', 'refs'] as const) {
          const exists = relations[type].filter((id) => repos.nodes.findById(id) !== null)
          if (!sameList(exists, node.relations[type] ?? [])) {
            input[type] = exists
            changed = true
          }
        }
        if (changed) core.bulkWrite(principal, () => core.proposeMutation(principal, input as Parameters<SynapstorCore['proposeMutation']>[1], { source }))
      } catch (error) {
        p.item.notes.push(`relations を足せませんでした: ${messageOf(error)}`)
      }
    }
  }
}

// --- 小道具 ---------------------------------------------------------------------------

/**
 * 計画の sha256。各ファイルの名前と中身の sha256、選択（prefix・conflict・status）から作る。
 * 選択も入れるのは、計画を見た後で prefix を変えて実行すると、見た計画と違う場所に入るため。
 */
async function planHash(inputs: ImportInputFile[], choice: { prefix: string; conflict: string; status: string }): Promise<string> {
  const hash = createHash('sha256')
  hash.update(`synapstor-import-plan:1\n${JSON.stringify(choice)}\n`)
  for (const input of inputs) {
    // フォルダは bundle.json の中身で代表する（各ファイルは読むときに bundle.json の sha256 で確かめるので、
    // bundle.json が同じなら確かめた計画と同じ中身しか入らない）
    const content =
      input.dir !== undefined ? `dir:${directoryBundleHash(input.dir)}`
      : input.bytes ? createHash('sha256').update(input.bytes).digest('hex')
      : await hashFile(input.path!)
    hash.update(`${JSON.stringify(input.name)}\t${content}\n`)
  }
  return hash.digest('hex')
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

/** タグの読み替え: state: / assignee: / repo: / project: と規則に合わないものを捨て、source:import を足す。 */
function normalizeTags(tags: string[], item: ImportPlanItem, warnings: SharingWarning[], path: string): string[] {
  const kept: string[] = []
  const dropped: string[] = []
  for (const tag of tags) {
    if (droppedOnImport(tag)) dropped.push(tag)
    else if (!TagSchema.safeParse(tag).success) dropped.push(tag)
    else if (!kept.includes(tag) && tag !== IMPORT_SOURCE_TAG) kept.push(tag)
  }
  if (dropped.length > 0) {
    item.notes.push(`タグ ${dropped.join(', ')} は捨てました`)
    warnings.push({ code: 'tags_dropped', path, message: `タグ ${dropped.join(', ')} は捨てました（送り手の ToDo・担当・リポジトリ・プロジェクト、または規則に合わないもの）` })
  }
  return [...kept.slice(0, LIMITS.tagsMax - 1), IMPORT_SOURCE_TAG]
}

/**
 * 更新のタグ: 送り手の新しいタグに、受け手のタグを足したもの。受け手のタグとは、取り込みが捨てる名前空間
 * （state: / assignee: / repo: / project:。受け手の ToDo・担当）と、前の取り込みが書いていない（受け手が足した）もの。
 * 上限を超えるときは送り手のタグのほうを削る（受け手が付けたものが黙って消えないように）。
 */
function mergeTags(sender: string[], node: NodeWithBody, record: ImportOriginRecord | null, repos: SynapstorCore['repos']): string[] {
  // 前の取り込みが送り手から受け取ったタグ。記録の無い古い行は、その取り込みが書いた版のタグで代える
  const written = record ? (record.origin_tags ?? repos.revisions.findById(record.revision_id)?.tags ?? []) : []
  const kept = node.tags.filter((tag) => tag !== IMPORT_SOURCE_TAG && (droppedOnImport(tag) || !written.includes(tag)))
  const fromSender = sender.filter((tag) => tag !== IMPORT_SOURCE_TAG && !kept.includes(tag))
  const room = Math.max(0, LIMITS.tagsMax - 1 - kept.length)
  return [...fromSender.slice(0, room), ...kept.slice(0, LIMITS.tagsMax - 1), IMPORT_SOURCE_TAG]
}

function droppedOnImport(tag: string): boolean {
  const namespace = tag.includes(':') ? tag.slice(0, tag.indexOf(':')) : null
  return namespace !== null && (IMPORT_DROPPED_TAG_NAMESPACES as readonly string[]).includes(namespace)
}

function isBundleInput(input: ImportInputFile): boolean {
  return input.dir !== undefined || /\.zip$/i.test(input.name)
}

function underPrefix(path: string, prefix: string): boolean {
  return prefix === '' || path === prefix || path.startsWith(`${prefix}/`)
}

/** 本文の合計を数え、上限を超えたら全体を断る（何も書く前。ここで断れば途中まで入ることはない）。 */
function takeBodyBudget(state: RunState, bytes: number): void {
  state.bodyBytes += bytes
  if (state.bodyBytes > state.bodiesMaxBytes) {
    throw payloadTooLarge(
      `取り込む本文（.md）の合計が上限（${Math.max(1, Math.floor(state.bodiesMaxBytes / 1024 / 1024))}MB）を超えます`,
      'Split the export into smaller bundles (choose a narrower prefix) and import them one by one. Nothing was imported.',
    )
  }
}

function tooLargeNote(): string {
  return `大きすぎます（.md は ${Math.floor(MD_MAX_BYTES / 1024)}KB まで）`
}

/** `/a/b` が埋まっていれば `/a/b-2`、`/a/b-3` … の空いたもの。 */
function freePath(path: string, taken: (path: string) => boolean): string | null {
  for (let n = 2; n < 1000; n++) {
    const candidate = `${path}-${n}`
    if (validateNodePath(candidate) !== null) return null
    if (!taken(candidate)) return candidate
  }
  return null
}

function decodeUtf8(data: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^﻿/, '')
  } catch {
    return null
  }
}

/**
 * 入力の名前を、パスを作るための相対の名前にする。Web のアップロードは名前だけだが、CLI の `import --shared <dir>` は
 * フォルダの中の相対パス（`design/a.md`）を渡すので、フォルダの形を残す。`..` や空の段は落とす（保存先には使わないが、
 * パスを prefix の外へ出させない）。
 */
function relativeName(name: string): string {
  return name
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .join('/')
}

async function* oneChunk(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield data
}

function withFinalNewline(text: string): string {
  return text === '' || text.endsWith('\n') ? text : `${text}\n`
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i])
}

function messageOf(error: unknown): string {
  if (isSynapstorError(error)) {
    const issues = error.extra.issues
    return `${error.message}${issues && issues.length > 0 ? `: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}` : ''}`
  }
  return (error as Error).message
}
