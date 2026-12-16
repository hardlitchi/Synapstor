import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { derivePath, normalizeImportPrefix, openSynapstorCore, prepareMarkdown, type PreparedMarkdown, type SynapstorCore } from '@synapstor/core'
import { closeCore, loadPlugins, type ResolvedConfig } from '@synapstor/server'
import { isSynapstorError, type NodeWithBody, type Principal } from '@synapstor/shared'
import { CliError } from './project.js'

/**
 * =============================================================================
 * synapstor import <dir>: 既存の Markdown フォルダを 1 回だけ取り込む
 * =============================================================================
 * 「いま手元にある設計書を Synapstor に入れて使い始める」ための入口。継続的な同期（双方向）は
 * Phase 2 で、ここではしない（decisions §18）。
 *
 * - 作者は設定の人（human:<humanName>）。取り込むのは人が書いてきた文書なので、エージェントの
 *   変更が提案になる（spec / adr のガバナンス）ように、作者を人にしておく必要がある。
 * - パスで冪等。既にあるパスは既定で飛ばし、--update のときだけ propose_mutation（base_rev 付き）で
 *   差し替える。人の書き込みなので提案にはならず、そのまま反映される。
 * - DB は CLI が直接開く。serve が動いていても SQLite の WAL と busy_timeout で待ち合わせ、
 *   serve の変更通知（change_log の poll）が取り込みを拾うので、Web にもそのまま出る。
 *   serve を唯一の書き手とする決定（§4）からの例外で、一括取り込みを REST で 1 件ずつ投げると
 *   レート制限と往復が無駄なため。理由は phase1-report.md の「決定からのずれ」に書いた。
 */

export interface ImportOptions {
  /** 取り込むフォルダ。 */
  dir: string
  /** frontmatter に kind が無いときの kind（既定 spec）。 */
  kind?: string
  /** frontmatter に status が無いときの status（既定 active。既存の文書は書き上がったものとみなす）。 */
  status?: 'draft' | 'active'
  /** パスの頭に付ける段（例 /docs）。既定は付けない。 */
  prefix?: string
  /** 既にあるパスを差し替える。 */
  update?: boolean
  /** 書かずに、何をするかだけ数える。 */
  dryRun?: boolean
  log?: (line: string) => void
}

export type ImportAction = 'created' | 'updated' | 'unchanged' | 'skipped' | 'failed'

export interface ImportFileResult {
  file: string
  path: string | null
  action: ImportAction
  /** 失敗・飛ばした理由、警告。 */
  notes: string[]
}

export interface ImportReport {
  files: ImportFileResult[]
  counts: Record<ImportAction, number>
  /** 本文の最初の段落から tldr を作ったファイルの数。 */
  derivedTldr: number
  /** 作った tldr が 200 字を超えて切ったファイルの数。 */
  truncatedTldr: number
}

type PreparedFile = PreparedMarkdown


