import { describe, expect, it } from 'vitest'
import { parseGherkin, summarizeGherkin } from './gherkin.js'

describe('parseGherkin', () => {
  it('英語と日本語のシナリオを受ける', () => {
    const doc = parseGherkin(['Feature: Login', '  free text', '', '  @AUTH-1', '  Scenario: ok', '    Given a', '    When b', '    Then c', '', 'シナリオ: 日本語', '  前提ログインしている', '  ならば 見える'].join('\n'))
    expect(doc.issues).toEqual([])
    expect(doc.scenarios.map((s) => [s.name, s.steps, s.tags])).toEqual([['ok', 3, ['@AUTH-1']], ['日本語', 2, []]])
    expect(summarizeGherkin('Scenario: x\n  Given a')).toBe('gherkin: 1 scenario')
  })
  it('綴り違い・step の無いシナリオ・Examples の無いアウトライン・表の列数', () => {
    const doc = parseGherkin(['Scenario: a', '  Given x', '  Gven y', 'Scenario: empty', 'Scenario Outline: o', '  Given <n>', 'Scenario: t', '  Given table', '    | a | b |', '    | 1 |'].join('\n'))
    expect(doc.issues.map((i) => i.line)).toEqual([3, 4, 5, 10])
  })
  it('シナリオの外の step', () => {
    expect(parseGherkin('Given x').issues[0]!.message).toContain('outside a Scenario')
  })
})
