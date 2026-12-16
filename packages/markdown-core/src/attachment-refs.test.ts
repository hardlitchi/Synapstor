import { describe, expect, it } from 'vitest'
import { countFileReferences, removeFileReferences, replaceFileReferences } from './attachment-refs.js'

const F = '01HZY00000000000000000F0EE'
const G = '01HZY00000000000000000G0GG'
const NEW = '01J0000000000000000000NEW0'

describe('replaceFileReferences', () => {
  it('画像・リンク・参照定義・HTML・絶対 URL の宛先を新しい URL にし、ほかの文字は動かさない', () => {
    const body = [
      '# 図',
      '',
      `![zu.png](/files/${F}/zu.png "title") と ![構成図](/files/${F}/zu.png)`,
      `[ダウンロード](https://kb.example/files/${F}/zu.png?download=1#x)`,
      `[ref]: /files/${F}/zu.png`,
      `<img src="/files/${F}" alt="a">`,
      `ほかの添付 ![g](/files/${G}/g.png) は触らない`,
      '',
      '```',
      `![例](/files/${F}/zu.png)`,
      '```',
      `\`/files/${F}/x\` もコード`,
    ].join('\n')
    const result = replaceFileReferences(body, F, { url: `/files/${NEW}/v2.png`, label: { from: 'zu.png', to: 'v2.png' } })
    expect(result.changed).toBe(5)
    expect(result.remaining).toBe(2)
    expect(result.body).toBe(
      [
        '# 図',
        '',
        `![v2.png](/files/${NEW}/v2.png "title") と ![構成図](/files/${NEW}/v2.png)`,
        `[ダウンロード](/files/${NEW}/v2.png?download=1#x)`,
        `[ref]: /files/${NEW}/v2.png`,
        `<img src="/files/${NEW}/v2.png" alt="a">`,
        `ほかの添付 ![g](/files/${G}/g.png) は触らない`,
        '',
        '```',
        `![例](/files/${F}/zu.png)`,
        '```',
        `\`/files/${F}/x\` もコード`,
      ].join('\n'),
    )
  })

  it('種類が変わる置き換えでは ! を付け外しする', () => {
    const result = replaceFileReferences(`![zu.png](/files/${F}/zu.png)`, F, { url: `/files/${NEW}/a.pdf`, label: { from: 'zu.png', to: 'a.pdf' }, image: false })
    expect(result.body).toBe(`[a.pdf](/files/${NEW}/a.pdf)`)
  })

  it('id でないものは受けない（正規表現に差し込むため）', () => {
    expect(() => replaceFileReferences('x', '.*', { url: '/files/x' })).toThrow()
  })
})

describe('removeFileReferences', () => {
  it('画像だけの行は行ごと、文の中の画像は画像だけ消す', () => {
    const body = ['前', '', `![zu](/files/${F}/zu.png)`, '', `文の途中 ![zu](/files/${F}/zu.png) です`, '- ![a](/files/' + F + ')', '- 残る項目', '後'].join('\n')
    const result = removeFileReferences(body, F)
    expect(result.changed).toBe(3)
    expect(result.remaining).toBe(0)
    expect(result.body).toBe(['前', '', '', '文の途中  です', '- 残る項目', '後'].join('\n'))
  })

  it('入れ子のリンク・参照定義とその利用・HTML を消し、コードと裸の URL は残して数える', () => {
    const body = [
      `[![図](/files/${F}/a.png)](/files/${F}/a.png)`,
      `![説明][zu] と [Zu][]`,
      '',
      `[ZU]: </files/${F}/a.png> "t"`,
      `<img src='/files/${F}/a.png'>`,
      `<a href="/files/${F}">落とす</a>を見る`,
      `裸の https://kb.example/files/${F}/a.png`,
      '`/files/' + F + '/x`',
      `![g](/files/${G}/g.png)`,
    ].join('\n')
    const result = removeFileReferences(body, F)
    expect(result.body).toBe([' と ', '', 'を見る', `裸の https://kb.example/files/${F}/a.png`, '`/files/' + F + '/x`', `![g](/files/${G}/g.png)`].join('\n'))
    expect(result.remaining).toBe(2)
    expect(countFileReferences(result.body, G)).toBe(1)
  })

  it('画像だけを包んだ外へのリンクは一緒に消す', () => {
    expect(removeFileReferences(`前 [![a](/files/${F}/a.png)](https://example.com/x) 後`, F).body).toBe('前  後')
  })

  it('指していなければ何も変えない', () => {
    const body = `![g](/files/${G}/g.png)\n`
    expect(removeFileReferences(body, F)).toEqual({ body, changed: 0, remaining: 0 })
  })
})
