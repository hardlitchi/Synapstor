import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { isSynapstorError } from '@synapstor/shared'
import { DEFAULT_ZIP_LIMITS, ZipReader, bufferSource, collect, fileSource, writeZip, type ZipLimits } from './zip.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** 細工した zip を組む。既定は正しい zip で、各フィールドを上書きできる。 */
interface RawEntry {
  name: string | Buffer
  data: Buffer
  method?: number
  flags?: number
  madeBy?: number
  externalAttrs?: number
  /** 書く圧縮データ（既定は method に従って data から作る）。 */
  stored?: Buffer
  crc?: number
  size?: number
  compressedSize?: number
  /** 中央ディレクトリが指すローカルヘッダの位置を、別のエントリのものにする（重なり）。 */
  pointAt?: number
}

function buildZip(entries: RawEntry[], options: { eocdTotal?: number; disk?: number } = {}): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  const offsets: number[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, 'utf8')
    const method = entry.method ?? 8
    const payload = entry.stored ?? (method === 8 ? deflateRawSync(entry.data) : entry.data)
    const flags = entry.flags ?? 0x0800
    const crc = entry.crc ?? crc32(entry.data) >>> 0
    const size = entry.size ?? entry.data.length
    const compressedSize = entry.compressedSize ?? payload.length
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressedSize, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    offsets.push(offset)
    parts.push(local, name, payload)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(entry.madeBy ?? (3 << 8) | 20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(flags, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(compressedSize, 20)
    cd.writeUInt32LE(size, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(entry.externalAttrs ?? (0o100644 << 16) >>> 0, 38)
    cd.writeUInt32LE(entry.pointAt !== undefined ? offsets[entry.pointAt]! : offset, 42)
    central.push(cd, name)
    offset += 30 + name.length + payload.length
  }
  const cdBuf = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(options.disk ?? 0, 4)
  end.writeUInt16LE(options.eocdTotal ?? entries.length, 8)
  end.writeUInt16LE(options.eocdTotal ?? entries.length, 10)
  end.writeUInt32LE(cdBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, cdBuf, end])
}

function rejects(zip: Buffer, pattern: RegExp, limits?: ZipLimits): void {
  let caught: unknown
  try {
    const reader = ZipReader.open(bufferSource(zip), limits)
    for (const entry of reader.entries) if (!entry.directory) reader.read(entry, 10 * 1024 * 1024)
  } catch (error) {
    caught = error
  }
  expect(isSynapstorError(caught), String(caught)).toBe(true)
  expect((caught as Error).message + ' ' + (caught as { hint: string }).hint).toMatch(pattern)
}

describe('zip の往復', () => {
  it('書いたものを読める（deflate と stored、UTF-8 の名前、ファイルから）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-zip-'))
    dirs.push(dir)
    const photo = join(dir, 'photo.bin')
    const bytes = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7919) % 256))
    writeFileSync(photo, bytes)
    const zip = await collect(
      writeZip([
        { name: 'bundle.json', data: Buffer.from('{"a":1}') },
        { name: 'nodes/設計/認証.md', data: Buffer.from('# 認証\n\n'.repeat(100)) },
        { name: 'files/abc/photo.bin', path: photo },
      ]),
    )
    const path = join(dir, 'out.zip')
    writeFileSync(path, zip)
    const source = fileSource(path)
    try {
      const reader = ZipReader.open(source)
      expect(reader.entries.map((e) => e.name)).toEqual(['bundle.json', 'nodes/設計/認証.md', 'files/abc/photo.bin'])
      expect(reader.get('nodes/設計/認証.md')!.method).toBe(8)
      expect(reader.read(reader.get('nodes/設計/認証.md')!, 1e6).toString()).toBe('# 認証\n\n'.repeat(100))
      expect(reader.get('files/abc/photo.bin')!.method).toBe(0)
      expect(reader.read(reader.get('files/abc/photo.bin')!, 1e6).equals(bytes)).toBe(true)
    } finally {
      source.close()
    }
  })

  it('書く側も危ない名前と重複を拒む', async () => {
    await expect(collect(writeZip([{ name: '../x', data: Buffer.from('') }]))).rejects.toThrow()
    await expect(collect(writeZip([{ name: 'a', data: Buffer.from('') }, { name: 'a', data: Buffer.from('') }]))).rejects.toThrow()
  })
})

