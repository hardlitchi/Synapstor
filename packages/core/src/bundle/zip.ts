import { closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs'
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

import { LIMITS, SynapstorError } from '@synapstor/shared'

/**
 * =============================================================================
 * zip の読み書き（共有のバンドル、decisions §26 / sharing.md §3「zip の扱い」）
 * =============================================================================
 * 依存を足さず node:zlib（deflateRaw / inflateRaw / crc32）で書く。zip のライブラリは
 * 展開先のパスを名前から作るものが多く、その既定の動き（zip slip・symlink）を毎回疑うより、
 * 必要な分だけ（stored と deflate、ZIP64 なし）を書いて検査を手元に置くほうが確かめやすいため。
 *
 * 読む側は信頼しない入力として扱う:
 * - 中央ディレクトリを正とする（ローカルヘッダの宣言は名前の一致と位置だけを見る）
 * - 名前を保存先に使わない。それでも `..`・絶対パス・`\`・NUL・ドライブ名・symlink・UTF-8 フラグの無い
 *   非 ASCII・NFC で重なる名前は、細工の兆しなので全体を断る
 * - 展開しながら大きさを数え、宣言サイズを信用しない（zip bomb）。データの範囲が重なるエントリも断る
 *   （重なりを使うと、小さな zip から同じ圧縮データを何度も展開させられる）
 * - CRC が合わなければ断る
 */

export interface ZipLimits {
  maxInputBytes: number
  maxEntries: number
  maxTotalBytes: number
  maxRatio: number
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxInputBytes: LIMITS.importUploadMaxBytes,
  maxEntries: LIMITS.zipEntriesMax,
  maxTotalBytes: LIMITS.zipExpandedMaxBytes,
  maxRatio: LIMITS.zipRatioMax,
}

/**
 * 圧縮率を問わない大きさ。小さなテキスト（空白の多い表など）は 200 倍を超えて縮むことがあり、
 * それで取り込めなくなるのは困る。小さいものの合計は maxTotalBytes で抑えられる。
 */
const RATIO_FREE_BYTES = 64 * 1024

/** 読む元。全量をメモリに載せずに済むよう、位置を指定して読めるものにする。 */
export interface ZipSource {
  readonly size: number
  read(position: number, length: number): Buffer
}

export function bufferSource(buffer: Uint8Array): ZipSource {
  const data = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  return {
    size: data.length,
    read: (position, length) => data.subarray(position, Math.min(position + length, data.length)),
  }
}

export function fileSource(path: string): ZipSource & { close(): void } {
  const fd = openSync(path, 'r')
  const size = fstatSync(fd).size
  return {
    size,
    read(position, length) {
      const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - position)))
      let done = 0
      while (done < buffer.length) {
        const n = readSync(fd, buffer, done, buffer.length - done, position + done)
        if (n === 0) break
        done += n
      }
      return buffer.subarray(0, done)
    },
    close: () => closeSync(fd),
  }
}

export interface ZipEntry {
  /** NFC にした名前（ディレクトリは末尾の `/` 付き）。 */
  name: string
  directory: boolean
  method: 0 | 8
  crc32: number
  compressedSize: number
  size: number
  /** 圧縮データの始まり（ローカルヘッダの後ろ）。 */
  dataOffset: number
}

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_LOCATOR = 0x07064b50
const EOCD_MIN = 22
const FLAG_ENCRYPTED = 0x0001
const FLAG_STRONG_ENCRYPTION = 0x0040
const FLAG_UTF8 = 0x0800
const S_IFMT = 0o170000
const S_IFLNK = 0o120000

export function bundleInvalid(reason: string): SynapstorError {
  return new SynapstorError(
    'BUNDLE_INVALID',
    `バンドルを読めません: ${reason}`,
    `The zip was rejected (${reason}). Export it again with Synapstor (synapstor export bundle, or the web UI's share menu) and retry. Nothing was imported.`,
  )
}

export function payloadTooLarge(message: string, hint: string): SynapstorError {
  return new SynapstorError('PAYLOAD_TOO_LARGE', message, hint)
}

export class ZipReader {
  readonly entries: ZipEntry[]
  private readonly byName: Map<string, ZipEntry>
  private expanded = 0

  private constructor(
    private readonly source: ZipSource,
    private readonly limits: ZipLimits,
    entries: ZipEntry[],
  ) {
    this.entries = entries
    this.byName = new Map(entries.map((entry) => [entry.name, entry]))
  }

