import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { BUNDLE_MANIFEST_FILE, BundleManifestSchema, LIMITS, SynapstorError, type BundleManifest } from '@synapstor/shared'

import { bundleInvalid, checkName, payloadTooLarge, type ZipInput } from './zip.js'

/**
 * =============================================================================
 * 展開したバンドルの木（git に置いて個別のインスタンスの間で受け渡す形、decisions §47）
 * =============================================================================
 * 中身は `.synapstor.zip` と同じ（`bundle.json` + `nodes/<path>.md` + `files/<sha256>/<名前>`）で、新しい書式を
 * 作らない。zip をそのまま git に入れると差分が見えず、毎回丸ごと入れ替わるので、フォルダに展開して置く。
 *
 * 書く（writeBundleDirectory）: 中身の変わったファイルだけを書き、前の bundle.json に載っていて今回は無いファイルを外す。
 * 何も変わっていなければ bundle.json の exported_at も前のままにする（書き出すたびに 1 行の差分が commit に出ないように）。
 *
 * 読む（DirectoryBundleReader）: 取り込み（importer）が zip と同じ口（entries・get・read）で読む。git のリポジトリは
 * 他人が書けるので、zip の読み手が断るもの（symlink・`..`・NFC で重なる名前・上限超え）はフォルダでも断る。
 * 名前の検査は zip と同じ checkName。読むときも symlink を辿らない（O_NOFOLLOW）。
 */

/** 取り込みが読むエントリ（ZipEntry と同じ形の部分）。 */
export interface BundleEntry {
  name: string
  directory: boolean
  size: number
}

/** 取り込みが使う読み手の口。ZipReader と DirectoryBundleReader が満たす。 */
export interface BundleEntryReader {
  readonly entries: readonly BundleEntry[]
  get(name: string): BundleEntry | undefined
  read(entry: BundleEntry, maxBytes: number): Buffer
}

/** 書き出しが根に置く案内。この印で始まるものだけを書き直す（人が置いた README.md は触らない）。 */
export const BUNDLE_README_MARK = '<!-- synapstor-bundle: generated -->'
const README = 'README.md'
const GITATTRIBUTES = '.gitattributes'
/** 改行の変換（Windows の core.autocrlf）で sha256 が変わると受け手が断るので、変換を止める。 */
const GITATTRIBUTES_TEXT = '# synapstor-bundle: 中身は sha256 で照合するので、改行を変換しない\n* -text\n'
/** 木の深さの上限。ノードのパスの段より十分深く、細工した深い木で再帰を使わせない。 */
const MAX_DEPTH = 64

export interface WriteDirectoryReport {
  dir: string
  written: string[]
  removed: string[]
  unchanged: number
}

/**
 * 展開したバンドルを dir に書く。dir は無いか、空か（`.git` などの隠しファイルだけは在ってよい）、
 * 前に書き出した木（bundle.json がある）であること。ほかのファイルがあるフォルダには書かない（人のファイルを
 * 消したり混ぜたりしないため）。
 */
export function writeBundleDirectory(dir: string, manifest: BundleManifest, inputs: ZipInput[]): WriteDirectoryReport {
  const report: WriteDirectoryReport = { dir, written: [], removed: [], unchanged: 0 }
  const previous = prepareTarget(dir)

  const keep = new Set<string>()
  for (const input of inputs) {
    if (input.name === BUNDLE_MANIFEST_FILE) continue
    keep.add(input.name)
    const target = join(dir, input.name)
    if ('data' in input) {
      if (sameBytes(target, input.data)) {
        report.unchanged++
        continue
      }
      writeAtomic(target, input.data)
    } else {
      // 添付は内容アドレス（files/<sha256>/<名前>）なので、同じ大きさのものが在れば同じ中身とみなす
      if (isFileOfSize(target, statSync(input.path).size)) {
        report.unchanged++
        continue
      }
      writeAtomic(target, readFileSync(input.path))
    }
    report.written.push(input.name)
  }

  // 前の木に載っていて今回は無いものを外す。前の bundle.json に載っていたものだけ（人が足したファイルは消さない）
  for (const name of previous ? listed(previous) : []) {
    if (keep.has(name)) continue
    const target = join(dir, name)
    if (!isRegularFile(target)) continue
    unlinkSync(target)
    report.removed.push(name)
    pruneEmptyParents(dir, dirname(name))
  }

  // 中身が前と同じなら、書き出した時刻も前のままにする（commit に時刻だけの差分を出さない）
  const stable = previous && sameExceptTime(previous, manifest) ? { ...manifest, exported_at: previous.exported_at } : manifest
  const manifestBytes = Buffer.from(`${JSON.stringify(stable, null, 2)}\n`, 'utf8')
  if (sameBytes(join(dir, BUNDLE_MANIFEST_FILE), manifestBytes)) report.unchanged++
  else {
    writeAtomic(join(dir, BUNDLE_MANIFEST_FILE), manifestBytes)
    report.written.push(BUNDLE_MANIFEST_FILE)
  }

  const readme = Buffer.from(renderReadme(stable), 'utf8')
  const readmePath = join(dir, README)
  if (!existsSync(readmePath) || generatedReadme(readmePath)) {
    if (!sameBytes(readmePath, readme)) {
      writeAtomic(readmePath, readme)
      report.written.push(README)
    }
  }
  const attributes = join(dir, GITATTRIBUTES)
  if (!existsSync(attributes)) {
    writeAtomic(attributes, Buffer.from(GITATTRIBUTES_TEXT, 'utf8'))
    report.written.push(GITATTRIBUTES)
  }
  return report
}