describe('zip の検査（信頼しない入力）', () => {
  const ok = { name: 'nodes/a.md', data: Buffer.from('hello') }

  it('正しい細工なしの zip は通る', () => {
    const reader = ZipReader.open(bufferSource(buildZip([ok])))
    expect(reader.read(reader.entries[0]!, 100).toString()).toBe('hello')
  })

  it('zip slip（.. と絶対パス・ドライブ名・\\・NUL）', () => {
    rejects(buildZip([{ ...ok, name: '../../etc/passwd' }]), /relative segment/)
    rejects(buildZip([{ ...ok, name: 'nodes/../../x.md' }]), /relative segment/)
    rejects(buildZip([{ ...ok, name: '/etc/passwd' }]), /absolute/)
    rejects(buildZip([{ ...ok, name: 'C:/x.md' }]), /drive letter/)
    rejects(buildZip([{ ...ok, name: 'nodes\\..\\x.md' }]), /backslash/)
    rejects(buildZip([{ ...ok, name: Buffer.from('nodes/a\0.md', 'latin1') }]), /NUL/)
  })

  it('シンボリックリンクを断る', () => {
    rejects(buildZip([{ ...ok, externalAttrs: (0o120777 << 16) >>> 0 }]), /symbolic link/)
  })

  it('重複する名前（NFC で同じになるものも）を断る', () => {
    rejects(buildZip([ok, ok]), /duplicate/)
    // が（U+304C）と か + 濁点（U+304B U+3099）
    rejects(buildZip([{ ...ok, name: 'nodes/\u304c.md' }, { ...ok, name: 'nodes/\u304b\u3099.md' }]), /duplicate/)
  })

  it('UTF-8 の印が無い非 ASCII 名を断る', () => {
    rejects(buildZip([{ ...ok, name: Buffer.from([0x6e, 0x82, 0xa0, 0x2e, 0x6d, 0x64]), flags: 0 }]), /UTF-8 flag/)
  })

  it('CRC 不一致・宣言より大きく展開されるものを断る', () => {
    rejects(buildZip([{ ...ok, crc: 12345 }]), /CRC mismatch/)
    rejects(buildZip([{ ...ok, size: 3 }]), /inflate|size mismatch/)
    rejects(buildZip([{ ...ok, method: 0, size: 3 }]), /stored entry sizes/)
  })

  it('zip bomb（高い圧縮率・展開後の合計・重なるエントリ）', () => {
    const zeros = Buffer.alloc(5 * 1024 * 1024)
    rejects(buildZip([{ name: 'files/x/bomb.bin', data: zeros }]), /compression ratio/)
    // 宣言を小さく偽っても、展開は宣言 + 1 バイトで切って断る
    rejects(buildZip([{ name: 'files/x/bomb.bin', data: zeros, size: 100 * 1024 }]), /inflate|size mismatch/)
    const big = randomBytes(300 * 1024)
    rejects(buildZip([{ name: 'a.bin', data: big }, { name: 'b.bin', data: big }]), /展開後の合計/, { ...DEFAULT_ZIP_LIMITS, maxTotalBytes: 400 * 1024 })
    // 2 つ目の中央ディレクトリが 1 つ目のデータを指す（同じ圧縮データを何度も展開させる）
    rejects(buildZip([ok, { ...ok, name: 'nodes/b.md', pointAt: 0 }]), /local header name differs|overlapping/)
  })

  it('暗号化・未知の圧縮方式・分割・エントリ数の上限', () => {
    rejects(buildZip([{ ...ok, flags: 0x0801 }]), /encrypted/)
    rejects(buildZip([{ ...ok, method: 12 }]), /method 12/)
    rejects(buildZip([ok], { disk: 1 }), /split/)
    rejects(buildZip([ok, { ...ok, name: 'b' }, { ...ok, name: 'c' }]), /エントリが多すぎます/, { ...DEFAULT_ZIP_LIMITS, maxEntries: 2 })
  })

  it('入力の大きさの上限と、zip でないもの', () => {
    rejects(buildZip([ok]), /大きすぎます/, { ...DEFAULT_ZIP_LIMITS, maxInputBytes: 10 })
    rejects(Buffer.from('not a zip at all, just some text here'), /end of central directory/)
    const truncated = buildZip([ok])
    rejects(truncated.subarray(0, truncated.length - 5), /end of central directory/)
  })

  it('1 エントリの上限（read の maxBytes）', () => {
    const reader = ZipReader.open(bufferSource(buildZip([ok])))
    expect(() => reader.read(reader.entries[0]!, 3)).toThrow(/entry too large/)
  })

  it('展開後の合計の残りが足りないときは、inflate する前に PAYLOAD_TOO_LARGE（壊れた zip と区別する）', async () => {
    const data = Buffer.alloc(100_000, 0x61)
    const zip = await collect(writeZip([{ name: 'a.txt', data }]))
    const reader = ZipReader.open(bufferSource(zip), { ...DEFAULT_ZIP_LIMITS, maxTotalBytes: 150_000, maxRatio: 1e6 })
    reader.read(reader.entries[0]!, 1e9)
    let caught: unknown
    try {
      reader.read(reader.entries[0]!, 1e9)
    } catch (error) {
      caught = error
    }
    expect(isSynapstorError(caught) && caught.code).toBe('PAYLOAD_TOO_LARGE')
  })
})
