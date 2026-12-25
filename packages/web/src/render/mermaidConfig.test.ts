import mermaid from 'mermaid'
import { beforeAll, describe, expect, it } from 'vitest'

import { SECURE_KEYS, secureKeysFor } from './mermaidConfig'

describe('secureKeysFor', () => {
  it('設定が無い・無害な設定だけなら、いつもの名前だけを止める', () => {
    expect(secureKeysFor(undefined)).toEqual(SECURE_KEYS)
    expect(secureKeysFor({ flowchart: { curve: 'linear', nodeSpacing: 20 } })).toEqual(SECURE_KEYS)
  })

  it('書体・CSS・色を含む区分は、入れ子の深さや配列によらず区分ごと止める', () => {
    expect(secureKeysFor({ sequence: { actorFontFamily: 'Impact' } })).toContain('sequence')
    expect(secureKeysFor({ sankey: { nodeColors: { A: '#f00' } } })).toContain('sankey')
    expect(secureKeysFor({ x: { list: [{ deep: { labelStyle: 'a' } }] } })).toContain('x')
    expect(secureKeysFor({ someNewFont: 'a' })).toContain('someNewFont')
  })
})

// mermaid は 13 から Node でも描ける。止める名前の効きかたは版で変わったことがあるので、本物で確かめる
describe('mermaid での効き', () => {
  beforeAll(() => {
    mermaid.initialize({ secure: [...SECURE_KEYS], securityLevel: 'strict', theme: 'base', fontFamily: 'serif', output: { cssVariables: false } })
  })
  const draw = async (code: string): Promise<string> => {
    const { config } = await mermaid.parse(code)
    return (await mermaid.render('mermaid-1', code, { config: { secure: secureKeysFor(config) } })).svg
  }
  const body = 'sequenceDiagram\n  A->>B: hi'

  it('本文から書体・配色・CSS を差し込んでも、何も書かない図と同じになる', async () => {
    const plain = await draw(body)
    const init = {
      sequence: { actorFontFamily: 'Impact', actorFontSize: 60, messageFontFamily: 'Impact' },
      theme: 'dark',
      themeCSS: '*{position:fixed}',
      themeVariables: { primaryColor: '#ff0000' },
      fontFamily: 'Impact',
      securityLevel: 'loose',
      secure: [],
    }
    expect(await draw(`%%{init: ${JSON.stringify(init)}}%%\n${body}`)).toBe(plain)
    expect(await draw(`---\nconfig:\n  sequence:\n    actorFontFamily: Impact\n    actorFontSize: 60\n---\n${body}`)).toBe(plain)
  })

  it('無害な設定は効く', async () => {
    expect(await draw(`%%{init: {"sequence": {"mirrorActors": false}}}%%\n${body}`)).not.toBe(await draw(body))
  })

  it('値は CSS 変数ではなくじかに書かれる（var() は sanitizeSvg が落とすので、図が黒くなる）', async () => {
    expect(await draw('flowchart LR\n  A --> B')).not.toContain('var(')
  })
})