  /** 中央ディレクトリを読み、構造と名前をすべて確かめる。中身の展開は read() で 1 つずつ。 */
  static open(source: ZipSource, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipReader {
    if (source.size > limits.maxInputBytes) {
      throw payloadTooLarge(
        `zip が大きすぎます（上限 ${Math.floor(limits.maxInputBytes / 1024 / 1024)}MB）`,
        'Split the export into smaller bundles (choose a narrower prefix) and import them one by one.',
      )
    }
    if (source.size < EOCD_MIN) throw bundleInvalid('not a zip file')
    const eocd = findEndOfCentralDirectory(source)
    const tail = source.read(eocd, EOCD_MIN)
    const disk = tail.readUInt16LE(4)
    const cdDisk = tail.readUInt16LE(6)
    const entriesOnDisk = tail.readUInt16LE(8)
    const total = tail.readUInt16LE(10)
    const cdSize = tail.readUInt32LE(12)
    const cdOffset = tail.readUInt32LE(16)
    if (eocd >= 20 && source.read(eocd - 20, 4).readUInt32LE(0) === SIG_ZIP64_LOCATOR) throw bundleInvalid('ZIP64 is not supported')
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw bundleInvalid('ZIP64 is not supported')
    if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== total) throw bundleInvalid('split or spanned zips are not supported')
    if (total > limits.maxEntries) {
      throw payloadTooLarge(`zip のエントリが多すぎます（${total} 件、上限 ${limits.maxEntries}）`, 'Split the export into smaller bundles and import them one by one.')
    }
    if (cdOffset + cdSize > eocd) throw bundleInvalid('central directory is out of range')

    const cd = source.read(cdOffset, cdSize)
    const entries: ZipEntry[] = []
    // 各エントリの [ローカルヘッダ, データの終わり)。重なりを調べるため
    const ranges: Array<{ start: number; end: number }> = []
    const seen = new Set<string>()
    let p = 0
    for (let i = 0; i < total; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) throw bundleInvalid('broken central directory')
      const madeBy = cd.readUInt16LE(p + 4)
      const flags = cd.readUInt16LE(p + 8)
      const method = cd.readUInt16LE(p + 10)
      const crc = cd.readUInt32LE(p + 16)
      const compressedSize = cd.readUInt32LE(p + 20)
      const size = cd.readUInt32LE(p + 24)
      const nameLength = cd.readUInt16LE(p + 28)
      const extraLength = cd.readUInt16LE(p + 30)
      const commentLength = cd.readUInt16LE(p + 32)
      const diskStart = cd.readUInt16LE(p + 34)
      const externalAttrs = cd.readUInt32LE(p + 38)
      const localOffset = cd.readUInt32LE(p + 42)
      const nameBytes = cd.subarray(p + 46, p + 46 + nameLength)
      if (nameBytes.length !== nameLength) throw bundleInvalid('broken central directory')
      p += 46 + nameLength + extraLength + commentLength

      if (flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) throw bundleInvalid('encrypted entries are not supported')
      if (method !== 0 && method !== 8) throw bundleInvalid(`compression method ${method} is not supported (stored and deflate only)`)
      if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw bundleInvalid('ZIP64 is not supported')
      if (diskStart !== 0) throw bundleInvalid('split or spanned zips are not supported')
      // Unix で作った zip だけが外部属性の上位 16 ビットにファイルの種類を持つ
      if (madeBy >> 8 === 3 && ((externalAttrs >>> 16) & S_IFMT) === S_IFLNK) throw bundleInvalid('symbolic links are not allowed')

      const name = decodeName(nameBytes, (flags & FLAG_UTF8) !== 0)
      checkName(name)
      if (seen.has(name)) throw bundleInvalid(`duplicate entry name: ${printable(name)}`)
      seen.add(name)

      const directory = name.endsWith('/')
      if (method === 0 && compressedSize !== size) throw bundleInvalid(`stored entry sizes disagree: ${printable(name)}`)
      if (!directory && size > RATIO_FREE_BYTES && size > compressedSize * limits.maxRatio) {
        throw bundleInvalid(`compression ratio too high: ${printable(name)}`)
      }

      // ローカルヘッダ: 位置と名前の一致だけを見る（大きさは中央ディレクトリを正とする）
      const local = source.read(localOffset, 30)
      if (local.length < 30 || local.readUInt32LE(0) !== SIG_LOCAL) throw bundleInvalid(`broken local header: ${printable(name)}`)
      const localNameLength = local.readUInt16LE(26)
      const localExtraLength = local.readUInt16LE(28)
      if (!source.read(localOffset + 30, localNameLength).equals(nameBytes)) throw bundleInvalid(`local header name differs: ${printable(name)}`)
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength
      if (dataOffset + compressedSize > cdOffset) throw bundleInvalid(`entry data is out of range: ${printable(name)}`)
      entries.push({ name, directory, method: method as 0 | 8, crc32: crc, compressedSize, size, dataOffset })
      ranges.push({ start: localOffset, end: dataOffset + compressedSize })
    }

