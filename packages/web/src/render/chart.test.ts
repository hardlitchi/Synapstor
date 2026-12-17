import { buildChartModel, parseChartSpec, parseCsv } from '@synapstor/markdown-core'
import { describe, expect, it } from 'vitest'

import { CHART_PALETTE, escapeXml, niceTicks, pieSlices, renderChartSvg } from './chart'
import { decodeCsv } from './chartData'

function model(source: string) {
  const { spec } = parseChartSpec(source)
  return buildChartModel(spec, parseCsv(spec.inline ?? '').table).model
}

describe('chart の SVG', () => {
  it('書き手の文字は text の中身として逃がす（属性やタグにならない）', () => {
    const { svg } = renderChartSvg(model('type: bar\ntitle: <script>"x"\n\nk,"<b onload=1>"\n"<img src=x>",1'))
    expect(svg).not.toMatch(/<script|<img|<b /)
    expect(svg).toContain('&lt;img src=x&gt;')
    expect(svg).toContain('aria-label="&lt;script&gt;&quot;x&quot; 棒グラフ"')
    expect(svg).not.toContain('<style')
  })

  it('種類ごとに描く', () => {
    const csv = '\n\n月,売上,費用\n1月,120,80\n2月,90,\n3月,150,100'
    expect(renderChartSvg(model(`type: bar${csv}`)).svg.match(/<path /g)).toHaveLength(5)
    expect(renderChartSvg(model(`type: bar\nstack: true${csv}`)).svg).toContain(`fill="${CHART_PALETTE[1]}"`)
    expect(renderChartSvg(model(`type: line${csv}`)).svg).toContain('stroke-width="2"')
    expect(renderChartSvg(model(`type: area\nstack: true${csv}`)).svg).toContain('fill-opacity="0.55"')
    expect(renderChartSvg(model(`type: pie${csv}`)).svg).toContain('（33.3%）')
    expect(renderChartSvg(model('type: scatter\n\nx,y\n1,2\n3,4')).svg.match(/<circle /g)).toHaveLength(2)
  })

  it('負の値の棒は 0 から下へ', () => {
    const { svg } = renderChartSvg(model('type: bar\n\nk,v\na,-5\nb,5'))
    expect(svg).toContain('<title>a / v: -5</title>')
    // 0 の罫（y=132）から下へ伸びる
    expect(svg).toContain('M170 132V228')
  })

  it('目盛りは 1・2・2.5・5 の刻み', () => {
    expect(niceTicks(0, 97)).toEqual([0, 20, 40, 60, 80, 100])
    expect(niceTicks(-3, 3)).toEqual([-4, -2, 0, 2, 4])
    expect(niceTicks(5, 5)[0]).toBeLessThan(5)
  })

  it('円は 8 区分を超えたら「その他」にまとめる', () => {
    const rows = Array.from({ length: 10 }, (_, i) => `k${i},${10 - i}`).join('\n')
    const slices = pieSlices(model(`type: pie\n\nk,v\n${rows}`))
    expect(slices).toHaveLength(8)
    expect(slices[7]).toEqual({ label: 'その他', value: 3 + 2 + 1 })
  })

  it('escapeXml', () => {
    expect(escapeXml(`<&>"'`)).toBe('&lt;&amp;&gt;&quot;&#39;')
  })
})

describe('CSV の文字コード', () => {
  it('UTF-8 で読めなければ Shift_JIS', () => {
    // 「月」の Shift_JIS は 0x8C 0x8E
    expect(decodeCsv(new Uint8Array([0x8c, 0x8e, 0x2c, 0x31]))).toBe('月,1')
    expect(decodeCsv(new TextEncoder().encode('月,1'))).toBe('月,1')
  })
})
