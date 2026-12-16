import { createWriteStream, existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

import { BundleExporter, BundleImporter, FileStore, createUlidGenerator, openSynapstorCore, writeBundleDirectory, type ImportInputFile, type SynapstorCore, type WriteDirectoryReport } from '@synapstor/core'
import { closeCore, loadPlugins, type ResolvedConfig } from '@synapstor/server'
import { sharedPrefixFor, type ExportPreview, type ImportConflictMode, type ImportPlan, type ImportStatus, type SharingWarning } from '@synapstor/shared'

import { CliError } from './project.js'

/**
 * =============================================================================
 * 共有の CLI（decisions §26 / sharing.md）
 * =============================================================================
 * - `synapstor export bundle|md`: DB を直接開いて .synapstor.zip / .md を書く（読むだけなので serve と同時でよい）
 * - `synapstor import <file>...`: .md / .zip を core の BundleImporter で取り込む（DB 直書き、ADR 0012。
 *   フォルダの取り込み import.ts と同じく人の名前 human:<humanName> で書く）
 * Web（POST /api/export・/api/import）と同じ core の実装を呼ぶので、選びかた・読み替え・検査は同じになる。
 * - `export bundle --dir <フォルダ>` と `import <bundle.json のあるフォルダ>`: 同じ中身をフォルダに展開した形で、
 *   git に置いて個別のインスタンスの間で受け渡す（decisions §47）。git の操作（commit・push・pull）は人がする。
 */

async function openCore(config: ResolvedConfig): Promise<SynapstorCore> {
  // プラグインの kind（runbook など）を知らないと、取り込みで spec に読み替えてしまう
  const plugins = config.rootDir ? await loadPlugins({ plugins: config.plugins ?? [], rootDir: config.rootDir }) : []
  return openSynapstorCore(config.dbPath, { plugins, rateLimit: false })
}

function storeFor(config: ResolvedConfig, core: SynapstorCore): FileStore {
  return new FileStore({ repos: core.repos, clock: core.clock, newId: createUlidGenerator(core.clock) }, config.files)
}

export interface ExportOptions {
  format: 'md' | 'bundle'
  ids?: string[]
  prefix?: string
  depth?: number
  includeDrafts?: boolean
  exportedBy?: string
  /** 書き出し先。省けばカレントに、書き出しが決めた名前で。 */
  out?: string
  /** バンドルを zip にせず、このフォルダに展開して書く（git に置く形。変わったファイルだけ書く）。 */
  dir?: string
  log?: (line: string) => void
}

export async function exportShare(config: ResolvedConfig, options: ExportOptions): Promise<{ file: string; preview: ExportPreview; directory?: WriteDirectoryReport }> {
  const log = options.log ?? (() => undefined)
  const core = await openCore(config)
  try {
    const exporter = new BundleExporter({ repos: core.repos, analyzer: core.analyzer, clock: core.clock, files: storeFor(config, core) })
    const request = {
      format: options.format,
      ...(options.ids && options.ids.length > 0 ? { ids: options.ids } : {}),
      ...(options.prefix !== undefined ? { prefix: options.prefix } : {}),
      ...(options.depth !== undefined ? { depth: options.depth } : {}),
      ...(options.includeDrafts ? { include_drafts: true } : {}),
      ...(options.exportedBy ? { exported_by: options.exportedBy } : {}),
    }
    const selection = exporter.select(request)
    const preview = exporter.summarize(selection)
    for (const warning of preview.warnings) log(`  注意 ${warningLine(warning)}`)
    if (options.format === 'md') {
      const { filename, text } = exporter.markdown(selection)
      const file = resolve(options.out ?? filename)
      refuseOverwrite(file)
      await pipeline(Readable.from([text]), createWriteStream(file, { flags: 'wx' }))
      return { file, preview }
    }
    if (options.dir !== undefined) {
      const { manifest, inputs } = exporter.bundleEntries(selection)
      const dir = resolve(options.dir)
      return { file: dir, preview, directory: writeBundleDirectory(dir, manifest, inputs) }
    }
    const { filename, stream } = exporter.bundle(selection)
    const file = resolve(options.out ?? filename)
    refuseOverwrite(file)
    await pipeline(Readable.from(stream), createWriteStream(file, { flags: 'wx' }))
    return { file, preview }
  } finally {
    closeCore(core)
  }
}

export interface ImportFilesOptions {
  /**
   * 取り込むファイル。文字列はそのファイル（名前はファイル名）、name 付きはフォルダの中の相対パスを名前にする（--shared）。
   * dir 付きは展開したバンドルのフォルダ（bundle.json がある、decisions §47）。
   */
  files: Array<string | { name: string; path: string } | { name: string; dir: string }>
  /**
   * 取り込み先。省けば Web と同じく、バンドルの送り手の表示名から `/shared/<slug>`（表示名が無ければ付けない）。
   * `/` や空文字は「付けない」。
   */
  prefix?: string
  conflict?: ImportConflictMode
  status?: ImportStatus
  dryRun?: boolean
  log?: (line: string) => void
}

export async function importFiles(config: ResolvedConfig, options: ImportFilesOptions): Promise<ImportPlan> {
  const log = options.log ?? (() => undefined)
  const inputs: ImportInputFile[] = options.files.map((file) =>
    typeof file === 'string' ? { name: basename(file), path: resolve(file) }
    : 'dir' in file ? { name: file.name, dir: resolve(file.dir) }
    : { name: file.name, path: resolve(file.path) },
  )
  for (const input of inputs) {
    const where = input.dir ?? input.path!
    if (!existsSync(where)) throw new CliError(`${input.dir ? 'フォルダ' : 'ファイル'} ${where} がありません`)
  }
  const core = await openCore(config)
  try {
    const importer = new BundleImporter({ core, files: storeFor(config, core) })
    // 既定の取り込み先は Web と同じく送り手ごとに分ける（他人のノードが自分の木に混ざらないように）
    const resolved = options.prefix ?? sharedPrefixFor(importer.exportedByOf(inputs)) ?? ''
    log(`  取り込み先: ${resolved === '' || resolved === '/' ? '（付けない。送り手のパスのまま）' : resolved}${options.prefix === undefined ? '（--prefix で変えられます。--prefix / で付けません）' : ''}`)
    const plan = await importer.run(
      { actor: `human:${config.humanName}`, role: 'human' },
      inputs,
      {
        prefix: resolved,
        ...(options.conflict ? { conflict: options.conflict } : {}),
        ...(options.status ? { status: options.status } : {}),
        dryRun: options.dryRun === true,
        source: 'cli',
      },
    )
    const label = { create: '作成', update: '更新', unchanged: '変更なし', skip: '飛ばし', failed: '失敗' } as const
    for (const item of plan.items) {
      log(`  ${label[item.action].padEnd(4, '　')} ${item.file}${item.path ? ` → ${item.path}` : ''}${item.notes.length > 0 ? `（${item.notes.join('、')}）` : ''}`)
    }
    for (const warning of plan.warnings) log(`  注意 ${warningLine(warning)}`)
    return plan
  } finally {
    closeCore(core)
  }
}

function warningLine(warning: SharingWarning): string {
  return `${warning.path ? `${warning.path}: ` : ''}${warning.message}`
}

function refuseOverwrite(file: string): void {
  if (existsSync(file)) throw new CliError(`${file} は既にあります（上書きしません。-o で別の名前にしてください）`)
}
