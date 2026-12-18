// text-diff の契約: jsdiff 9 から持ち替えたときに変わってはいけない形と、patch の受け入れ方。
import { describe, expect, it } from 'vitest'

import { applyPatch, createTwoFilesPatch, diffArrays, diffLines, parsePatch } from './text-diff.js'

describe('createTwoFilesPatch', () => {
  it('jsdiff と同じ見出しと hunk を出す', () => {
    expect(createTwoFilesPatch('a/x.md', 'b/x.md', 'a\nb\nc\n', 'a\nB\nc\n', undefined, undefined, { context: 3 })).toBe(
      ['===================================================================', '--- a/x.md', '+++ b/x.md', '@@ -1,3 +1,3 @@', ' a', '-b', '+B', ' c', ''].join('\n'),
    )
  })

  it('同じ名前なら Index 行、末尾に改行が無い行には印を付ける', () => {
    expect(createTwoFilesPatch('n', 'n', 'a', 'b', '', '', { context: 2 })).toBe(
      ['Index: n', '===================================================================', '--- n', '+++ n', '@@ -1,1 +1,1 @@', '-a', '\\ No newline at end of file', '+b', '\\ No newline at end of file', ''].join('\n'),
    )
  })

  it('変化が無ければ hunk は無い', () => {
    expect(parsePatch(createTwoFilesPatch('a', 'b', 'same\n', 'same\n'))[0]!.hunks).toEqual([])
  })

  it('離れた変更は別の hunk になり、作った diff はそのまま当たる', () => {
    const before = Array.from({ length: 20 }, (_, k) => `line ${k}`).join('\n') + '\n'
    const after = before.replace('line 2\n', 'two\n').replace('line 17\n', 'seventeen\n')
    const patch = createTwoFilesPatch('a', 'b', before, after, undefined, undefined, { context: 3 })
    expect(parsePatch(patch)[0]!.hunks).toHaveLength(2)
    expect(applyPatch(before, patch)).toBe(after)
  })
})

describe('applyPatch', () => {
  it('前に行が増えていても、文脈が一致する場所へずらして当てる', () => {
    expect(applyPatch('new\na\nb\nc\n', '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n')).toBe('new\na\nB\nc\n')
  })

  it('文脈が合わなければ false（あいまいには当てない）', () => {
    expect(applyPatch('a\nX\nc\n', '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n')).toBe(false)
  })

  it('行番号の無い @@ は hunk と読まない', () => {
    expect(parsePatch('@@\n-a\n+b\n')[0]!.hunks).toEqual([])
  })

  it('行数が見出しと合わない diff と、複数ファイルの diff は投げる', () => {
    expect(() => applyPatch('a\n', '@@ -1,2 +1,1 @@\n-a\n+b\n')).toThrow()
    expect(() => applyPatch('a\n', '--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b\n--- c\n+++ d\n@@ -1 +1 @@\n-a\n+b\n')).toThrow()
  })

  it('git 形式の見出しも読む', () => {
    expect(applyPatch('a\n', 'diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-a\n+z\n')).toBe('z\n')
  })

  it('末尾の改行を消す diff は、改行が無い本文には当たらない', () => {
    const patch = createTwoFilesPatch('a', 'b', 'a\n', 'a', undefined, undefined, { context: 3 })
    expect(applyPatch('a\n', patch)).toBe('a')
    expect(applyPatch('a', patch)).toBe(false)
  })
})

describe('diffLines / diffArrays', () => {
  it('同じ長さの候補では消すほうを先に出す', () => {
    expect(diffLines('a\nb\n', 'a\nc\n').map((c) => [c.value, c.added, c.removed])).toEqual([
      ['a\n', false, false],
      ['b\n', false, true],
      ['c\n', true, false],
    ])
  })

  it('配列の差分は要素をまとめて返す', () => {
    expect(diffArrays(['x', 'y', 'z'], ['x', 'z', 'w'])).toEqual([
      { value: ['x'], count: 1, added: false, removed: false },
      { value: ['y'], count: 1, added: false, removed: true },
      { value: ['z'], count: 1, added: false, removed: false },
      { value: ['w'], count: 1, added: true, removed: false },
    ])
  })
})