/** 書き出し先を確かめ、前の bundle.json（あれば）を返す。 */
function prepareTarget(dir: string): BundleManifest | null {
  let stat
  try {
    stat = lstatSync(dir)
  } catch {
    mkdirSync(dir, { recursive: true })
    return null
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw targetRefused(`${dir} はフォルダではありません`, 'Pass a directory (it is created when missing).')
  }
  const manifestPath = join(dir, BUNDLE_MANIFEST_FILE)
  if (!existsSync(manifestPath)) {
    const visible = readdirSync(dir).filter((name) => !name.startsWith('.'))
    if (visible.length > 0) {
      throw targetRefused(
        `${dir} にはほかのファイルがあります（書き出しの木にするフォルダは、空か、前に書き出したフォルダにしてください）`,
        'Use an empty directory (a fresh folder in the git repository), or a directory that already holds a bundle.json from a previous export.',
      )
    }
    return null
  }
  try {
    const parsed = BundleManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')))
    if (parsed.success) return parsed.data
  } catch {
    // 下で同じ扱い
  }
  throw targetRefused(
    `${dir}/${BUNDLE_MANIFEST_FILE} を読めません（書き出しの木ではないか、壊れています）`,
    'Fix or remove the bundle.json (git checkout it), or export to an empty directory.',
  )
}

function targetRefused(message: string, hint: string): SynapstorError {
  return new SynapstorError('VALIDATION_FAILED', message, hint)
}

function listed(manifest: BundleManifest): string[] {
  return [...manifest.nodes.map((n) => n.file), ...manifest.files.map((f) => f.file)]
}

function sameExceptTime(a: BundleManifest, b: BundleManifest): boolean {
  return JSON.stringify({ ...a, exported_at: '' }) === JSON.stringify({ ...b, exported_at: '' })
}

function sameBytes(path: string, data: Uint8Array): boolean {
  if (!isFileOfSize(path, data.length)) return false
  return readFileSync(path).equals(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
}

function isFileOfSize(path: string, size: number): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && stat.size === size
  } catch {
    return false
  }
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

