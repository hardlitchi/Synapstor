// デザインの解決（default とタグの重ね）と、書き出しの style 属性に入れる値の絞り込み。
import type { DesignView } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'

import { designStyleText, paperVars, resolveDesign, slideDesignVars } from './design'

const view = (name: string, design: DesignView['design']): DesignView => ({ name, path: `/ops/design/${name}`, id: name, rev: 1, title: null, status: 'active', design })

const designs = [
  view('default', { version: 1, link: { color: '#1f3a5f' }, table: { stripe: '#f6f2ea' } }),
  view('report', { version: 1, body: { size: 18 }, table: { headBg: '#1f3a5f', headColor: '#ffffff' } }),
]

describe('resolveDesign', () => {
  it('タグが無ければ default だけ', () => {
    const r = resolveDesign(designs, ['domain:x'])
    expect(r.requested).toBeNull()
    expect(r.missing).toBe(false)
    expect(r.vars['--design-link-color']).toBe('#1f3a5f')
    expect(r.vars['--design-body-size']).toBeUndefined()
  })

  it('タグのデザインを default に項目ごとに重ねる', () => {
    const r = resolveDesign(designs, ['design:report'])
    expect(r.applied).toBe('report')
    expect(r.vars['--design-body-size']).toBe('18px')
    expect(r.vars['--design-table-stripe']).toBe('#f6f2ea')
    expect(r.vars['--design-table-head-bg']).toBe('#1f3a5f')
  })

  it('見つからない名前・規則に合わない名前は既定で描き、missing にする', () => {
    expect(resolveDesign(designs, ['design:nope']).missing).toBe(true)
    const odd = resolveDesign(designs, ['design:../x'])
    expect(odd.missing).toBe(true)
    expect(odd.requested).toBe('../x')
    expect(odd.vars['--design-body-size']).toBeUndefined()
    expect(resolveDesign(designs, ['design:default']).missing).toBe(false)
  })
})

describe('slideDesignVars / paperVars', () => {
  it('スライドは大きさ・行間・余白を外す', () => {
    const vars = resolveDesign([view('a', { version: 1, body: { size: 20, leading: 2, paper: '#ffffff' }, table: { padding: 'roomy' } })], ['design:a']).vars
    const slide = slideDesignVars(vars)
    expect(slide['--design-body-size']).toBeUndefined()
    expect(slide['--design-body-leading']).toBeUndefined()
    expect(slide['--design-table-cell-padding']).toBeUndefined()
    expect(slide['--design-paper']).toBe('#ffffff')
    expect(paperVars(vars)).toEqual({ '--design-paper': '#ffffff' })
  })
})

describe('designStyleText', () => {
  it('検査に通らないデザインは何も出さない', () => {
    expect(designStyleText({ version: 1, body: { color: 'red;background:url(x)' } })).toBe('')
    expect(designStyleText({ version: 1, extra: 1 })).toBe('')
    expect(designStyleText(null)).toBe('')
  })

  it('対応表の変数だけを宣言の並びにする（スライドは色と書体だけ）', () => {
    const text = designStyleText({ version: 1, body: { size: 20, color: '#112233' } })
    expect(text).toContain('--design-body-size: 20px')
    expect(text).toContain('--design-body-color: #112233')
    expect(designStyleText({ version: 1, body: { size: 20, color: '#112233' } }, { slide: true })).not.toContain('--design-body-size')
  })
})
