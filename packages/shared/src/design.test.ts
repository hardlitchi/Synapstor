import { describe, expect, it } from 'vitest'
import {
  blockStyleVars,
  BLOCK_STYLE_CSS_VARS,
  checkDesignContrast,
  DESIGN_BLOCK_STYLES_MAX,
  findBlockStyle,
  sampleBlockStyles,
  contrastRatio,
  designBody,
  designNameFromPath,
  designNameFromTags,
  designToCssVars,
  DESIGN_CSS_VARS,
  DESIGN_JSON_MAX_BYTES,
  extractDesignJson,
  mergeDesigns,
  parseDesign,
  parseDesignFile,
  toDesignFile,
  validateDesignBody,
  type Design,
} from './design.js'

const full: Design = {
  version: 1,
  body: { font: 'mincho', size: 17, leading: 1.9, color: '#222222', paper: '#ffffff' },
  heading: { font: 'gothic', color: '#1a2b3c' },
  table: { headBg: '#1f3a5f', headColor: '#ffffff', stripe: '#f3f6fa', rule: '#cccccc', padding: 'roomy' },
  link: { color: '#0b5394' },
}

describe('parseDesign', () => {
  it('全項目を受け、群も項目も省略できる', () => {
    expect(parseDesign(full)).toEqual({ ok: true, design: full })
    expect(parseDesign({ version: 1 }).ok).toBe(true)
    expect(parseDesign({ version: 1, table: {} }).ok).toBe(true)
  })

  it('version は 1 だけ', () => {
    expect(parseDesign({}).ok).toBe(false)
    expect(parseDesign({ version: 2 }).ok).toBe(false)
  })

  it('範囲の外の数値を断る', () => {
    for (const body of [{ size: 12 }, { size: 23 }, { size: 16.5 }, { leading: 1.2 }, { leading: 2.5 }, { size: Number.NaN }]) {
      expect(parseDesign({ version: 1, body }).ok, JSON.stringify(body)).toBe(false)
    }
    expect(parseDesign({ version: 1, body: { size: 13, leading: 2.4 } }).ok).toBe(true)
  })

  it('strict: 未知の項目を群の中でも外でも断り、どこが悪いかを返す', () => {
    const top = parseDesign({ version: 1, css: 'body{}' })
    expect(top.ok).toBe(false)
    const inner = parseDesign({ version: 1, body: { fontFamily: 'Comic Sans' } })
    expect(inner.ok).toBe(false)
    if (!inner.ok) expect(inner.errors.join('\n')).toContain('body')
  })

  it('色は #rrggbb だけ（名前色・短縮・rgb()・var() を断る）', () => {
    for (const color of ['red', '#fff', '#12345g', 'rgb(0,0,0)', 'var(--x)', '#1234567', ' #123456']) {
      expect(parseDesign({ version: 1, body: { color } }).ok, color).toBe(false)
    }
  })

  it('CSS を差し込む文字列を断る', () => {
    const attacks = ['url(https://evil.example/x.png)', '#000000;background:url(x)', '</style><script>alert(1)</script>', '@import "x.css"', 'expression(alert(1))', '#000000} .x{position:fixed']
    for (const value of attacks) {
      expect(parseDesign({ version: 1, body: { color: value } }).ok, value).toBe(false)
      expect(parseDesign({ version: 1, table: { stripe: value } }).ok, value).toBe(false)
      expect(parseDesign({ version: 1, body: { font: value } }).ok, value).toBe(false)
      expect(parseDesign({ version: 1, table: { padding: value } }).ok, value).toBe(false)
    }
  })

  it('縞は none を許す', () => {
    expect(parseDesign({ version: 1, table: { stripe: 'none' } }).ok).toBe(true)
  })
})

