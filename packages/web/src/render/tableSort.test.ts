import { describe, expect, it } from 'vitest'

import { EXPORT_TABLE_JS } from './tableExportScript'
import { columnKind, filterTerms, normalizeCell, reorderTableRows, rowMatches, sortOrder, TABLE_CORE_JS } from './tableSort'

// 書き出しの script が持つ ES5 版（TABLE_CORE_JS）を node で評価し、TS 版と同じ結果になるかを確かめる
const core = new Function(`${TABLE_CORE_JS}\nreturn { tsKind: tsKind, tsOrder: tsOrder, tsTerms: tsTerms, tsMatch: tsMatch, tsNorm: tsNorm };`)() as {
  tsKind: (norms: string[]) => string
  tsOrder: (cells: string[], dir: 'asc' | 'desc' | null) => number[]
  tsTerms: (q: string) => string[]
  tsMatch: (cells: string[], terms: string[]) => boolean
  tsNorm: (s: string) => string
}

const COLUMNS: Record<string, string[]> = {
  数値: ['10', '2', '', '1,200', '-3', '▲5', '2.5'],
  単位付き: ['10 件', '2 件', '100 件', '—', '7件'],
  単位が混ざる: ['10 KB', '2 MB', '300 B'],
  通貨: ['¥1,000', '¥50', '￥300', '-'],
  百分率: ['12%', '3.5%', '100%', '０％'],
  日付: ['2026-12-01', '2026/1/5', '2025年3月2日', '2026-11', ''],
  日時: ['2026-12-01 09:30', '2026-12-01 9:05', '2026-12-01T23:59:59'],
  文字列: ['いちご', 'りんご', 'Apple', 'banana', 'あんず', 'イチゴ', ''],
  版: ['v1.10', 'v1.9', 'v1.2', 'v2'],
  混在: ['10', 'abc', '2026-01-01', ''],
  全角: ['１０', '９', '１００'],
  空だけ: ['', '-', '—'],
  同値: ['b', 'a', 'b', 'a', 'b'],
}

