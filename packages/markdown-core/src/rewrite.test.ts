import { describe, expect, it } from 'vitest'
import { rewriteLinks } from './rewrite.js'

const A = '01HZY0000000000000000000AA'
const B = '01HZY0000000000000000000BB'
const NEW_A = '01J00000000000000000000NEW'
const F = '01HZY00000000000000000F0EE'
const NEW_F = '01J0000000000000000000F0EE'

const prefix = (path: string) => (path.startsWith('/projects/') ? `/shared/taro${path}` : null)

describe('rewriteLinks', () => {
  it('md リンク・画像・wikilink・synapstor://・/files/ を書き換え、それ以外の文字は動かさない', () => {
    const body = [
      '# 見出し',
      '',
      `詳しくは [認証](/projects/foo/auth.md#流れ) と [[projects/foo/api|API]]、[[/projects/foo/db]] を。`,
      `参照: synapstor://node/${A} と [B](synapstor://node/${B}#x)。`,
      `![図](/files/${F}/zu.png "title")`,
      '[外](https://example.com/projects/foo) と [相対](./auth.md) は触らない。',
      '',
      `[def]: /projects/foo/ref`,
      '',
    ].join('\n')
    const result = rewriteLinks(body, { node: new Map([[A, NEW_A]]), file: new Map([[F, NEW_F]]), path: prefix })
    expect(result.body).toBe(
      [
        '# 見出し',
        '',
        `詳しくは [認証](/shared/taro/projects/foo/auth.md#流れ) と [[shared/taro/projects/foo/api|API]]、[[/shared/taro/projects/foo/db]] を。`,
        `参照: synapstor://node/${NEW_A} と [B](synapstor://node/${B}#x)。`,
        `![図](/files/${NEW_F}/zu.png "title")`,
        '[外](https://example.com/projects/foo) と [相対](./auth.md) は触らない。',
        '',
        `[def]: /shared/taro/projects/foo/ref`,
        '',
      ].join('\n'),
    )
    expect(result.rewritten).toBe(6)
    // B は対応が無いので触らず、数える
    expect(result.untouched).toBe(1)
  })

  it('フェンスとコードスパンの中は書き換えない', () => {
    const body = [
      '```md',
      `[x](/projects/foo/a) synapstor://node/${A}`,
      '```',
      '',
      `\`[x](/projects/foo/a)\` と \`\`synapstor://node/${A}\`\` は例。`,
      '~~~~',
      '[[projects/foo/a]]',
      '~~~~',
      `外: [x](/projects/foo/a)`,
    ].join('\n')
    const result = rewriteLinks(body, { node: new Map([[A, NEW_A]]), path: prefix })
    expect(result.body).toBe(body.replace('外: [x](/projects/foo/a)', '外: [x](/shared/taro/projects/foo/a)'))
    expect(result.rewritten).toBe(1)
  })

  it('閉じていないフェンスは最後までコード、閉じていない ` はただの文字', () => {
    expect(rewriteLinks('```\n[x](/projects/a)\n', { path: prefix }).rewritten).toBe(0)
    expect(rewriteLinks('a ` b [x](/projects/a)', { path: prefix }).body).toBe('a ` b [x](/shared/taro/projects/a)')
  })

  it('範囲の外（呼び手が null）は untouched に数え、原文のまま', () => {
    const body = '[x](/other/a) [[other/b]] [y](/projects/c)'
    const result = rewriteLinks(body, { path: prefix })
    expect(result.body).toBe('[x](/other/a) [[other/b]] [y](/shared/taro/projects/c)')
    expect(result.untouched).toBe(2)
  })

  it('<> で囲んだ宛先と、%xx のパス', () => {
    const result = rewriteLinks('[a](</projects/foo/a b.md>) [b](/projects/%E8%AA%8D%E8%A8%BC)', { path: prefix })
    expect(result.body).toBe('[a](</shared/taro/projects/foo/a b.md>) [b](/shared/taro/projects/認証)')
  })

  it('対応表が空なら何もしない（原文と同一）', () => {
    const body = `[x](/a) [[b]] synapstor://node/${A}\n`
    expect(rewriteLinks(body, {})).toEqual({ body, rewritten: 0, untouched: 0 })
  })

  it('細工された 1 行（閉じの無い [[ や ](< の繰り返し）でも長さに比例する時間で終わる', () => {
    const map = { path: () => null, node: () => null, file: () => null }
    for (const unit of ['[[', '[[a', '[[a|', '](<', '[x](<', '[a]:']) {
      const body = unit.repeat(40_000)
      const started = Date.now()
      expect(rewriteLinks(body, map).body).toBe(body)
      // 2 乗だった頃は 1 単位あたり数十秒かかった。CI の遅いマシンでも十分な余裕を見る
      expect(Date.now() - started).toBeLessThan(1500)
    }
    // 打ち切っても、ふつうの wikilink と <…> の宛先は書き換える
    expect(rewriteLinks('[[projects/a]] [x](</projects/a>)\n', { path: prefix }).body).toBe('[[shared/taro/projects/a]] [x](</shared/taro/projects/a>)\n')
  })
})

describe('rewriteLinks の relative（人の移動、decisions §31）', () => {
  it('相対の宛先だけを呼び手に渡し、スキーム付き・#だけ・// 始まり・コードの中は渡さない', () => {
    const seen: string[] = []
    const body = '[a](./x) [b](../y.md#h) [c](https://e.x) [d](#top) [e](//host/p) [f](/abs) `[g](./code)`\n[r]: ./def\n'
    const result = rewriteLinks(body, {
      relative: (dest) => {
        seen.push(dest)
        return dest === './x' ? '../z/x' : dest
      },
    })
    expect(seen).toEqual(['./x', '../y.md#h', './def'])
    expect(result.body).toBe(body.replace('[a](./x)', '[a](../z/x)'))
    expect(result.rewritten).toBe(1)
  })

  it('relative を渡さなければ、相対のリンクは今までどおり触らない', () => {
    const body = '[a](./x)'
    expect(rewriteLinks(body, { path: () => '/q' }).body).toBe(body)
  })
})
