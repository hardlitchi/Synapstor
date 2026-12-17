import { describe, expect, it } from 'vitest'

import { buildChartModel, CHART_LIMITS, parseChartSpec, parseCsv, parseNumber, summarizeChart, validateChart } from './chart.js'
import { parseBody } from './analyze.js'
import { renderHtml } from './html.js'

const SAMPLE = ['type: bar', 'title: 月別の売上', 'x: 月', 'y: 売上, 費用', 'unit: 万円', '', '月,売上,費用', '1月,120,80', '2月,"1,350",90', '3月,,100'].join('\n')

describe('chart の指定', () => {
  it('指定と本文の CSV を分けて読む', () => {
    const { spec, issues } = parseChartSpec(SAMPLE)
    expect(issues).toEqual([])
    expect(spec).toMatchObject({ type: 'bar', typeGiven: true, title: '月別の売上', x: '月', y: ['売上', '費用'], unit: '万円', inlineLine: 7 })
    expect(spec.inline?.split('\n')[0]).toBe('月,売上,費用')
  })

  it('添付の CSV を指せる。/files/<ULID>/ 以外は warning', () => {
    const ok = parseChartSpec('type: line\ndata: /files/01M6SNJ9CXB9F9BVZSQ0ZHCRTY/sales%20q1.csv')
    expect(ok.spec.data).toEqual({ id: '01M6SNJ9CXB9F9BVZSQ0ZHCRTY', url: '/files/01M6SNJ9CXB9F9BVZSQ0ZHCRTY/sales%20q1.csv', name: 'sales q1.csv' })
    expect(ok.issues).toEqual([])
    const bad = parseChartSpec('type: line\ndata: https://example.com/x.csv')
    expect(bad.spec.data).toBeNull()
    expect(bad.issues.map((i) => i.message).join('\n')).toMatch(/attachment URL/)
  })

  it('知らない type・key、データ無し、両方を知らせる', () => {
    const messages = (src: string) => parseChartSpec(src).issues.map((i) => i.message).join('\n')
    expect(messages('type: donut\ncolor: red\n\na,b\n1,2')).toMatch(/unknown type "donut"[\s\S]*unknown key "color"/)
    expect(messages('type: bar')).toMatch(/no data/)
    expect(messages('type: bar\ndata: /files/01M6SNJ9CXB9F9BVZSQ0ZHCRTY/a.csv\n\na,b\n1,2')).toMatch(/both "data:" and inline/)
    expect(messages('type: line\nstack: true\n\na,b\n1,2')).toMatch(/stack" only applies/)
  })

  it('指定が無く CSV だけなら、空行が無くても CSV として読む（type 無しの warning だけ）', () => {
    const { spec, issues } = parseChartSpec('a,b\n1,2')
    expect(spec.inline).toBe('a,b\n1,2')
    expect(issues.map((i) => i.message)).toEqual([expect.stringMatching(/no "type:"/)])
  })

  it('全角のコロンも受ける', () => {
    expect(parseChartSpec('type：pie\ntitle：割合\n\nk,v\na,1').spec).toMatchObject({ type: 'pie', title: '割合' })
  })
})

describe('CSV', () => {
  it('囲み・"" ・囲みの中の改行・BOM・CRLF', () => {
    const { table, issues } = parseCsv('\ufeffname,note\r\n"a, b","say ""hi""\nnext"\r\nc,d\r\n')
    expect(issues).toEqual([])
    expect(table.header).toEqual(['name', 'note'])
    expect(table.rows).toEqual([
      ['a, b', 'say "hi"\nnext'],
      ['c', 'd'],
    ])
  })

  it('TSV を見出しのタブで見分ける', () => {
    expect(parseCsv('a\tb\n1\t2').table).toMatchObject({ delimiter: '\t', rows: [['1', '2']] })
  })

  it('列の数の違い・閉じない囲み・見出しの重複と空', () => {
    const { table, issues } = parseCsv('a,a,\n1,2\n"x', 7)
    expect(table.header).toEqual(['a', 'a_2', '列3'])
    expect(table.rows[0]).toEqual(['1', '2', ''])
    expect(issues.map((i) => i.line)).toContain(8)
    expect(issues.map((i) => i.message).join('\n')).toMatch(/not closed/)
  })

  it('行の上限で止める', () => {
    const body = ['v', ...Array.from({ length: CHART_LIMITS.maxRows + 10 }, (_, i) => String(i))].join('\n')
    const { table, issues } = parseCsv(body)
    expect(table.rows).toHaveLength(CHART_LIMITS.maxRows)
    expect(table.truncated).toBe(true)
    expect(issues.map((i) => i.message).join('\n')).toMatch(/more than/)
  })
})

describe('数値', () => {
  it('桁区切り・%・全角・空', () => {
    expect(parseNumber('1,234.5')).toBe(1234.5)
    expect(parseNumber(' 12% ')).toBe(12)
    expect(parseNumber('１２３')).toBe(123)
    expect(parseNumber('-3e2')).toBe(-300)
    expect(parseNumber('')).toBeNull()
    expect(parseNumber('abc')).toBeNaN()
  })
})

describe('グラフの材料', () => {
  it('列名で x と y を選び、欠けは null', () => {
    const { spec } = parseChartSpec(SAMPLE)
    const { table } = parseCsv(spec.inline!)
    const { model, issues } = buildChartModel(spec, table)
    expect(issues).toEqual([])
    expect(model.labels).toEqual(['1月', '2月', '3月'])
    expect(model.series).toEqual([
      { name: '売上', values: [120, 1350, null] },
      { name: '費用', values: [80, 90, 100] },
    ])
  })

  it('y を省けば数値の列すべて。円は 1 列だけ', () => {
    const { table } = parseCsv('k,a,memo,b\nx,1,foo,2\ny,3,bar,4')
    const bar = buildChartModel(parseChartSpec('type: bar\n\n-').spec, table)
    expect(bar.model.series.map((s) => s.name)).toEqual(['a', 'b'])
    const pie = buildChartModel(parseChartSpec('type: pie\n\n-').spec, table)
    expect(pie.model.series.map((s) => s.name)).toEqual(['a'])
    expect(pie.issues.map((i) => i.message).join()).toMatch(/only the first y/)
  })

  it('見つからない列・数値でないセルを知らせる', () => {
    const { table } = parseCsv('k,v\na,1\nb,x')
    const { model, issues } = buildChartModel(parseChartSpec('type: line\nx: 名前\ny: v, w\n\n-').spec, table)
    expect(model.series[0]!.values).toEqual([1, null])
    const text = issues.map((i) => i.message).join('\n')
    expect(text).toMatch(/x column "名前" not found/)
    expect(text).toMatch(/y column "w" not found/)
    expect(text).toMatch(/not numbers/)
  })

  it('系列は 8 本まで（散布図は 3 本）', () => {
    const header = ['k', ...Array.from({ length: 10 }, (_, i) => `s${i}`)]
    const { table } = parseCsv(`${header.join(',')}\n${['a', ...header.slice(1).map(() => '1')].join(',')}`)
    expect(buildChartModel(parseChartSpec('type: line\n\n-').spec, table).model.series).toHaveLength(8)
    expect(buildChartModel(parseChartSpec('type: scatter\n\n-').spec, table).model.series).toHaveLength(3)
  })
})

describe('書き込み時の検査と要約', () => {
  it('正しい例は 0 件', () => {
    expect(validateChart(SAMPLE)).toEqual([])
  })

  it('本文の CSV の行をフェンスの行で返す', () => {
    const issues = validateChart('type: bar\n\nk,v\na,1,9')
    expect(issues).toEqual([expect.objectContaining({ line: 4 })])
  })

  it('要約は種類・題・大きさ', () => {
    expect(summarizeChart(SAMPLE)).toBe('bar chart "月別の売上": 3 rows × 3 columns (月, 売上, 費用)')
    expect(summarizeChart('type: line\ndata: /files/01M6SNJ9CXB9F9BVZSQ0ZHCRTY/a.csv')).toBe('line chart: data /files/01M6SNJ9CXB9F9BVZSQ0ZHCRTY/a.csv')
  })

  it('HTML は差し込み口だけ', () => {
    expect(renderHtml(parseBody('```chart\ntype: bar\n\na,b\n1,2\n```\n').blocks)).toContain('<pre class="chart">type: bar\n\na,b\n1,2</pre>')
  })
})
