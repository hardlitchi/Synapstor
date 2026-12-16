import { describe, expect, it } from 'vitest'

import { clampWidth, dragWidth, keyWidth, parseStoredWidth } from './paneWidth.js'

const limits = { min: 160, max: 480 }

describe('clampWidth', () => {
  it('範囲に収めて整数にする', () => {
    expect(clampWidth(100, limits)).toBe(160)
    expect(clampWidth(900, limits)).toBe(480)
    expect(clampWidth(200.6, limits)).toBe(201)
  })
  it('max が min を下回っても min を返す（器が狭すぎるとき）', () => {
    expect(clampWidth(300, { min: 240, max: 100 })).toBe(240)
  })
})

describe('parseStoredWidth', () => {
  it('読めない値は既定に戻す', () => {
    expect(parseStoredWidth(null, 214, limits)).toBe(214)
    expect(parseStoredWidth('', 214, limits)).toBe(214)
    expect(parseStoredWidth('abc', null, limits)).toBeNull()
  })
  it('範囲外は範囲に収める', () => {
    expect(parseStoredWidth('9999', 214, limits)).toBe(480)
    expect(parseStoredWidth('300', 214, limits)).toBe(300)
  })
})

describe('dragWidth', () => {
  it('左のペインは右へ動かすと広がる', () => {
    expect(dragWidth(240, 40, 1, 1, limits)).toBe(280)
  })
  it('右のペインは右へ動かすと狭まる', () => {
    expect(dragWidth(240, 40, -1, 1, limits)).toBe(200)
  })
  it('中央寄せの器は移動量の 2 倍で変わる', () => {
    expect(dragWidth(300, 50, 1, 2, { min: 100, max: 2000 })).toBe(400)
  })
})

describe('keyWidth', () => {
  it('矢印はつまみの向きで動く', () => {
    expect(keyWidth(240, 'ArrowRight', false, 1, limits)).toBe(256)
    expect(keyWidth(240, 'ArrowRight', true, -1, limits)).toBe(176)
  })
  it('Home / End は端へ', () => {
    expect(keyWidth(240, 'Home', false, 1, limits)).toBe(160)
    expect(keyWidth(240, 'End', false, 1, limits)).toBe(480)
  })
  it('対象外のキーは null', () => {
    expect(keyWidth(240, 'Enter', false, 1, limits)).toBeNull()
  })
})
