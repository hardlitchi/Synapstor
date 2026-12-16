import { describe, expect, it } from 'vitest'
import { mergeField, mergeText } from './merge.js'

/**
 * 承認時の自動マージの 3 方向マージ（本文・欄）。迷うものは衝突に倒すことを固定する。
 */
const base = ['# 題', '', '## 背景', '古い背景。', '', '## 決定', '古い決定。', '', '## 影響', '古い影響。', ''].join('\n')

describe('本文の 3 方向マージ', () => {
  it('離れた節を両側が直したら両方入る', () => {
    const ours = base.replace('古い背景。', '新しい背景。')
    const theirs = base.replace('古い影響。', '新しい影響。')
    const merged = mergeText(base, ours, theirs)
    expect(merged).toEqual({ ok: true, text: base.replace('古い背景。', '新しい背景。').replace('古い影響。', '新しい影響。') })
  })

  it('片方だけの変更・同じ変更はそのまま', () => {
    const ours = base.replace('古い決定。', '新しい決定。')
    expect(mergeText(base, ours, base)).toEqual({ ok: true, text: ours })
    expect(mergeText(base, base, ours)).toEqual({ ok: true, text: ours })
    expect(mergeText(base, ours, ours)).toEqual({ ok: true, text: ours })
    // 他の変更と一緒に同じ行を同じに直したのも 1 回だけ
    const both = ours.replace('古い背景。', 'A')
    const merged = mergeText(base, both, ours.replace('古い影響。', 'B'))
    expect(merged).toEqual({ ok: true, text: base.replace('古い決定。', '新しい決定。').replace('古い背景。', 'A').replace('古い影響。', 'B') })
  })

  it('同じ行・隣の行・同じ位置への挿入は衝突', () => {
    expect(mergeText(base, base.replace('古い決定。', 'X'), base.replace('古い決定。', 'Y'))).toMatchObject({ ok: false, conflicts: [{ reason: 'overlap' }] })
    // 「## 決定」と「古い決定。」は隣
    expect(mergeText(base, base.replace('## 決定', '## 決めたこと'), base.replace('古い決定。', 'Y')).ok).toBe(false)
    expect(mergeText(base, base.replace('## 影響', '追記1\n## 影響'), base.replace('## 影響', '追記2\n## 影響')).ok).toBe(false)
  })

  it('同じフェンス・同じ表の中は、行が離れていても衝突', () => {
    const fenced = ['前', '```mermaid', 'flowchart LR', '  A --> B', '  B --> C', '  C --> D', '```', '後', ''].join('\n')
    const ours = fenced.replace('A --> B', 'A --> B2')
    const theirs = fenced.replace('C --> D', 'C --> D2')
    expect(mergeText(fenced, ours, theirs)).toMatchObject({ ok: false, conflicts: [{ reason: 'same-block' }] })
    const table = ['| a | b |', '|---|---|', '| 1 | 2 |', '| 3 | 4 |', '| 5 | 6 |', '', '本文', ''].join('\n')
    expect(mergeText(table, table.replace('| 1 | 2 |', '| 1 | 9 |'), table.replace('| 5 | 6 |', '| 5 | 0 |')).ok).toBe(false)
    // フェンスの外どうしなら通る
    expect(mergeText(fenced, fenced.replace('前', '前2'), fenced.replace('後', '後2'))).toEqual({ ok: true, text: fenced.replace('前', '前2').replace('後', '後2') })
  })

  it('末尾の改行の有無を保つ', () => {
    const b = 'a\nb\nc\nd\ne'
    expect(mergeText(b, 'A\nb\nc\nd\ne', 'a\nb\nc\nd\nE')).toEqual({ ok: true, text: 'A\nb\nc\nd\nE' })
    expect(mergeText(b, 'A\nb\nc\nd\ne', 'a\nb\nc\nd\ne\n')).toMatchObject({ ok: true, text: 'A\nb\nc\nd\ne\n' })
  })
})

describe('欄の 3 方向', () => {
  it('片方だけ・同じ値は通り、両側が別の値なら衝突。配列は全体で比べる', () => {
    expect(mergeField('t', 't', 'u')).toEqual({ ok: true, value: 'u' })
    expect(mergeField('t', 'u', 't')).toEqual({ ok: true, value: 'u' })
    expect(mergeField('t', 'u', 'u')).toEqual({ ok: true, value: 'u' })
    expect(mergeField('t', 'u', 'v')).toEqual({ ok: false })
    expect(mergeField(['a'], ['a', 'b'], ['a', 'c'])).toEqual({ ok: false })
  })
})