describe('名前', () => {
  it('パスは /ops/design/ の直下だけ', () => {
    expect(designNameFromPath('/ops/design/default')).toBe('default')
    expect(designNameFromPath('/ops/design/report-2026')).toBe('report-2026')
    expect(designNameFromPath('/ops/design/a/b')).toBeNull()
    expect(designNameFromPath('/ops/design')).toBeNull()
    expect(designNameFromPath('/ops/design/')).toBeNull()
    expect(designNameFromPath('/ops/designs/x')).toBeNull()
    expect(designNameFromPath('/ops/design/-x')).toBeNull()
    expect(designNameFromPath('/ops/design/Report')).toBeNull()
    expect(designNameFromPath(`/ops/design/${'a'.repeat(41)}`)).toBeNull()
  })

  it('タグは design: の最初の 1 つだけを名前規則で読む', () => {
    expect(designNameFromTags(['memo', 'design:report', 'design:other'])).toBe('report')
    expect(designNameFromTags(['design:../x', 'design:report'])).toBeNull()
    expect(designNameFromTags(['design:ｒｅｐｏｒｔ'])).toBeNull()
    expect(designNameFromTags(['design:a.b'])).toBeNull()
    expect(designNameFromTags(['designer:x'])).toBeNull()
    expect(designNameFromTags([])).toBeNull()
  })
})

describe('extractDesignJson', () => {
  it('フェンスを 1 つだけ取り出す', () => {
    const body = `# 報告書の見た目\n\n説明\n\n\`\`\`synapstor-design\n{"version":1}\n\`\`\`\n`
    expect(extractDesignJson(body)).toEqual({ ok: true, json: '{"version":1}' })
    expect(extractDesignJson('~~~~ synapstor-design\n{}\n~~~~').ok).toBe(true)
  })

  it('0 個・2 個以上・閉じていないものは誤り', () => {
    expect(extractDesignJson('no fence').ok).toBe(false)
    expect(extractDesignJson('```json\n{}\n```').ok).toBe(false)
    expect(extractDesignJson('```synapstor-design\n{}\n```\n```synapstor-design\n{}\n```').ok).toBe(false)
    expect(extractDesignJson('```synapstor-design\n{}\n').ok).toBe(false)
  })

  it('他のフェンスの中の例は数えない', () => {
    const body = '````markdown\n```synapstor-design\n{"version":2}\n```\n````\n\n```synapstor-design\n{"version":1}\n```'
    expect(extractDesignJson(body)).toEqual({ ok: true, json: '{"version":1}' })
  })
})

describe('コントラスト', () => {
  it('白と黒は 21:1、同じ色は 1:1', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5)
    expect(contrastRatio('#777777', '#777777')).toBe(1)
  })

  it('既定の色だけなら error も warning も無い', () => {
    expect(checkDesignContrast({ version: 1 })).toEqual({ errors: [], warnings: [] })
  })

  it('3:1 未満は error、4.5:1 未満は warning', () => {
    const low = checkDesignContrast({ version: 1, body: { color: '#cccccc', paper: '#ffffff' } })
    expect(low.errors.some((e) => e.startsWith('body.color on body.paper'))).toBe(true)
    // #888888 / 白 ≈ 3.5:1
    const mid = checkDesignContrast({ version: 1, link: { color: '#888888' } })
    expect(mid.errors).toEqual([])
    expect(mid.warnings.some((w) => w.startsWith('link.color'))).toBe(true)
  })

  it('未指定の色は本文・紙の色で補う（見出し行の背景だけ暗くすると、本文の色の文字と組む）', () => {
    const r = checkDesignContrast({ version: 1, table: { headBg: '#222222' } })
    expect(r.errors.some((e) => e.startsWith('table.headColor on table.headBg'))).toBe(true)
    expect(checkDesignContrast({ version: 1, table: { headBg: '#222222', headColor: '#ffffff' } }).errors).toEqual([])
  })

  it('縞の地も本文の文字と組む', () => {
    expect(checkDesignContrast({ version: 1, table: { stripe: '#333333' } }).errors.length).toBeGreaterThan(0)
    expect(checkDesignContrast({ version: 1, table: { stripe: 'none' } }).errors).toEqual([])
  })
})

