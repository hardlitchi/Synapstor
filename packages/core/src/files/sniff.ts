import type { FileKind } from '@synapstor/shared'

/**
 * =============================================================================
 * 中身（先頭のバイト列）から種類を決める（decisions §22）
 * =============================================================================
 * 拡張子・上げた人の Content-Type・本文の URL の拡張子はどれも書き手が決められるので使わない。
 * 同じ origin から配る以上、「画像として上げた HTML」を text/html で返せば、そのまま Synapstor の
 * Cookie で動くスクリプトになる。ここで決めた mime だけを Content-Type にし、知らないものは
 * 画面で開かない download（application/octet-stream + attachment）に回す。
 *
 * 判定は「先頭が既知の形式の印で始まるか」だけで、中身の妥当性までは見ない（壊れた画像は
 * ブラウザが表示できないだけで、危険にはならない）。
 */

export const SNIFF_BYTES = 4096

export type Sniffed =
  | {
      ok: true
      mime: string
      kind: FileKind
      strip: StripFormat | null
      /**
       * 上げたバイト列をそのまま保存するか（= strip が null）。位置情報や作成者などが残りうる印。
       * 種類ごとに手で書かず strip から導くのは、以前 GIF・音声・ダウンロード専用を「消した」扱いに
       * していた取り違えを繰り返さないため。剥がす処理が無い形式は、すべて「残っている」とみなす。
       */
      metadataKept: boolean
    }
  | { ok: false; reason: 'executable' | 'heif'; message: string; hint: string }

/** strip.ts が位置情報などを剥がせる形式。 */
export type StripFormat = 'jpeg' | 'png' | 'webp'

const OCTET = 'application/octet-stream'

export function sniff(head: Uint8Array): Sniffed {
  const b = head
  const ascii = (offset: number, text: string) => text.split('').every((ch, i) => b[offset + i] === ch.charCodeAt(0))

  // --- 画像 ---
  if (b[0] === 0x89 && ascii(1, 'PNG\r\n\x1a\n')) return media('image/png', 'image', 'png')
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return media('image/jpeg', 'image', 'jpeg')
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return media('image/gif', 'image')
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return media('image/webp', 'image', 'webp')

  // --- ISO BMFF（mp4 / mov / m4a / avif / heic） ---
  if (ascii(4, 'ftyp')) {
    const brands = ftypBrands(b)
    const has = (...names: string[]) => names.some((n) => brands.includes(n))
    // AVIF も HEIF の器なので、avif の印を HEIC より先に見る
    if (has('avif', 'avis')) return media('image/avif', 'image')
    if (has('heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1')) {
      return {
        ok: false,
        reason: 'heif',
        message: 'HEIC / HEIF の画像は、多くのブラウザで表示できないため受け付けていません',
        hint: 'Convert to JPEG or PNG first (on iPhone: Settings > Camera > Formats > Most Compatible, or export as JPEG).',
      }
    }
    if (has('M4A ', 'M4B ')) return media('audio/mp4', 'audio')
    if (has('qt  ')) return media('video/quicktime', 'video')
    if (has('isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'MSNV')) return media('video/mp4', 'video')
    return download()
  }

  // --- 動画・音声 ---
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    // Matroska の器のうち、DocType が webm のものだけをブラウザに渡す（mkv は再生できないことが多い）
    return indexOfAscii(b, 'webm', 64) >= 0 ? media('video/webm', 'video') : download()
  }
  if (ascii(0, 'OggS')) return media('audio/ogg', 'audio')
  if (ascii(0, 'fLaC')) return media('audio/flac', 'audio')
  if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return media('audio/wav', 'audio')
  if (ascii(0, 'ID3')) return media('audio/mpeg', 'audio')
  // ID3 の無い MP3（フレームの同期ビット + MPEG-1/2 Layer III）
  if (b[0] === 0xff && b[1] !== undefined && (b[1] & 0xfe) === 0xfa) return media('audio/mpeg', 'audio')

  // --- PDF ---
  // 先頭 0 バイト目から始まるものだけ（PDF の読み手は先頭 1KB のどこにあっても読むが、
  // 他の形式に紛れ込ませた PDF を PDF として配らないため）
  if (ascii(0, '%PDF-')) return media('application/pdf', 'pdf')

  // --- 実行形式は受けない ---
  if (ascii(0, 'MZ') || (b[0] === 0x7f && ascii(1, 'ELF')) || isMachO(b) || ascii(0, '#!')) {
    return {
      ok: false,
      reason: 'executable',
      message: '実行形式のファイルは受け付けていません',
      hint: 'Executables and scripts are refused. Put build artifacts in a release or a package registry and link to them.',
    }
  }

  // それ以外（zip・Office・テキスト・HTML・SVG など）は、画面の中では開かずダウンロードで配る
  return download()
}

function media(mime: string, kind: FileKind, strip: StripFormat | null = null): Sniffed {
  return { ok: true, mime, kind, strip, metadataKept: strip === null }
}

function download(): Sniffed {
  return media(OCTET, 'download')
}

/** ftyp の major brand と compatible brands。 */
function ftypBrands(b: Uint8Array): string[] {
  const size = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
  const end = Math.min(size || 16, b.length, 256)
  const brands: string[] = []
  const read = (o: number) => String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!)
  if (b.length >= 12) brands.push(read(8))
  for (let o = 16; o + 4 <= end; o += 4) brands.push(read(o))
  return brands
}

function indexOfAscii(b: Uint8Array, text: string, limit: number): number {
  const max = Math.min(b.length - text.length, limit)
  outer: for (let i = 0; i <= max; i++) {
    for (let j = 0; j < text.length; j++) if (b[i + j] !== text.charCodeAt(j)) continue outer
    return i
  }
  return -1
}

function isMachO(b: Uint8Array): boolean {
  const magic = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
  return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic)
}

// --- 画像の寸法 -----------------------------------------------------------------------

export interface ImageSize {
  width: number
  height: number
}

/**
 * ヘッダから寸法を読む。読めなければ null（AVIF は器が深いので読まない）。
 * 寸法の上限を確かめるのに使う: ファイルは小さいのに 10 万 × 10 万の画像は、開いた端末のタブを落とす。
 */
export function imageSize(mime: string, b: Uint8Array): ImageSize | null {
  const u16be = (o: number) => (b[o]! << 8) | b[o + 1]!
  const u32be = (o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0
  const u16le = (o: number) => b[o]! | (b[o + 1]! << 8)
  const u24le = (o: number) => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16)
  if (mime === 'image/png' && b.length >= 24) return { width: u32be(16), height: u32be(20) }
  if (mime === 'image/gif' && b.length >= 10) return { width: u16le(6), height: u16le(8) }
  if (mime === 'image/webp' && b.length >= 30) {
    const chunk = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!)
    if (chunk === 'VP8X') return { width: u24le(24) + 1, height: u24le(27) + 1 }
    if (chunk === 'VP8L') {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'VP8 ') return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff }
    return null
  }
  if (mime === 'image/jpeg') {
    let o = 2
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) return null
      const marker = b[o + 1]!
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        o += 2
        continue
      }
      const length = u16be(o + 2)
      // SOF0〜SOF15（DHT の C4・JPG の C8・DAC の CC を除く）が寸法を持つ
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: u16be(o + 7), height: u16be(o + 5) }
      }
      if (marker === 0xda) return null
      o += 2 + length
    }
    return null
  }
  return null
}
