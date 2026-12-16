import { describe, expect, it } from 'vitest'
import { expandTemplate, fillTemplate, templateValues } from './template.js'

// テンプレートの置き換え（decisions §59）。Web と core が同じ関数を使うので、ここで形を固定する
describe('templateValues', () => {
  it('時刻帯ごとの「その土地の今日」を返す', () => {
    const at = new Date('2026-12-15T23:30:00Z')
    expect(templateValues(at, 'Asia/Tokyo')).toEqual({ date: '2026-12-16', time: '08:30', year: '2026', month: '12', day: '16', weekday: '水' })
    expect(templateValues(at, 'UTC')).toMatchObject({ date: '2026-12-15', time: '23:30', weekday: '火' })
  })
  it('0 時は 00 と書く', () => {
    expect(templateValues(new Date('2026-01-05T00:05:00Z'), 'UTC').time).toBe('00:05')
  })
})

describe('expandTemplate', () => {
  const values = templateValues(new Date('2026-12-15T01:00:00Z'), 'Asia/Tokyo')

  it('パスの印を消して値に置き換え、template タグを外す', () => {
    const out = expandTemplate(
      {
        kind: 'memory',
        tldr: '{{date}} の日報',
        title: '日報 {{ date }}（{{weekday}}）',
        tags: ['template', 'type:daily'],
        body: '<!-- template-path: /users/me/daily/{{date}} -->\n\n# 日報 {{date}}\n\n- 予定: {{unknown}}\n',
      },
      values,
    )
    expect(out).toEqual({
      path: '/users/me/daily/2026-12-15',
      kind: 'memory',
      tldr: '2026-12-15 の日報',
      title: '日報 2026-12-15（火）',
      tags: ['type:daily'],
      body: '# 日報 2026-12-15\n\n- 予定: {{unknown}}\n',
    })
  })

  it('印が無ければ path を返さない。本文の途中の印も消す', () => {
    expect(expandTemplate({ kind: 'task', tldr: 't', tags: ['template'], body: 'a' }, values).path).toBeUndefined()
    expect(expandTemplate({ kind: 'task', tldr: 't', tags: [], body: '# a\n<!-- template-path: /x/{{year}} -->\nb' }, values)).toMatchObject({
      path: '/x/2026',
      body: '# a\nb',
    })
  })

  it('コードの中でも知らない名前は残す', () => {
    expect(fillTemplate('{{ date }} {{x}} {{DATE}}', values)).toBe('2026-12-15 {{x}} {{DATE}}')
  })
})