describe('designToCssVars', () => {
  const SAFE_VALUE = /^(#[0-9a-fA-F]{6}|\d+(\.\d+)?(px)?|transparent|var\(--[a-z0-9-]+\)( var\(--[a-z0-9-]+\))?)$/

  it('全項目でも、出るキーは固定の集合だけで値は安全な形だけ', () => {
    const vars = designToCssVars(full)
    expect(Object.keys(vars).sort()).toEqual([...DESIGN_CSS_VARS].sort())
    for (const [key, value] of Object.entries(vars)) expect(value, key).toMatch(SAFE_VALUE)
    expect(vars['--design-body-size']).toBe('17px')
    expect(vars['--design-body-font']).toBe('var(--font-display)')
    expect(vars['--design-heading-font']).toBe('var(--font-ui)')
    expect(vars['--design-table-cell-padding']).toBe('var(--space-3) var(--space-4)')
  })

  it('指定の無い項目は出さない（tokens.css の既定が効く）', () => {
    expect(designToCssVars({ version: 1 })).toEqual({})
    expect(designToCssVars({ version: 1, table: { rule: '#cccccc' } })).toEqual({ '--design-table-rule': '#cccccc' })
  })

  it('本文の色だけ変えると、見出し・リンク・見出し行の文字も従う', () => {
    const vars = designToCssVars({ version: 1, body: { color: '#112233' } })
    expect(vars).toEqual({
      '--design-body-color': '#112233',
      '--design-heading-color': '#112233',
      '--design-link-color': '#112233',
      '--design-table-head-color': '#112233',
    })
  })

  it('見出しの書体 body は本文の書体に従い、縞 none は transparent', () => {
    expect(designToCssVars({ version: 1, body: { font: 'gothic' }, heading: { font: 'body' } })['--design-heading-font']).toBe('var(--font-ui)')
    expect(designToCssVars({ version: 1, heading: { font: 'body' } })['--design-heading-font']).toBe('var(--font-body)')
    expect(designToCssVars({ version: 1, table: { stripe: 'none' } })['--design-table-stripe']).toBe('transparent')
  })

  it('検査に通らない入力（型を偽った値を含む）は空にする', () => {
    expect(designToCssVars({ version: 1, body: { color: 'red;background:url(x)' } })).toEqual({})
    expect(designToCssVars({ version: 1, extra: 1 })).toEqual({})
    expect(designToCssVars(null)).toEqual({})
    expect(designToCssVars('{"version":1}')).toEqual({})
  })
})

describe('mergeDesigns', () => {
  it('項目ごとに上書きし、上書き側に無い項目は残す', () => {
    const base: Design = { version: 1, body: { size: 16, color: '#111111' }, link: { color: '#0000aa' } }
    const over: Design = { version: 1, body: { color: '#222222' }, table: { padding: 'compact' } }
    expect(mergeDesigns(base, over)).toEqual({ version: 1, body: { size: 16, color: '#222222' }, table: { padding: 'compact' }, link: { color: '#0000aa' } })
    expect(mergeDesigns({ version: 1 }, { version: 1 })).toEqual({ version: 1 })
  })
})

describe('validateDesignBody', () => {
  it('雛形の本文は通り、warning を返す', () => {
    const r = validateDesignBody(designBody({ version: 1, link: { color: '#888888' } }))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.warnings.length).toBe(1)
  })

  it('JSON の誤り・スキーマの誤り・コントラスト・大きさを断る', () => {
    expect(validateDesignBody('```synapstor-design\n{version:1}\n```').ok).toBe(false)
    expect(validateDesignBody(designBody({ version: 1, body: { size: 40 } } as unknown as Design)).ok).toBe(false)
    expect(validateDesignBody(designBody({ version: 1, body: { color: '#fefefe' } })).ok).toBe(false)
    const big = `\`\`\`synapstor-design\n{"version":1${' '.repeat(DESIGN_JSON_MAX_BYTES)}}\n\`\`\``
    const r = validateDesignBody(big)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0]).toContain('exceeds')
  })
})

