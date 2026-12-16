import { describe, expect, it } from 'vitest'

import { imageSize, sniff } from './sniff.js'
import { StripError, stripMetadata } from './strip.js'

const bytes = (...parts: Array<string | number[]>): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)))

const u32be = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]

/** 最小の PNG（IHDR・tEXt・eXIf・IDAT・IEND）。CRC は検査しないので 0 で埋める。 */
function png(width: number, height: number, extra: Array<[string, string]> = []): Uint8Array {
  const chunk = (type: string, data: number[]) => [...u32be(data.length), ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0]
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', [...u32be(width), ...u32be(height), 8, 6, 0, 0, 0]),
    ...extra.flatMap(([type, text]) => chunk(type, [...text].map((c) => c.charCodeAt(0)))),
    ...chunk('IDAT', [1, 2, 3]),
    ...chunk('IEND', []),
  ])
}

/** 最小の JPEG。Exif（向き 6 と GPS の IFD）・XMP・APP13・SOF0・SOS を持つ。 */
function jpeg(): Uint8Array {
  // TIFF（ビッグエンディアン）: IFD0 に Orientation=6 と GPSInfo へのポインタ、GPS の IFD に緯度の印
  const tiff = [
    0x4d, 0x4d, 0x00, 0x2a, ...u32be(8),
    0x00, 0x02,
    0x01, 0x12, 0x00, 0x03, ...u32be(1), 0x00, 0x06, 0x00, 0x00,
    0x88, 0x25, 0x00, 0x04, ...u32be(1), ...u32be(38),
    ...u32be(0),
    0x00, 0x01,
    0x00, 0x01, 0x00, 0x02, ...u32be(2), 0x4e, 0x00, 0x00, 0x00, // GPSLatitudeRef = "N"
    ...u32be(0),
  ]
  const app1 = [...[...'Exif'].map((c) => c.charCodeAt(0)), 0, 0, ...tiff]
  const xmp = [...'http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>GPS</x:xmpmeta>'].map((c) => c.charCodeAt(0))
  const seg = (marker: number, data: number[]) => [0xff, marker, ((data.length + 2) >> 8) & 0xff, (data.length + 2) & 0xff, ...data]
  return Uint8Array.from([
    0xff, 0xd8,
    ...seg(0xe1, app1),
    ...seg(0xe1, xmp),
    ...seg(0xed, [...'Photoshop 3.0\0'].map((c) => c.charCodeAt(0))),
    ...seg(0xe2, [...'ICC_PROFILE\0'].map((c) => c.charCodeAt(0))),
    ...seg(0xc0, [8, 0x01, 0xe0, 0x02, 0x80, 3]), // 640 × 480
    0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0x33,
    0xff, 0xd9,
  ])
}

const text = (b: Uint8Array) => String.fromCharCode(...b)

