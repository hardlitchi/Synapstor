import type { StripFormat } from './sniff.js'

/**
 * =============================================================================
 * 画像から位置情報などのメタデータを落とす（decisions §22）
 * =============================================================================
 * スマホの写真には撮った場所（GPS）が入っていることが多く、上げた人が気づかないまま
 * エージェントや他の端末へ渡ってしまう。依存（sharp など）は足さず、器の区切りだけを読んで
 * メタデータの塊を外す。画素のデータには触れないので画質は変わらない。
 *
 * - JPEG: Exif（APP1）は向き（Orientation）だけを持つ最小の Exif に作り直す。向きまで消すと
 *   縦に撮った写真が横倒しで表示されるため。XMP（APP1）と Photoshop の IRB（APP13、IPTC の
 *   場所が入る）は外す。色の情報（ICC、APP2）は残す。
 * - PNG: eXIf / tEXt / iTXt / zTXt / tIME の塊を外す。
 * - WebP: EXIF / XMP の塊を外し、VP8X の印も下ろす。
 *
 * 壊れた入力（長さが合わない等）は例外にする。剥がしたつもりで剥がせていないものを
 * 黙って保存しないため。呼ぶ側は 415 にする。
 */

export class StripError extends Error {}

export function stripMetadata(format: StripFormat, input: Uint8Array): Uint8Array {
  switch (format) {
    case 'jpeg':
      return stripJpeg(input)
    case 'png':
      return stripPng(input)
    case 'webp':
      return stripWebp(input)
  }
}

// --- JPEG ------------------------------------------------------------------------

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] // "Exif\0\0"

function stripJpeg(b: Uint8Array): Uint8Array {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new StripError('not a JPEG')
  const out: Uint8Array[] = [b.subarray(0, 2)]
  let o = 2
  for (;;) {
    if (o + 4 > b.length) throw new StripError('truncated JPEG header')
    if (b[o] !== 0xff) throw new StripError('broken JPEG marker')
    const marker = b[o + 1]!
    // 詰め物の 0xFF は飛ばす
    if (marker === 0xff) {
      o += 1
      continue
    }
    // SOS から先は画素のデータ。そこから後ろはそのまま残す（メタデータの塊は SOS より前にしか置かれない）
    if (marker === 0xda || marker === 0xd9) {
      out.push(b.subarray(o))
      break
    }
    const length = (b[o + 2]! << 8) | b[o + 3]!
    if (length < 2 || o + 2 + length > b.length) throw new StripError('broken JPEG segment length')
    const segment = b.subarray(o, o + 2 + length)
    const data = b.subarray(o + 4, o + 2 + length)
    if (marker === 0xe1) {
      if (startsWith(data, EXIF_HEADER)) {
        const orientation = readOrientation(data.subarray(6))
        if (orientation !== null) out.push(minimalExif(orientation))
      }
      // XMP・拡張 XMP などそれ以外の APP1 は外す
    } else if (marker === 0xed) {
      // APP13（Photoshop の IRB。IPTC の撮影場所が入る）は外す
    } else {
      out.push(segment)
    }
    o += 2 + length
  }
  return concat(out)
}

/** TIFF（Exif の中身）の IFD0 から向き（0x0112）を読む。読めなければ null。 */
function readOrientation(tiff: Uint8Array): number | null {
  if (tiff.length < 8) return null
  const le = tiff[0] === 0x49 && tiff[1] === 0x49
  const be = tiff[0] === 0x4d && tiff[1] === 0x4d
  if (!le && !be) return null
  const u16 = (o: number) => (le ? tiff[o]! | (tiff[o + 1]! << 8) : (tiff[o]! << 8) | tiff[o + 1]!)
  const u32 = (o: number) => (le ? (tiff[o]! | (tiff[o + 1]! << 8) | (tiff[o + 2]! << 16) | (tiff[o + 3]! << 24)) >>> 0 : ((tiff[o]! << 24) | (tiff[o + 1]! << 16) | (tiff[o + 2]! << 8) | tiff[o + 3]!) >>> 0)
  const ifd = u32(4)
  if (ifd + 2 > tiff.length) return null
  const count = u16(ifd)
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > tiff.length) return null
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8)
      return value >= 1 && value <= 8 ? value : null
    }
  }
  return null
}

/** 向きだけを持つ Exif の APP1（ビッグエンディアン、IFD0 に 1 項目）。 */
function minimalExif(orientation: number): Uint8Array {
  const tiff = [
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // MM, 42, IFD0 は 8 バイト目
    0x00, 0x01, // 項目 1 つ
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // Orientation, SHORT, 1 個
    0x00, 0x00, 0x00, 0x00, // 次の IFD は無し（サムネイルの IFD1 も持たない）
  ]
  const data = [...EXIF_HEADER, ...tiff]
  const length = data.length + 2
  return Uint8Array.from([0xff, 0xe1, length >> 8, length & 0xff, ...data])
}

// --- PNG -------------------------------------------------------------------------

const PNG_DROP = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME'])

function stripPng(b: Uint8Array): Uint8Array {
  if (b.length < 8) throw new StripError('not a PNG')
  const out: Uint8Array[] = [b.subarray(0, 8)]
  let o = 8
  while (o < b.length) {
    if (o + 12 > b.length) throw new StripError('truncated PNG chunk')
    const length = ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0
    const type = String.fromCharCode(b[o + 4]!, b[o + 5]!, b[o + 6]!, b[o + 7]!)
    const end = o + 12 + length
    if (end > b.length) throw new StripError('broken PNG chunk length')
    if (!PNG_DROP.has(type)) out.push(b.subarray(o, end))
    o = end
    if (type === 'IEND') break
  }
  return concat(out)
}

// --- WebP ------------------------------------------------------------------------

function stripWebp(b: Uint8Array): Uint8Array {
  if (b.length < 12) throw new StripError('not a WebP')
  const chunks: Uint8Array[] = []
  let o = 12
  let vp8x: Uint8Array | null = null
  while (o < b.length) {
    if (o + 8 > b.length) throw new StripError('truncated WebP chunk')
    const type = String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!)
    const size = (b[o + 4]! | (b[o + 5]! << 8) | (b[o + 6]! << 16) | (b[o + 7]! << 24)) >>> 0
    // 塊は偶数の長さに詰める
    const end = o + 8 + size + (size & 1)
    if (end > b.length + (size & 1)) throw new StripError('broken WebP chunk size')
    const chunk = b.slice(o, Math.min(end, b.length))
    if (type === 'VP8X') vp8x = chunk
    if (type !== 'EXIF' && type !== 'XMP ') chunks.push(chunk)
    o = end
  }
  // VP8X の印から EXIF（0x08）と XMP（0x04）を下ろす（塊が無いのに印が立っていると読み手が迷う）
  if (vp8x && vp8x.length > 8) vp8x[8] = vp8x[8]! & ~0x0c
  const body = concat(chunks)
  const header = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
  const riffSize = body.length + 4
  header[4] = riffSize & 0xff
  header[5] = (riffSize >> 8) & 0xff
  header[6] = (riffSize >> 16) & 0xff
  header[7] = (riffSize >> 24) & 0xff
  return concat([header, body])
}

// --- 共通 -------------------------------------------------------------------------

function startsWith(b: Uint8Array, prefix: number[]): boolean {
  return prefix.every((value, i) => b[i] === value)
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const part of parts) {
    out.set(part, o)
    o += part.length
  }
  return out
}
