import { parseWireframe } from '@synapstor/markdown-core'
import { describe, expect, it } from 'vitest'

import { checkGlyph, deviceOf, fieldText, gridCols, roleOf, screenName, tableCells, tableShape } from './wireframe'

const node = (line: string) => parseWireframe(line).roots[0]!

describe('wireframe の下ごしらえ', () => {
  it('部品の見た目の種類。知らない部品は box', () => {
    expect(roleOf(node('input メール'))).toBe('field')
    expect(roleOf(node('header ロゴ'))).toBe('bar')
    expect(roleOf(node('carousel 写真'))).toBe('box')
  })

  it('想定端末と画面名', () => {
    expect(deviceOf(parseWireframe('screen A device=desktop').roots)).toBe('desktop')
    expect(deviceOf(parseWireframe('screen A').roots)).toBe('any')
    expect(screenName(parseWireframe('screen ログイン').roots)).toBe('ログイン')
    expect(screenName([])).toBe('ワイヤーフレーム')
  })

  it('表: 端の | は省いてよく、短い行は空のセルで埋める', () => {
    expect(tableCells('| 名前 | 金額 |')).toEqual(['名前', '金額'])
    expect(tableCells('a|b|c')).toEqual(['a', 'b', 'c'])
    const shape = tableShape(parseWireframe('table\n  tr 名前 | 金額 | 日付\n  tr りんご | 100\n  text 表の外').roots[0]!.children)
    expect(shape).toEqual({ head: ['名前', '金額', '日付'], body: [['りんご', '100', '']] })
  })

  it('grid の列数は 1〜6 に丸め、数字でなければ 2', () => {
    expect(gridCols('3')).toBe(3)
    expect(gridCols('99')).toBe(6)
    expect(gridCols('calc(1)')).toBe(2)
    expect(gridCols(undefined)).toBe(2)
  })

  it('入力欄: パスワードの値は伏せ、値が無ければ placeholder', () => {
    expect(fieldText(node('input パスワード type=password value=hunter2'))).toEqual({ text: '•••••••', placeholder: false })
    expect(fieldText(node('input メール placeholder="you@example.com"'))).toEqual({ text: 'you@example.com', placeholder: true })
  })

  it('チェックの見た目', () => {
    expect(checkGlyph(node('checkbox A checked'))).toBe('☑')
    expect(checkGlyph(node('radio A'))).toBe('○')
    expect(checkGlyph(node('toggle A active'))).toBe('●━')
  })
})