    ranges.sort((a, b) => a.start - b.start)
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i]!.start < ranges[i - 1]!.end) throw bundleInvalid('overlapping entries')
    }
    // 宣言の合計で先に断れるものは断る（展開しながらも数え直す）
    const declared = entries.reduce((sum, entry) => sum + entry.size, 0)
    if (declared > limits.maxTotalBytes) throw expandedTooLarge(limits)
    return new ZipReader(source, limits, entries)
  }

  get(name: string): ZipEntry | undefined {
    return this.byName.get(name.normalize('NFC'))
  }

  /**
   * 1 つを展開する。maxBytes はそのエントリに許す大きさ（`.md` は本文の上限など）。
   * 展開は宣言サイズではなく上限で切り、出てきた大きさ・CRC を宣言と照合する。
   */
  read(entry: ZipEntry, maxBytes: number): Buffer {
    if (entry.size > maxBytes) throw bundleInvalid(`entry too large: ${printable(entry.name)}`)
    const raw = this.source.read(entry.dataOffset, entry.compressedSize)
    if (raw.length !== entry.compressedSize) throw bundleInvalid(`truncated entry: ${printable(entry.name)}`)
    const budget = Math.min(maxBytes, this.limits.maxTotalBytes - this.expanded)
    // entry.size <= maxBytes は上で見たので、ここで足りないのは展開後の合計の残り。inflate に切らせると
    // 「壊れている」（BUNDLE_INVALID）に見えてしまうので、展開する前に上限（PAYLOAD_TOO_LARGE）として断る
    if (budget < entry.size) throw expandedTooLarge(this.limits)
    let data: Buffer
    if (entry.method === 0) {
      data = raw
    } else {
      try {
        // 宣言より 1 バイト多く許し、宣言を超えて出てくる（偽った）ものを下の照合で落とす
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, Math.min(budget, entry.size) + 1) })
      } catch {
        throw bundleInvalid(`cannot inflate (corrupt, or larger than declared): ${printable(entry.name)}`)
      }
    }
    if (data.length !== entry.size) throw bundleInvalid(`size mismatch: ${printable(entry.name)}`)
    if (data.length > budget) throw expandedTooLarge(this.limits)
    if (crc32(data) >>> 0 !== entry.crc32) throw bundleInvalid(`CRC mismatch: ${printable(entry.name)}`)
    this.expanded += data.length
    return data
  }
}

function expandedTooLarge(limits: ZipLimits): SynapstorError {
  return payloadTooLarge(
    `zip の展開後の合計が上限（${Math.floor(limits.maxTotalBytes / 1024 / 1024)}MB）を超えます`,
    'Split the export into smaller bundles (fewer attachments per bundle) and import them one by one.',
  )
}

function findEndOfCentralDirectory(source: ZipSource): number {
  // EOCD は末尾 22 バイト + コメント（最大 65535）の中にある。後ろから探す
  const span = Math.min(source.size, EOCD_MIN + 0xffff)
  const start = source.size - span
  const tail = source.read(start, span)
  for (let i = tail.length - EOCD_MIN; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD && i + EOCD_MIN + tail.readUInt16LE(i + 20) === tail.length) return start + i
  }
  throw bundleInvalid('end of central directory not found')
}

function decodeName(bytes: Buffer, utf8: boolean): string {
  if (!utf8) {
    // UTF-8 の印が無い非 ASCII の名前は、作った環境の文字コード（CP437・Shift_JIS）次第で読みが変わる
    if (bytes.some((b) => b > 0x7f)) throw bundleInvalid('non-ASCII entry name without the UTF-8 flag')
    return bytes.toString('latin1')
  }
  let name: string
  try {
    name = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw bundleInvalid('entry name is not valid UTF-8')
  }
  return name.normalize('NFC')
}

/** 名前の規則。保存先には使わないが、細工された zip は丸ごと断る。 */
export function checkName(name: string): void {
  if (name === '') throw bundleInvalid('empty entry name')
  if (name.includes('\0')) throw bundleInvalid('NUL in entry name')
  if (name.includes('\\')) throw bundleInvalid(`backslash in entry name: ${printable(name)}`)
  if (name.startsWith('/')) throw bundleInvalid(`absolute entry name: ${printable(name)}`)
  if (/^[a-zA-Z]:/.test(name)) throw bundleInvalid(`drive letter in entry name: ${printable(name)}`)
  if (/[\u0000-\u001f\u007f]/.test(name)) throw bundleInvalid(`control character in entry name: ${printable(name)}`)
  const segments = (name.endsWith('/') ? name.slice(0, -1) : name).split('/')
  if (segments.some((s) => s === '..' || s === '.' || s === '')) throw bundleInvalid(`relative segment in entry name: ${printable(name)}`)
}

function printable(name: string): string {
  return JSON.stringify(name.slice(0, 120))
}

