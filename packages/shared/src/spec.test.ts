import { describe, expect, it } from 'vitest'
import { checkSpecWrite, extractRequirements, reqTagOf, resolveSpecLevel } from './spec.js'

const body = [
  '# 認証',
  '',
  '## AUTH-1 パスキーでログインする',
  '',
  '```gherkin',
  'Scenario: 登録済みの人',
  '  前提 パスキーを登録している',
  '  ならば ログインできる',
  '```',
  '',
  '## AUTH-2 グループ',
  '',
  '- AUTH-3: セッションは 30 日で切れる',
  '  - AC: 31 日目の要求は 401',
  '- AUTH-4: ログアウトでセッションを消す',
  '',
  '## AUTH-5 受け入れ条件は見出しで',
  '### 受け入れ条件',
  '- 何かを確かめる',
  '',
  '## AUTH-6 タグで紐付け',
  '',
  'AUTH-99 は文中の参照なので定義ではない。',
  '',
  '```gherkin',
  '@AUTH-6',
  'Scenario: x',
  '  Given a',
  '```',
  '- [auth-7] 小文字は誤り',
].join('\n')

describe('extractRequirements', () => {
  const r = extractRequirements(body)
  const byId = Object.fromEntries(r.requirements.map((q) => [q.id, q]))

  it('見出しと箇条書きの先頭の ID だけを定義として拾う', () => {
    expect(r.requirements.map((q) => q.id)).toEqual(['AUTH-1', 'AUTH-2', 'AUTH-3', 'AUTH-4', 'AUTH-5', 'AUTH-6'])
  })
  it('節の gherkin・入れ子の AC・受け入れ条件の見出し・@ID を受け入れ条件とみなす', () => {
    expect(byId['AUTH-1']!.acceptance).toBe(true)
    expect(byId['AUTH-3']!.acceptance).toBe(true)
    expect(byId['AUTH-4']!.acceptance).toBe(false)
    expect(byId['AUTH-5']!.acceptance).toBe(true)
    expect(byId['AUTH-6']!.acceptance).toBe(true)
  })
  it('子の要件を持つ見出しはグループ', () => {
    expect(byId['AUTH-2']!.group).toBe(true)
    expect(byId['AUTH-1']!.group).toBe(false)
  })
  it('書式の誤りと重複', () => {
    expect(r.malformed.map((m) => m.text)).toEqual(['- [auth-7] 小文字は誤り'])
    expect(extractRequirements('- AB-1: x\n- AB-1: y').duplicates).toEqual(['AB-1'])
  })
  it('コードブロックの中は定義にしない', () => {
    expect(extractRequirements('```\n- AB-1: x\n```').requirements).toEqual([])
  })
})

describe('resolveSpecLevel', () => {
  it('ノード → project → 既定 → off の順', () => {
    expect(resolveSpecLevel(['spec:light'], ['spec:strict'], 'strict')).toBe('light')
    expect(resolveSpecLevel([], ['spec:strict'], 'light')).toBe('strict')
    expect(resolveSpecLevel(['spec:bogus'], null, 'light')).toBe('light')
    expect(resolveSpecLevel([], null, null)).toBe('off')
  })
  it('req タグは小文字', () => {
    expect(reqTagOf('AUTH-12')).toBe('req:auth-12')
  })
})

describe('checkSpecWrite', () => {
  const spec = { kind: 'spec', status: 'draft', body }
  it('off と spec 以外は何も出さない', () => {
    expect(checkSpecWrite(spec, 'off')).toEqual([])
    expect(checkSpecWrite({ ...spec, kind: 'memory' }, 'strict')).toEqual([])
  })
  it('light は書式と重複だけ', () => {
    expect(checkSpecWrite(spec, 'light').map((w) => w.code)).toEqual(['SPEC_REQ_MALFORMED'])
  })
  it('strict は受け入れ条件の無い要件も', () => {
    const codes = checkSpecWrite(spec, 'strict')
    expect(codes.map((w) => w.code)).toEqual(['SPEC_REQ_MALFORMED', 'SPEC_ACCEPTANCE_MISSING'])
    expect(codes[1]!.message).toContain('AUTH-4')
    expect(codes[1]!.message).not.toContain('AUTH-2')
    expect(checkSpecWrite({ ...spec, body: '散文だけ' }, 'strict').map((w) => w.code)).toEqual(['SPEC_REQ_NONE'])
  })
})