export async function importMarkdown(config: ResolvedConfig, options: ImportOptions): Promise<ImportReport> {
  const log = options.log ?? (() => undefined)
  const root = resolve(options.dir)
  let isDir = false
  try {
    isDir = statSync(root).isDirectory()
  } catch {
    // 下で同じ文言にまとめる
  }
  if (!isDir) throw new CliError(`フォルダ ${root} がありません`)
  const prefix = normalizePrefix(options.prefix)
  const defaults = { kind: options.kind ?? 'spec', status: options.status ?? 'active' }

  const files = listMarkdownFiles(root)
  const report: ImportReport = {
    files: [],
    counts: { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 },
    derivedTldr: 0,
    truncatedTldr: 0,
  }
  const record = (result: ImportFileResult) => {
    report.files.push(result)
    report.counts[result.action]++
    const label = { created: '作成', updated: '更新', unchanged: '変更なし', skipped: '飛ばし', failed: '失敗' }[result.action]
    log(`  ${label.padEnd(4, '　')} ${result.file}${result.path ? ` → ${result.path}` : ''}${result.notes.length > 0 ? `（${result.notes.join('、')}）` : ''}`)
  }

  // 取り込みはプラグインの kind（runbook など）も使えるよう、serve と同じプラグインを読み込む
  const plugins = config.rootDir ? await loadPlugins({ plugins: config.plugins ?? [], rootDir: config.rootDir }) : []
  // 一括取り込みはレート制限（エージェントの暴走止め）の対象外にする
  const core = openSynapstorCore(config.dbPath, { plugins, rateLimit: false })
  const principal: Principal = { actor: `human:${config.humanName}`, role: 'human' }
  try {
    const seen = new Map<string, string>()
    for (const file of files) {
      const rel = relative(root, file).split(sep).join('/')
      let prepared: PreparedFile
      try {
        prepared = prepareFile(readFileSync(file, 'utf8'), rel, prefix, defaults)
      } catch (error) {
        record({ file: rel, path: null, action: 'failed', notes: [(error as Error).message] })
        continue
      }
      // 大文字小文字や記号の違いで 2 つのファイルが同じパスになることがある（README.md と readme.md）
      const clash = seen.get(prepared.path)
      if (clash) {
        record({ file: rel, path: prepared.path, action: 'failed', notes: [`${clash} と同じパスになります`] })
        continue
      }
      seen.set(prepared.path, rel)
      if (prepared.tldrDerived) report.derivedTldr++
      if (prepared.tldrTruncated) report.truncatedTldr++
      record(applyFile(core, principal, prepared, options, prefix))
    }
  } finally {
    closeCore(core)
  }
  return report
}

function applyFile(core: SynapstorCore, principal: Principal, file: PreparedFile, options: ImportOptions, prefix: string): ImportFileResult {
  const base = { file: file.file, path: file.path }
  const notes = [...file.notes]
  const existing = findExisting(core, file, prefix, notes)
  try {
    if (!existing) {
      if (!options.dryRun) {
        core.createNode(
          principal,
          {
            path: file.path,
            kind: file.kind,
            tldr: file.tldr,
            body: file.body,
            tags: file.tags,
            status: file.status,
            ...(file.title !== undefined ? { title: file.title } : {}),
          },
          { source: 'cli' },
        )
      }
      return { ...base, action: 'created', notes }
    }
    if (!options.update) return { ...base, path: existing.path, action: 'skipped', notes: [...notes, `既にあります（r${existing.rev}、差し替えは --update）`] }
    if (file.explicit.kind && existing.kind !== file.kind) notes.push(`kind は変えません（${existing.kind} のまま）`)

    // 変わったものだけを送る。frontmatter に書かれていない値（tags など）は Web で直された値を守るため触らない
    // ミラーは本文の末尾に改行を補って書く。末尾の改行 1 つだけの違いは変更とみなさない（ミラーを戻しても版を増やさない）
    const bodyChanged = withFinalNewline(existing.body) !== withFinalNewline(file.body)
    const input: ImportMutation = { ref: existing.id, base_rev: existing.rev, reason: `synapstor import: ${file.file}` }
    if (bodyChanged) input.ops = [{ op: 'replace_body', text: file.body }]
    if (file.explicit.tldr || bodyChanged) {
      if (file.tldr !== existing.tldr) input.tldr = file.tldr
      else if (bodyChanged) input.tldr_unchanged_ack = true
    }
    if (file.explicit.tags && !sameList(file.tags, existing.tags)) input.tags = file.tags
    if (file.explicit.status && file.status !== existing.status) input.status = file.status
    if (file.explicit.title && file.title !== existing.title) input.title = file.title ?? ''
    if (file.path !== existing.path) input.ops = [...(input.ops ?? []), { op: 'move', new_path: file.path }]

    const changed = Object.keys(input).some((key) => !['ref', 'base_rev', 'reason', 'tldr_unchanged_ack'].includes(key))
    if (!changed) return { ...base, path: existing.path, action: 'unchanged', notes }
    if (!options.dryRun) core.proposeMutation(principal, input, { source: 'cli' })
    return { ...base, action: 'updated', notes }
  } catch (error) {
    const message = isSynapstorError(error)
      ? `${error.message}${error.extra.issues ? `: ${error.extra.issues.map((i) => `${i.path} ${i.message}`).join('; ')}` : ''}`
      : (error as Error).message
    return { ...base, action: 'failed', notes: [...notes, message] }
  }
}