describe('sniff: 中身から種類を決める', () => {
  it('画像・動画・音声・PDF を見分ける', () => {
    expect(sniff(png(1, 1))).toMatchObject({ ok: true, mime: 'image/png', kind: 'image', strip: 'png' })
    expect(sniff(jpeg())).toMatchObject({ ok: true, mime: 'image/jpeg', strip: 'jpeg' })
    expect(sniff(bytes('GIF89a', [1, 0, 1, 0]))).toMatchObject({ mime: 'image/gif', kind: 'image' })
    expect(sniff(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '))).toMatchObject({ mime: 'image/webp', strip: 'webp' })
    expect(sniff(bytes([0, 0, 0, 0x18], 'ftypisom', [0, 0, 0, 0], 'isomavc1'))).toMatchObject({ mime: 'video/mp4', kind: 'video', metadataKept: true })
    expect(sniff(bytes([0, 0, 0, 0x14], 'ftypqt  ', [0, 0, 0, 0], 'qt  '))).toMatchObject({ mime: 'video/quicktime', kind: 'video' })
    expect(sniff(bytes([0, 0, 0, 0x18], 'ftypM4A ', [0, 0, 0, 0], 'M4A mp42'))).toMatchObject({ mime: 'audio/mp4', kind: 'audio' })
    expect(sniff(bytes([0, 0, 0, 0x1c], 'ftypavif', [0, 0, 0, 0], 'avifmif1miaf'))).toMatchObject({ mime: 'image/avif', kind: 'image', metadataKept: true })
    expect(sniff(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84], 'webm'))).toMatchObject({ mime: 'video/webm' })
    expect(sniff(bytes('ID3', [4, 0, 0]))).toMatchObject({ mime: 'audio/mpeg', kind: 'audio' })
    expect(sniff(bytes('OggS', [0]))).toMatchObject({ mime: 'audio/ogg' })
    expect(sniff(bytes('RIFF', [0, 0, 0, 0], 'WAVEfmt '))).toMatchObject({ mime: 'audio/wav' })
    expect(sniff(bytes('%PDF-1.7\n'))).toMatchObject({ mime: 'application/pdf', kind: 'pdf' })
  })

  it('metadataKept は「剥がさずに保存する」ものすべてで true（JPEG・PNG・WebP だけが false）', () => {
    const samples = [
      png(1, 1),
      jpeg(),
      bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '),
      bytes('GIF89a', [1, 0, 1, 0]),
      bytes([0, 0, 0, 0x1c], 'ftypavif', [0, 0, 0, 0], 'avifmif1miaf'),
      bytes([0, 0, 0, 0x18], 'ftypisom', [0, 0, 0, 0], 'isomavc1'),
      bytes([0, 0, 0, 0x18], 'ftypM4A ', [0, 0, 0, 0], 'M4A mp42'),
      bytes('ID3', [4, 0, 0]),
      bytes('OggS', [0]),
      bytes('fLaC', [0]),
      bytes('RIFF', [0, 0, 0, 0], 'WAVEfmt '),
      bytes('%PDF-1.7\n'),
      bytes('PK\u0003\u0004'),
      bytes([0, 0, 0, 0x18], 'ftypzzzz', [0, 0, 0, 0], 'zzzz'),
    ]
    for (const sample of samples) {
      const result = sniff(sample)
      if (!result.ok) throw new Error('unexpected refusal')
      expect(result.metadataKept, result.mime).toBe(result.strip === null)
    }
    expect(samples.map((s) => sniff(s)).filter((r) => r.ok && !r.metadataKept).map((r) => (r.ok ? r.mime : ''))).toEqual(['image/png', 'image/jpeg', 'image/webp'])
  })

  it('HTML・SVG・zip・テキストは画面で開かないダウンロードに回す（同じ origin で文書として動かさない）', () => {
    for (const input of ['<!doctype html><script>alert(1)</script>', '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>', 'PK\u0003\u0004', 'hello', ' %PDF-1.4']) {
      expect(sniff(bytes(input))).toMatchObject({ ok: true, mime: 'application/octet-stream', kind: 'download' })
    }
    // 画像の印を後ろに隠した HTML も画像にならない（先頭で判定する）
    expect(sniff(bytes('<html>', [0x89], 'PNG\r\n\x1a\n'))).toMatchObject({ kind: 'download' })
  })

  it('実行形式と HEIC は断る（理由と hint 付き）', () => {
    expect(sniff(bytes('MZ', [0x90, 0]))).toMatchObject({ ok: false, reason: 'executable' })
    expect(sniff(bytes([0x7f], 'ELF'))).toMatchObject({ ok: false, reason: 'executable' })
    expect(sniff(bytes('#!/bin/sh\n'))).toMatchObject({ ok: false, reason: 'executable' })
    const heic = sniff(bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0], 'mif1heic'))
    expect(heic).toMatchObject({ ok: false, reason: 'heif' })
    expect(heic.ok ? '' : heic.hint).toMatch(/JPEG/)
  })

  it('寸法をヘッダから読む', () => {
    expect(imageSize('image/png', png(1200, 800))).toEqual({ width: 1200, height: 800 })
    expect(imageSize('image/gif', bytes('GIF89a', [0x40, 0x01, 0xf0, 0x00]))).toEqual({ width: 320, height: 240 })
    expect(imageSize('image/jpeg', jpeg())).toEqual({ width: 640, height: 480 })
    expect(imageSize('image/avif', bytes('xxxx'))).toBeNull()
  })
})