describe('書き出しファイル', () => {
  it('往復する（オブジェクトでも文字列でも）', () => {
    const file = toDesignFile('report', full, '報告書')
    expect(parseDesignFile(file)).toEqual({ ok: true, file })
    expect(parseDesignFile(JSON.stringify(file))).toEqual({ ok: true, file })
    const noTitle = toDesignFile('plain', { version: 1 })
    expect(noTitle).toEqual({ format: 'synapstor-design', version: 1, name: 'plain', design: { version: 1 } })
    expect(parseDesignFile(noTitle).ok).toBe(true)
  })

  it('形式・名前・未知の項目・大きさ・JSON の誤りを断る', () => {
    const file = toDesignFile('report', full)
    expect(parseDesignFile({ ...file, format: 'other' }).ok).toBe(false)
    expect(parseDesignFile({ ...file, name: '../x' }).ok).toBe(false)
    expect(parseDesignFile({ ...file, extra: true }).ok).toBe(false)
    expect(parseDesignFile({ ...file, design: { ...full, body: { ...full.body, css: 'x' } } }).ok).toBe(false)
    expect(parseDesignFile('{').ok).toBe(false)
    expect(parseDesignFile(' '.repeat(DESIGN_JSON_MAX_BYTES + 1)).ok).toBe(false)
  })
})