describe('表の並べ替えの規則', () => {
  it('列の型を決める', () => {
    expect(columnKind(COLUMNS['数値']!.map(normalizeCell))).toBe('number')
    expect(columnKind(COLUMNS['単位付き']!.map(normalizeCell))).toBe('number')
    expect(columnKind(COLUMNS['単位が混ざる']!.map(normalizeCell))).toBe('text')
    expect(columnKind(COLUMNS['日付']!.map(normalizeCell))).toBe('date')
    expect(columnKind(COLUMNS['混在']!.map(normalizeCell))).toBe('text')
    expect(columnKind(COLUMNS['全角']!.map(normalizeCell))).toBe('number')
    expect(columnKind(COLUMNS['空だけ']!.map(normalizeCell))).toBe('text')
  })

  it('数値は値で並べ、空欄はどちらの向きでも最後', () => {
    const cells = COLUMNS['数値']!
    const asc = sortOrder(cells, 'asc').map((i) => cells[i])
    expect(asc).toEqual(['▲5', '-3', '2', '2.5', '10', '1,200', ''])
    const desc = sortOrder(cells, 'desc').map((i) => cells[i])
    expect(desc).toEqual(['1,200', '10', '2.5', '2', '-3', '▲5', ''])
  })

  it('日付は年月日時分で並べる', () => {
    const cells = COLUMNS['日付']!
    expect(sortOrder(cells, 'asc').map((i) => cells[i])).toEqual(['2025年3月2日', '2026/1/5', '2026-11', '2026-12-01', ''])
  })

  it('文字列は日本語の順で、数字は数として比べる', () => {
    const cells = COLUMNS['版']!
    expect(sortOrder(cells, 'asc').map((i) => cells[i])).toEqual(['v1.2', 'v1.9', 'v1.10', 'v2'])
  })

  it('同じ値は元の順を保ち、向きが null なら元の順', () => {
    expect(sortOrder(COLUMNS['同値']!, 'asc')).toEqual([1, 3, 0, 2, 4])
    expect(sortOrder(COLUMNS['同値']!, 'desc')).toEqual([0, 2, 4, 1, 3])
    expect(sortOrder(COLUMNS['同値']!, null)).toEqual([0, 1, 2, 3, 4])
  })

  it('絞り込みは空白で区切った語をすべて含む行（部分一致・大小と全角半角を問わない）', () => {
    const terms = filterTerms('  ＡＢＣ   完了 ')
    expect(terms).toEqual(['abc', '完了'])
    expect(rowMatches(['abc-1', '完了済み'], terms)).toBe(true)
    expect(rowMatches(['abc-1', '未着手'], terms)).toBe(false)
    expect(rowMatches(['x'], [])).toBe(true)
    // 正規表現にしない（記号はそのままの文字として探す）
    expect(rowMatches(['a+b (c)'], filterTerms('+b ('))).toBe(true)
  })

  it('書き出しの script（ES5 版）が TS 版と同じ結果を返す', () => {
    for (const [name, cells] of Object.entries(COLUMNS)) {
      expect(core.tsKind(cells.map(core.tsNorm)), name).toBe(columnKind(cells.map(normalizeCell)))
      for (const dir of ['asc', 'desc', null] as const) {
        expect(core.tsOrder(cells, dir), `${name} ${dir}`).toEqual(sortOrder(cells, dir))
      }
      expect(cells.map(core.tsNorm), name).toEqual(cells.map(normalizeCell))
    }
    for (const q of ['', ' a  b ', 'ＡＢＣ 完了', '10 件']) {
      expect(core.tsTerms(q)).toEqual(filterTerms(q))
      expect(core.tsMatch(['abc', '完了 10 件'], core.tsTerms(q))).toBe(rowMatches(['abc', '完了 10 件'], filterTerms(q)))
    }
  })

  it('書き出しの script 全体が構文として読める（外への読み込み・innerHTML・eval を使わない）', () => {
    expect(() => new Function(EXPORT_TABLE_JS)).not.toThrow()
    expect(EXPORT_TABLE_JS).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function|RegExp\(|fetch\(|XMLHttpRequest|localStorage/)
  })
})

describe('並べた順を本文に反映する', () => {
  const md = [
    '---',
    'title: t',
    '---',
    '# 表',
    '',
    '| 名前 | 数 |',
    '| --- | ---: |',
    '| b | 2 |',
    '| a | 10 |',
    '| c | 1 |',
    '',
    '> | 名前 | 数 |',
    '> | --- | --- |',
    '> | x | 3 |',
    '> | y | 4 |',
    '> | z | 5 |',
    '',
  ].join('\n')

  it('行だけを入れ替え、ほかの行は 1 文字も変えない', () => {
    const next = reorderTableRows(md, { headers: ['名前', '数'], rowCount: 3, ordinal: 0 }, [2, 0, 1])
    expect(next).toBe(md.replace('| b | 2 |\n| a | 10 |\n| c | 1 |', '| c | 1 |\n| b | 2 |\n| a | 10 |'))
  })

  it('同じ見出しの 2 つ目の表（引用の中）も行ごと入れ替える', () => {
    const next = reorderTableRows(md, { headers: ['名前', '数'], rowCount: 3, ordinal: 1 }, [2, 1, 0])
    expect(next).toBe(md.replace('> | x | 3 |\n> | y | 4 |\n> | z | 5 |', '> | z | 5 |\n> | y | 4 |\n> | x | 3 |'))
  })

  it('見出しのリンクや強調は文字で突き合わせる', () => {
    const src = '| [名前](/a) | **数** |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n'
    expect(reorderTableRows(src, { headers: ['名前', '数'], rowCount: 2, ordinal: 0 }, [1, 0])).toBe('| [名前](/a) | **数** |\n| - | - |\n| 3 | 4 |\n| 1 | 2 |\n')
  })

  it('CRLF の本文は CRLF のまま', () => {
    const src = '| a |\r\n| - |\r\n| 1 |\r\n| 2 |\r\n'
    expect(reorderTableRows(src, { headers: ['a'], rowCount: 2, ordinal: 0 }, [1, 0])).toBe('| a |\r\n| - |\r\n| 2 |\r\n| 1 |\r\n')
  })

  it('表が見つからない・行数や順の指定が合わないときは null', () => {
    expect(reorderTableRows(md, { headers: ['別'], rowCount: 3, ordinal: 0 }, [0, 1, 2])).toBeNull()
    expect(reorderTableRows(md, { headers: ['名前', '数'], rowCount: 3, ordinal: 2 }, [0, 1, 2])).toBeNull()
    expect(reorderTableRows(md, { headers: ['名前', '数'], rowCount: 3, ordinal: 0 }, [0, 0, 1])).toBeNull()
    expect(reorderTableRows(md, { headers: ['名前', '数'], rowCount: 3, ordinal: 0 }, [0, 1])).toBeNull()
  })
})