// --- 書く --------------------------------------------------------------------------

export type ZipInput = { name: string; data: Uint8Array } | { name: string; path: string }

interface Written {
  name: Buffer
  method: 0 | 8
  crc: number
  compressedSize: number
  size: number
  offset: number
}

/**
 * zip を書いて流す（全体をメモリに持たない。添付の合計は 1GB まであるため）。
 * 小さなデータ（.md と bundle.json）は deflate、ファイル（添付）は stored にする。添付の多くは既に圧縮された形式で、
 * 縮まないものを deflate しても CPU を使うだけのため。ファイルは CRC を先に 1 度読んで求め、ローカルヘッダに
 * 正しい値を書く（data descriptor を使わない。後から CRC を書く形は読めない展開ツールがあるため）。
 */
export async function* writeZip(inputs: ZipInput[], options: { mtime?: Date } = {}): AsyncGenerator<Buffer> {
  const { time, date } = dosTime(options.mtime ?? new Date())
  const written: Written[] = []
  const seen = new Set<string>()
  let offset = 0
  for (const input of inputs) {
    const nameText = input.name.normalize('NFC')
    checkName(nameText)
    if (seen.has(nameText)) throw new Error(`duplicate zip entry: ${nameText}`)
    seen.add(nameText)
    const name = Buffer.from(nameText, 'utf8')

    let method: 0 | 8 = 0
    let crc: number
    let size: number
    let body: Buffer | null = null
    if ('data' in input) {
      const data = Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength)
      crc = crc32(data) >>> 0
      size = data.length
      const deflated = deflateRawSync(data)
      if (deflated.length < data.length) {
        method = 8
        body = deflated
      } else {
        body = data
      }
    } else {
      ;({ crc, size } = await crcOfFile(input.path))
    }
    const compressedSize = body ? body.length : size
    if (offset + compressedSize > 0xfffffff0 || size > 0xfffffff0) throw new Error('zip is larger than 4GB (ZIP64 is not supported)')

    const header = Buffer.alloc(30)
    header.writeUInt32LE(SIG_LOCAL, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(FLAG_UTF8, 6)
    header.writeUInt16LE(method, 8)
    header.writeUInt16LE(time, 10)
    header.writeUInt16LE(date, 12)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(compressedSize, 18)
    header.writeUInt32LE(size, 22)
    header.writeUInt16LE(name.length, 26)
    header.writeUInt16LE(0, 28)
    yield header
    yield name
    if (body) {
      yield body
    } else {
      let streamed = 0
      for await (const chunk of createReadStream((input as { path: string }).path)) {
        streamed += (chunk as Buffer).length
        yield chunk as Buffer
      }
      // CRC を読んだ後に書き換えられた（大きさが変わった）なら、壊れた zip を出さずに止める
      if (streamed !== size) throw new Error(`file changed while writing the zip: ${(input as { path: string }).path}`)
    }
    written.push({ name, method, crc, compressedSize, size, offset })
    offset += 30 + name.length + compressedSize
  }

  const cdStart = offset
  let cdSize = 0
  for (const entry of written) {
    const header = Buffer.alloc(46)
    header.writeUInt32LE(SIG_CENTRAL, 0)
    // 作った環境は Unix（3）、版 2.0。外部属性に通常ファイル 0644 を入れる（展開ツールが実行権を付けないように）
    header.writeUInt16LE((3 << 8) | 20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(FLAG_UTF8, 8)
    header.writeUInt16LE(entry.method, 10)
    header.writeUInt16LE(time, 12)
    header.writeUInt16LE(date, 14)
    header.writeUInt32LE(entry.crc, 16)
    header.writeUInt32LE(entry.compressedSize, 20)
    header.writeUInt32LE(entry.size, 24)
    header.writeUInt16LE(entry.name.length, 28)
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    header.writeUInt32LE(entry.offset, 42)
    yield header
    yield entry.name
    cdSize += 46 + entry.name.length
  }
  const end = Buffer.alloc(EOCD_MIN)
  end.writeUInt32LE(SIG_EOCD, 0)
  end.writeUInt16LE(written.length, 8)
  end.writeUInt16LE(written.length, 10)
  end.writeUInt32LE(cdSize, 12)
  end.writeUInt32LE(cdStart, 16)
  yield end
}

/** 流れを 1 つの Buffer に（テストと小さなバンドル用）。 */
export async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function crcOfFile(path: string): Promise<{ crc: number; size: number }> {
  let crc = 0
  let size = 0
  for await (const chunk of createReadStream(path)) {
    crc = crc32(chunk as Buffer, crc)
    size += (chunk as Buffer).length
  }
  return { crc: crc >>> 0, size }
}

function dosTime(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getUTCFullYear())
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  }
}