describe('blockStyles（表と段落の型、decisions §43）', () => {
  const withStyles = (blockStyles: unknown): unknown => ({ version: 1, blockStyles })

  it('見本の 6 型はそのまま保存でき、コントラストも通る', () => {
    const design: Design = { version: 1, blockStyles: sampleBlockStyles() }
    expect(parseDesign(design)).toEqual({ ok: true, design })
    expect(Object.keys(design.blockStyles!)).toHaveLength(6)
    expect(checkDesignContrast(design)).toEqual({ errors: [], warnings: [] })
    expect(validateDesignBody(designBody(design)).ok).toBe(true)
  })

  it('段落の型は bg と color だけ（罫は持てない）。表の型は地と文字・見出しの地と文字を対で持つ', () => {
    expect(parseDesign(withStyles({ n: { label: '注', kind: 'paragraph', bg: '#ffffff', color: '#000000', rule: '#b68235' } })).ok).toBe(false)
    expect(parseDesign(withStyles({ n: { label: '注', kind: 'paragraph', bg: '#ffffff' } })).ok).toBe(false)
    expect(parseDesign(withStyles({ t: { label: '表', kind: 'table', bg: '#ffffff' } })).ok).toBe(false)
    expect(parseDesign(withStyles({ t: { label: '表', kind: 'table', headColor: '#ffffff' } })).ok).toBe(false)
    expect(parseDesign(withStyles({ t: { label: '表', kind: 'table', rule: '#cccccc' } })).ok).toBe(true)
  })

  it('名前・表示名・種類・数を検査する', () => {
    expect(parseDesign(withStyles({ Report: { label: 'a', kind: 'table' } })).ok).toBe(false)
    expect(parseDesign(withStyles({ a: { label: '', kind: 'table' } })).ok).toBe(false)
    expect(parseDesign(withStyles({ a: { label: 'x'.repeat(41), kind: 'table' } })).ok).toBe(false)
    expect(parseDesign(withStyles({ a: { label: 'a', kind: 'list' } })).ok).toBe(false)
    const many = Object.fromEntries(Array.from({ length: DESIGN_BLOCK_STYLES_MAX + 1 }, (_, i) => [`s${i}`, { label: `型${i}`, kind: 'table' }]))
    expect(parseDesign(withStyles(many)).ok).toBe(false)
    delete many.s0
    expect(parseDesign(withStyles(many)).ok).toBe(true)
  })

  it('コントラスト: 地×文字・見出しの地×文字・縞×文字を型ごとに見る', () => {
    const bad = checkDesignContrast({ version: 1, blockStyles: { p: { label: 'p', kind: 'paragraph', bg: '#ffffff', color: '#eeeeee' } } })
    expect(bad.errors[0]).toMatch(/^blockStyles\.p\.color on blockStyles\.p\.bg: contrast/)
    const head = checkDesignContrast({ version: 1, blockStyles: { t: { label: 't', kind: 'table', headBg: '#777777', headColor: '#888888' } } })
    expect(head.errors[0]).toMatch(/^blockStyles\.t\.headColor on blockStyles\.t\.headBg/)
    const stripe = checkDesignContrast({ version: 1, blockStyles: { t: { label: 't', kind: 'table', stripe: '#333333' } } })
    expect(stripe.errors[0]).toMatch(/^blockStyles\.t\.color on blockStyles\.t\.stripe/)
    expect(validateDesignBody(designBody({ version: 1, blockStyles: { p: { label: 'p', kind: 'paragraph', bg: '#ffffff', color: '#eeeeee' } } })).ok).toBe(false)
  })

  it('mergeDesigns は型を名前ごとに丸ごと上書きする（項目を混ぜない）', () => {
    const base: Design = { version: 1, blockStyles: { r: { label: '基', kind: 'table', headBg: '#1f3a5f', headColor: '#ffffff', rule: '#cccccc' }, q: { label: 'q', kind: 'paragraph', bg: '#ececec', color: '#333333' } } }
    const over: Design = { version: 1, blockStyles: { r: { label: '上', kind: 'table', stripe: '#eef3f8' } } }
    const merged = mergeDesigns(base, over)
    expect(merged.blockStyles).toEqual({ r: { label: '上', kind: 'table', stripe: '#eef3f8' }, q: base.blockStyles!.q })
    expect(mergeDesigns({ version: 1 }, { version: 1 }).blockStyles).toBeUndefined()
  })

  it('重ねた結果が 12 を超えても、ページの変数も型の変数も消えない', () => {
    const make = (prefix: string) => Object.fromEntries(Array.from({ length: DESIGN_BLOCK_STYLES_MAX }, (_, i) => [`${prefix}${i}`, { label: 'x', kind: 'table' as const, rule: '#cccccc' }]))
    const merged = mergeDesigns({ version: 1, body: { color: '#222222' }, blockStyles: make('a') }, { version: 1, blockStyles: make('b') })
    expect(designToCssVars(merged)['--design-body-color']).toBe('#222222')
    expect(blockStyleVars(merged, 'table', 'b3')).toEqual({ '--design-table-rule': '#cccccc' })
  })

  it('型は自分の項目だけで引く（constructor・__proto__・hasOwnProperty・toString を通さない）', () => {
    const design: Design = { version: 1, blockStyles: sampleBlockStyles() }
    for (const name of ['constructor', 'hasownproperty', 'tostring', '__proto__', 'valueof', 'prototype']) {
      expect(findBlockStyle(design, 'table', name)).toBeNull()
      expect(blockStyleVars(design, 'table', name)).toBeNull()
      expect(blockStyleVars(design, 'paragraph', name)).toBeNull()
    }
    // constructor という名前の型を本当に作ったときは、それだけを引く
    // オブジェクトの字面に constructor を書くと TypeScript が Object の constructor と混同するので、組み立てて作る
    const own: Design = { version: 1, blockStyles: Object.fromEntries([['constructor', { label: 'c', kind: 'paragraph' as const, bg: '#ffffff', color: '#000000' }]]) }
    expect(parseDesign(own).ok).toBe(true)
    expect(blockStyleVars(own, 'paragraph', 'constructor')).toMatchObject({ '--design-block-bg': '#ffffff' })
  })

  it('種類が違う・名前の形が違う・デザインが壊れているときは null', () => {
    const design: Design = { version: 1, blockStyles: sampleBlockStyles() }
    expect(blockStyleVars(design, 'paragraph', 'report')).toBeNull()
    expect(blockStyleVars(design, 'table', 'caution')).toBeNull()
    expect(blockStyleVars(design, 'table', 'Report')).toBeNull()
    expect(blockStyleVars({ version: 1, blockStyles: { a: { label: 'a', kind: 'table', rule: 'red' } } }, 'table', 'a')).toBeNull()
  })

  it('表の型: 地を付けると見出し行と縞も型の中で決め、ページの見出し・縞を重ねない', () => {
    const design: Design = { version: 1, table: { headBg: '#eeeeee', headColor: '#000000', stripe: '#f0f0f0' }, blockStyles: { navy: { label: '紺', kind: 'table', bg: '#1f3a5f', color: '#ffffff' } } }
    expect(blockStyleVars(design, 'table', 'navy')).toEqual({
      '--design-block-bg': '#1f3a5f',
      '--design-block-color': '#ffffff',
      '--design-link-color': '#ffffff',
      '--design-table-head-bg': 'transparent',
      '--design-table-head-color': '#ffffff',
      '--design-table-stripe': '#1f3a5f',
    })
  })

  it('縞は描く時点の文字色と 3:1 未満なら捨てる。スライドではセルの余白を出さない', () => {
    const design: Design = { version: 1, body: { color: '#888888' }, blockStyles: { s: { label: 's', kind: 'table', stripe: '#aaaaaa', padding: 'roomy' } } }
    const vars = blockStyleVars(design, 'table', 's')!
    expect(vars['--design-table-stripe']).toBe('transparent')
    expect(vars['--design-table-cell-padding']).toBe('var(--space-3) var(--space-4)')
    expect(blockStyleVars(design, 'table', 's', { slide: true })!['--design-table-cell-padding']).toBeUndefined()
  })

  it('段落の型: リンクの色が地と 3:1 未満のときだけ型の文字色に寄せる', () => {
    const light: Design = { version: 1, blockStyles: { q: { label: 'q', kind: 'paragraph', bg: '#ececec', color: '#3f3f3f' } } }
    expect(blockStyleVars(light, 'paragraph', 'q')).toEqual({ '--design-block-bg': '#ececec', '--design-block-color': '#3f3f3f', '--design-block-padding': 'var(--space-3) var(--space-4)' })
    const dark: Design = { version: 1, link: { color: '#1f3a5f' }, blockStyles: { d: { label: 'd', kind: 'paragraph', bg: '#1f3a5f', color: '#ffffff' } } }
    expect(blockStyleVars(dark, 'paragraph', 'd')!['--design-link-color']).toBe('#ffffff')
  })

  it('乱数の型でも、出る変数は対応表のものだけ、値は決めた形だけ', () => {
    const SAFE = /^(?:#[0-9a-fA-F]{6}|transparent|var\(--space-[1-4]\)(?: var\(--space-[1-4]\))?)$/
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!
    const hex = () => `#${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0')}`
    const junk = ['red', 'url(x)', '#fff;x', 'var(--x)', '</style>', 1, null]
    for (let i = 0; i < 500; i++) {
      const value = () => (Math.random() < 0.2 ? pick(junk) : Math.random() < 0.5 ? undefined : hex())
      const style: Record<string, unknown> = { label: 'x', kind: pick(['table', 'paragraph']), bg: value(), color: value(), headBg: value(), headColor: value(), stripe: Math.random() < 0.2 ? 'none' : value(), rule: value(), padding: pick([undefined, 'compact', 'normal', 'roomy', 'huge']) }
      for (const key of Object.keys(style)) if (style[key] === undefined) delete style[key]
      const vars = blockStyleVars({ version: 1, blockStyles: { r: style } }, style.kind as 'table', 'r') ?? {}
      for (const [key, v] of Object.entries(vars)) {
        expect((BLOCK_STYLE_CSS_VARS as readonly string[]).includes(key)).toBe(true)
        expect(v).toMatch(SAFE)
      }
    }
  })
})