describe('stripMetadata: 位置情報などを落とす', () => {
  it('JPEG: Exif は向きだけを残して作り直し、XMP と APP13 を外す。色（ICC）と画素はそのまま', () => {
    const out = stripMetadata('jpeg', jpeg())
    const s = text(out)
    expect(s).not.toContain('xmpmeta')
    expect(s).not.toContain('Photoshop')
    expect(s).toContain('ICC_PROFILE')
    expect(s).toContain('Exif')
    // GPS の IFD を指すタグ（0x8825）と GPSLatitudeRef の "N" の並びが消えている
    expect(Buffer.from(out).includes(Buffer.from([0x88, 0x25]))).toBe(false)
    // 向き（0x0112 = 6）は残る
    expect(Buffer.from(out).includes(Buffer.from([0x01, 0x12, 0x00, 0x03, 0, 0, 0, 1, 0x00, 0x06]))).toBe(true)
    expect(imageSize('image/jpeg', out)).toEqual({ width: 640, height: 480 })
    // SOS から後ろ（画素のデータ）は 1 バイトも変えない
    expect([...out.subarray(-9)]).toEqual([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0x33, 0xff, 0xd9])
  })

  it('JPEG: 向きの無い Exif は丸ごと外す', () => {
    const plain = Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, ...[...'Exif'].map((c) => c.charCodeAt(0)), 0, 0, 0xff, 0xda, 0, 2, 0xff, 0xd9])
    expect(text(stripMetadata('jpeg', plain))).not.toContain('Exif')
  })

  it('PNG: eXIf・tEXt などの塊を外し、ほかは残す', () => {
    const out = stripMetadata('png', png(2, 2, [['tEXt', 'Location=Tokyo'], ['eXIf', 'MM'], ['iTXt', 'XML:com.adobe.xmp']]))
    const s = text(out)
    expect(s).not.toContain('Tokyo')
    expect(s).not.toContain('eXIf')
    expect(s).not.toContain('xmp')
    expect(s).toContain('IHDR')
    expect(s).toContain('IDAT')
    expect(s).toContain('IEND')
  })

  it('WebP: EXIF・XMP の塊を外し、VP8X の印を下ろして RIFF の長さを直す', () => {
    const chunk = (type: string, data: number[]) => [...[...type].map((c) => c.charCodeAt(0)), data.length & 0xff, 0, 0, 0, ...data, ...(data.length & 1 ? [0] : [])]
    const body = [...chunk('VP8X', [0x0c, 0, 0, 0, 9, 0, 0, 9, 0, 0]), ...chunk('VP8 ', [1, 2, 3, 4]), ...chunk('EXIF', [...'GPS'].map((c) => c.charCodeAt(0))), ...chunk('XMP ', [1, 2])]
    const input = Uint8Array.from([...'RIFF'].map((c) => c.charCodeAt(0)).concat([(body.length + 4) & 0xff, 0, 0, 0], [...'WEBP'].map((c) => c.charCodeAt(0)), body))
    const out = stripMetadata('webp', input)
    const s = text(out)
    expect(s).not.toContain('EXIF')
    expect(s).not.toContain('XMP ')
    expect(out[20]! & 0x0c).toBe(0)
    expect(out[4]! | (out[5]! << 8)).toBe(out.length - 8)
  })

  it('壊れた入力は例外（剥がしたつもりで剥がせていないものを保存しない）', () => {
    expect(() => stripMetadata('jpeg', Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 1]))).toThrow(StripError)
    expect(() => stripMetadata('png', png(1, 1).subarray(0, 20))).toThrow(StripError)
  })
})