interface ImportMutation {
  ref: string
  base_rev: number
  reason: string
  ops?: Array<{ op: 'replace_body' | 'move'; text?: string; new_path?: string }>
  tldr?: string
  tldr_unchanged_ack?: boolean
  tags?: string[]
  status?: 'draft' | 'active'
  title?: string
}

/**
 * frontmatter の id（ミラーから戻すとき）→ パスの順に既存のノードを探す。
 * id で当てるのは取り込み先（prefix）の下にあるノードだけ。frontmatter の id はファイルに書かれた文字で誰でも
 * 書けるので、id だけで当てると、git などから受け取ったフォルダを --update で回したときに prefix の外の任意の
 * ノードを上書きし、さらに move で prefix の下へ引き込めてしまう（2026-12-04 の git 同期の検討で見つけた）。
 * prefix を付けない取り込み（ミラーを戻す使い方）は全体が prefix の下なので、これまでどおり id で当たる。
 */
function findExisting(core: SynapstorCore, file: PreparedFile, prefix: string, notes: string[]): NodeWithBody | null {
  if (file.id) {
    const byId = core.repos.nodes.findById(file.id)
    if (byId && byId.status !== 'archived') {
      if (underPrefix(byId.path, prefix)) return byId
      notes.push(`frontmatter の id は取り込み先 ${prefix} の外のノード（${byId.path}）なので使いません`)
    }
  }
  return core.repos.nodes.findByPath(file.path)
}

function underPrefix(path: string, prefix: string): boolean {
  return prefix === '' || path === prefix || path.startsWith(`${prefix}/`)
}

// --- 1 ファイルの解釈（core の prepareMarkdown。共有の取り込みと同じ規則で読む） -----------------------

/** テストと従来の呼び手のための名前。中身は core の prepareMarkdown（frontmatter の path にも prefix を付ける）。 */
export function prepareFile(text: string, relFile: string, prefix: string, defaults: { kind: string; status: 'draft' | 'active' }): PreparedFile {
  return prepareMarkdown(text, relFile, prefix, defaults)
}

export { derivePath }

function normalizePrefix(prefix: string | undefined): string {
  const normalized = normalizeImportPrefix(prefix)
  if ('error' in normalized) throw new CliError(`--prefix ${prefix} は使えません: ${normalized.error}`)
  return normalized.prefix
}

function withFinalNewline(text: string): string {
  return text === '' || text.endsWith('\n') ? text : `${text}\n`
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i])
}

/**
 * 共有の書き出し（.md / バンドルの中の .md）らしいか。frontmatter に id と rev があり、author が無いもの
 * （ミラーは author を書き、共有の書き出しは書かない。sharing.md §1）。先頭だけを読む（大きなフォルダでも軽く）。
 */
export function looksShared(file: string): boolean {
  let head: string
  try {
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(8192)
      head = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?(?:\n|$)/.exec(head)?.[1]
  if (!fm) return false
  return /^id:\s*\S/m.test(fm) && /^rev:\s*\d/m.test(fm) && !/^author:/m.test(fm)
}

/** .md / .markdown を再帰的に。隠しフォルダ・node_modules は見ない。並びは決まった順（結果を再現できるように）。 */
export function listMarkdownFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) out.push(full)
    }
  }
  walk(root)
  return out
}
