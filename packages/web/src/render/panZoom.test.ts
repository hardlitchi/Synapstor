// 図の拡大・移動の計算。DOM の要らない部分だけを node で確かめる（decisions §19: UI テストは書かない）。
import { describe, expect, it } from 'vitest'

import { clampPan, clampScale, fitView, pinchStep, suffixSvgIds, svgIntrinsicSize, wheelFactor, zoomAt, type View } from './panZoom'

/** 図の座標 c が、表示 view で画面のどこに写るか。 */
const project = (view: View, c: { x: number; y: number }) => ({ x: view.x + c.x * view.scale, y: view.y + c.y * view.scale })

describe('zoomAt', () => {
  it('指した点は拡大しても同じ画面位置に残る', () => {
    const view: View = { x: 30, y: -10, scale: 1.5 }
    const point = { x: 200, y: 120 }
    const content = { x: (point.x - view.x) / view.scale, y: (point.y - view.y) / view.scale }
    const next = zoomAt(view, point, 2)
    expect(next.scale).toBe(3)
    expect(project(next, content).x).toBeCloseTo(point.x)
    expect(project(next, content).y).toBeCloseTo(point.y)
  })

  it('上限・下限で止まり、止まったときも指した点はずれない', () => {
    const view: View = { x: 0, y: 0, scale: 6 }
    const next = zoomAt(view, { x: 100, y: 100 }, 10, { min: 0.5, max: 8 })
    expect(next.scale).toBe(8)
    expect(project(next, { x: 100 / 6, y: 100 / 6 }).x).toBeCloseTo(100)
  })
})

describe('clampScale', () => {
  it('範囲に収め、NaN は下限にする', () => {
    expect(clampScale(100, { min: 0.1, max: 8 })).toBe(8)
    expect(clampScale(0.01, { min: 0.1, max: 8 })).toBe(0.1)
    expect(clampScale(Number.NaN, { min: 0.1, max: 8 })).toBe(0.1)
  })
})

describe('fitView', () => {
  it('横長の図は幅で合わせて縦の中央に置く', () => {
    const view = fitView({ width: 2000, height: 500 }, { width: 1000, height: 800 })
    expect(view.scale).toBeCloseTo(0.5)
    expect(view.x).toBeCloseTo(0)
    expect(view.y).toBeCloseTo((800 - 250) / 2)
  })

  it('縦長の図は高さで合わせる。余白の分だけ小さくする', () => {
    const view = fitView({ width: 300, height: 1200 }, { width: 400, height: 600 }, 50)
    expect(view.scale).toBeCloseTo(500 / 1200)
  })

  it('小さな図は既定では引き伸ばさない。maxScale を上げれば広げる', () => {
    expect(fitView({ width: 100, height: 50 }, { width: 1000, height: 800 }).scale).toBe(1)
    expect(fitView({ width: 100, height: 50 }, { width: 1000, height: 800 }, 0, 3).scale).toBe(3)
  })

  it('大きさが 0 の図でも NaN にならない', () => {
    const view = fitView({ width: 0, height: 0 }, { width: 1000, height: 800 })
    expect(Number.isFinite(view.x) && Number.isFinite(view.y)).toBe(true)
  })
})

describe('pinchStep', () => {
  it('指の間が 2 倍に開くと 2 倍になり、中点の下の点は付いてくる', () => {
    const view: View = { x: 0, y: 0, scale: 1 }
    const next = pinchStep(
      view,
      [{ x: 90, y: 100 }, { x: 110, y: 100 }],
      [{ x: 100, y: 120 }, { x: 140, y: 120 }],
    )
    expect(next.scale).toBeCloseTo(2)
    // つまむ前の中点 (100,100) の下にあった図の点が、つまんだ後の中点 (120,120) に来る
    expect(project(next, { x: 100, y: 100 }).x).toBeCloseTo(120)
    expect(project(next, { x: 100, y: 100 }).y).toBeCloseTo(120)
  })

  it('2 本が同じ位置から始まっても倍率は変えない（0 割りをしない）', () => {
    const next = pinchStep({ x: 0, y: 0, scale: 1 }, [{ x: 5, y: 5 }, { x: 5, y: 5 }], [{ x: 5, y: 5 }, { x: 15, y: 5 }])
    expect(next.scale).toBe(1)
  })
})

describe('wheelFactor', () => {
  it('下へ回すと縮み、上へ回すと広がる', () => {
    expect(wheelFactor(100)).toBeLessThan(1)
    expect(wheelFactor(-100)).toBeGreaterThan(1)
  })

  it('行単位の deltaMode は px に直す。極端な値は 1 回分で抑える', () => {
    expect(wheelFactor(3, 1)).toBeCloseTo(wheelFactor(48))
    expect(wheelFactor(100000)).toBeCloseTo(wheelFactor(200))
  })
})

describe('clampPan', () => {
  it('図の端を margin px だけ枠の中に残す', () => {
    const view = clampPan({ x: -5000, y: 5000, scale: 1 }, { width: 400, height: 300 }, { width: 800, height: 600 }, 48)
    expect(view.x).toBe(48 - 400)
    expect(view.y).toBe(600 - 48)
  })

  it('枠の中なら動かさない', () => {
    const view = { x: 10, y: 20, scale: 2 }
    expect(clampPan(view, { width: 400, height: 300 }, { width: 800, height: 600 })).toEqual(view)
  })
})

describe('svgIntrinsicSize', () => {
  it('viewBox の幅・高さを読む', () => {
    expect(svgIntrinsicSize('<svg id="mermaid-1" width="100%" style="max-width: 100%" viewBox="-8 -8 412.5 230" role="graphics-document">')).toEqual({
      width: 412.5,
      height: 230,
    })
  })

  it('viewBox が無い・壊れているときは null', () => {
    expect(svgIntrinsicSize('<svg width="100"></svg>')).toBeNull()
    expect(svgIntrinsicSize('<svg viewBox="0 0 0 10"></svg>')).toBeNull()
  })
})

describe('suffixSvgIds', () => {
  it('id・style のセレクタ・マーカー参照をまとめて付け替え、桁の多い別の図には触らない', () => {
    const svg =
      '<svg id="mermaid-3"><style>#mermaid-3 .node{fill:red}</style><marker id="mermaid-3_flowchart-v2-pointEnd"/>' +
      '<path marker-end="url(#mermaid-3_flowchart-v2-pointEnd)"/><g id="mermaid-30"/></svg>'
    const out = suffixSvgIds(svg, 'mermaid-3', '-viewer')
    expect(out).toContain('id="mermaid-3-viewer"')
    expect(out).toContain('#mermaid-3-viewer .node')
    expect(out).toContain('url(#mermaid-3-viewer_flowchart-v2-pointEnd)')
    expect(out).toContain('id="mermaid-30"')
  })
})