/** 途中で止まっても半端なファイルを残さない（ミラーと同じ tmp → rename）。 */
function writeAtomic(path: string, data: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

function pruneEmptyParents(root: string, rel: string): void {
  let current = rel
  while (current !== '.' && current !== '' && current !== '/') {
    const full = join(root, current)
    try {
      if (readdirSync(full).length > 0) return
      rmdirSync(full)
    } catch {
      return
    }
    current = dirname(current)
  }
}

function generatedReadme(path: string): boolean {
  try {
    return readFileSync(path, 'utf8').startsWith(BUNDLE_README_MARK)
  } catch {
    return false
  }
}

/** 根の案内。時刻を入れない（中身が同じなら毎回同じ文字にして、commit に差分を出さない）。 */
function renderReadme(manifest: BundleManifest): string {
  const lines = [
    BUNDLE_README_MARK,
    `# Synapstor バンドル${manifest.root === '/' ? '' : `: ${manifest.root}`}`,
    '',
    'Synapstor から書き出したナレッジです（`synapstor export bundle --dir`）。このフォルダは書き出しが管理するので、手で直さないでください。直すときは書き出した Synapstor で直して、もう一度書き出します。',
    '',
    `- 送り手の表示名: ${manifest.exported_by ?? '（なし）'}（本人確認ではありません）`,
    `- ノード ${manifest.nodes.length} 件、添付 ${manifest.files.length} 件`,
    '',
    '## 取り込みかた',
    '',
    'git の pull・push・ブランチの切り替えは手で行います。Synapstor はいまの作業ツリーをそのまま読むだけです。',
    '',
    '```sh',
    'git pull',
    'synapstor import <このフォルダ>            # 既定の取り込み先は /shared/<送り手の表示名>',
    'synapstor import <このフォルダ> --dry-run  # 先に計画だけを見る',
    '```',
    '',
    '取り込んだノードは下書きになり、エージェントには他人が書いた非信頼の内容として見せます。手元で直したノードは、次の取り込みでも上書きしません。送り手が外したノードは、手元では消さずに知らせるだけです。',
    '',
    '`/` で始まるリンクと `[[wikilink]]` は Synapstor の中で辿れます（GitHub の画面では辿れません）。',
    '',
  ]
  return lines.join('\n')
}

// --- 読む ------------------------------------------------------------------------------

export interface DirectoryLimits {
  maxEntries: number
  maxTotalBytes: number
}

export const DEFAULT_DIRECTORY_LIMITS: DirectoryLimits = {
  maxEntries: LIMITS.zipEntriesMax,
  maxTotalBytes: LIMITS.zipExpandedMaxBytes,
}

/** O_NOFOLLOW が無い環境（Windows）では 0。そこでは lstat の検査だけになる。 */
const O_NOFOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0

export class DirectoryBundleReader implements BundleEntryReader {
  readonly entries: BundleEntry[]
  private readonly byName: Map<string, BundleEntry>

  private constructor(
    private readonly root: string,
    entries: BundleEntry[],
  ) {
    this.entries = entries
    this.byName = new Map(entries.map((entry) => [entry.name, entry]))
  }

  /**
   * フォルダを歩いて一覧を作る。隠しファイル・フォルダ（`.git`・`.gitattributes` など）と根の README.md は
   * バンドルの中身ではないので見ない。symlink・普通のファイルとフォルダ以外・名前の規則に合わないもの・
   * NFC で重なる名前は、細工の兆しなので全体を断る（zip の読み手と同じ）。
   */
  static open(root: string, limits: DirectoryLimits = DEFAULT_DIRECTORY_LIMITS): DirectoryBundleReader {
    const rootStat = lstatSync(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw bundleInvalid('the bundle folder is not a directory')
    const entries: BundleEntry[] = []
    const seen = new Set<string>()
    let total = 0
    const walk = (rel: string, depth: number) => {
      if (depth > MAX_DEPTH) throw bundleInvalid('the folder is nested too deeply')
      const names = readdirSync(rel === '' ? root : join(root, rel)).sort()
      for (const raw of names) {
        if (raw.startsWith('.')) continue
        if (rel === '' && raw === README) continue
        const name = (rel === '' ? raw : `${rel}/${raw}`).normalize('NFC')
        checkName(name)
        if (seen.has(name)) throw bundleInvalid(`duplicate entry name: ${JSON.stringify(name.slice(0, 120))}`)
        seen.add(name)
        const stat = lstatSync(join(root, rel, raw))
        if (stat.isSymbolicLink()) throw bundleInvalid('symbolic links are not allowed')
        if (stat.isDirectory()) {
          walk(rel === '' ? raw : `${rel}/${raw}`, depth + 1)
          continue
        }
        if (!stat.isFile()) throw bundleInvalid(`not a regular file: ${JSON.stringify(name.slice(0, 120))}`)
        if (entries.length + 1 > limits.maxEntries) {
          throw payloadTooLarge(`フォルダのファイルが多すぎます（上限 ${limits.maxEntries}）`, 'Split the export into smaller bundles and import them one by one.')
        }
        total += stat.size
        if (total > limits.maxTotalBytes) {
          throw payloadTooLarge(`フォルダの中身が大きすぎます（上限 ${Math.floor(limits.maxTotalBytes / 1024 / 1024)}MB）`, 'Split the export into smaller bundles and import them one by one.')
        }
        // 歩いたときの名前（NFC にする前）で開けるよう、実際の相対パスも持つ
        entries.push(Object.assign({ name, directory: false, size: stat.size }, { fsName: rel === '' ? raw : `${rel}/${raw}` }))
      }
    }
    walk('', 0)
    return new DirectoryBundleReader(root, entries)
  }

  get(name: string): BundleEntry | undefined {
    return this.byName.get(name.normalize('NFC'))
  }

  /** 中身を読む。歩いた後に symlink や別の大きさのファイルに差し替えられていたら断る。 */
  read(entry: BundleEntry, maxBytes: number): Buffer {
    if (entry.size > maxBytes) throw bundleInvalid(`entry too large: ${JSON.stringify(entry.name.slice(0, 120))}`)
    const fsName = (entry as BundleEntry & { fsName?: string }).fsName ?? entry.name
    let fd: number
    try {
      fd = openSync(join(this.root, fsName), constants.O_RDONLY | O_NOFOLLOW)
    } catch {
      throw bundleInvalid(`cannot open ${JSON.stringify(entry.name.slice(0, 120))} (changed while importing, or a symbolic link)`)
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size !== entry.size) throw bundleInvalid(`changed while importing: ${JSON.stringify(entry.name.slice(0, 120))}`)
      const buffer = Buffer.alloc(entry.size)
      let done = 0
      while (done < buffer.length) {
        const n = readSync(fd, buffer, done, buffer.length - done, done)
        if (n === 0) break
        done += n
      }
      if (done !== entry.size) throw bundleInvalid(`truncated: ${JSON.stringify(entry.name.slice(0, 120))}`)
      return buffer
    } finally {
      closeSync(fd)
    }
  }
}

/** 計画の照合に使う、フォルダのバンドルの sha256（bundle.json の中身）。各ファイルは読むときに bundle.json の sha256 で確かめる。 */
export function directoryBundleHash(root: string): string {
  const path = join(root, BUNDLE_MANIFEST_FILE)
  if (lstatSync(path).isSymbolicLink()) throw bundleInvalid('symbolic links are not allowed')
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}
