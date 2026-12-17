// spec・adr の構造の崩れ（decisions §56）の判定: 記録の見出しの当たり外れ、増えたときだけ知らせること、保護した節・縮み・draft adr。
import { describe, expect, it } from 'vitest'
import { checkDocStructureWrite, DEFAULT_LOG_HEADINGS, DOC_STRUCTURE_DEFAULT_SETTINGS, isLogHeading, isProtectedHeading, normalizeHeading } from './doc-structure.js'

const S = DOC_STRUCTURE_DEFAULT_SETTINGS
const codes = (input: Parameters<typeof checkDocStructureWrite>[0]) => checkDocStructureWrite(input, S).map((w) => w.code)

describe('記録の見出し', () => {
  it('番号・括弧・装飾が付いても当たり、語が続く普通の見出しは外す', () => {
    for (const h of ['経過', '## 経過', '5. 経過', '経過（2026-12）', '**変更履歴**', '進捗状況', '更新履歴・経緯', 'Changelog', 'Revision history: v2', '第3章 作業ログ']) {
      expect(isLogHeading(normalizeHeading(h.replace(/^#+\s*/, '')), DEFAULT_LOG_HEADINGS), h).toBe(true)
    }
    for (const h of ['経過措置', '経緯', '背景', 'Progress bar の仕様', 'Changelog format', '進捗を表示する画面', '見直し条件']) {
      expect(isLogHeading(h, DEFAULT_LOG_HEADINGS), h).toBe(false)
    }
  })

  it('保護した節は語を含めば当たる', () => {
    expect(isProtectedHeading('不変制約・却下済み案', S.protectedHeadings)).toBe(true)
    expect(isProtectedHeading('8. 見直し条件', S.protectedHeadings)).toBe(true)
    expect(isProtectedHeading('Rejected alternatives', S.protectedHeadings)).toBe(true)
    expect(isProtectedHeading('決定', S.protectedHeadings)).toBe(false)
  })
})

describe('書き込み時の warning', () => {
  const base = { kind: 'spec', status: 'active', path: '/projects/p/spec/a' }

  it('記録の見出しは新しく増えたときだけ。memory・task・引退したノードは見ない', () => {
    expect(codes({ ...base, headings: ['目的', '経過'], length: 100 })).toEqual(['SPEC_ADR_LOG_HEADING'])
    expect(codes({ ...base, headings: ['目的', '経過'], length: 120, previous: { headings: ['目的', '経過'], length: 100 } })).toEqual([])
    expect(codes({ ...base, headings: ['経過', '目的', '経過'], length: 120, previous: { headings: ['目的', '経過'], length: 100 } })).toEqual(['SPEC_ADR_LOG_HEADING'])
    expect(codes({ ...base, kind: 'memory', headings: ['経過'], length: 100 })).toEqual([])
    expect(codes({ ...base, kind: 'task', headings: ['進捗'], length: 100 })).toEqual([])
    expect(codes({ ...base, status: 'deprecated', headings: ['経過'], length: 100 })).toEqual([])
  })

  it('保護した節が消えた・大きく縮んだら知らせる。短いノードの書き直しは縮みとみなさない', () => {
    const previous = { headings: ['目的', '不変制約・却下済み案', '見直し条件'], length: 3000 }
    expect(codes({ ...base, headings: ['目的', '見直し条件'], length: 2900, previous })).toEqual(['PROTECTED_SECTION_DROPPED'])
    expect(codes({ ...base, headings: previous.headings, length: 1400, previous })).toEqual(['LARGE_BODY_SHRINK'])
    expect(codes({ ...base, headings: previous.headings, length: 1600, previous })).toEqual([])
    expect(codes({ ...base, headings: ['目的'], length: 100, previous: { headings: ['目的'], length: 1500 } })).toEqual([])
  })

  it('draft adr が目安以上あるときに adr を新しく作ると知らせる（編集では数えない）', () => {
    const adr = { kind: 'adr', status: 'draft', path: '/projects/p/adr/0009-x', headings: ['決定'], length: 100 }
    expect(codes({ ...adr, draftAdrsInProject: 5 })).toEqual(['DRAFT_ADR_BACKLOG_HIGH'])
    expect(codes({ ...adr, draftAdrsInProject: 4 })).toEqual([])
    expect(codes({ ...adr, draftAdrsInProject: 9, previous: { headings: ['決定'], length: 100 } })).toEqual([])
  })

  it('設定で一覧を空にすると見ない', () => {
    const off = { ...S, logHeadings: [], protectedHeadings: [] }
    expect(checkDocStructureWrite({ ...base, headings: ['経過'], length: 10, previous: { headings: ['却下'], length: 10 } }, off)).toEqual([])
  })
})
