import { describe, expect, it } from 'vitest'

import { buildCombinedMarkdown, shiftHeadings, splitLeadingH1 } from './shareMarkdown'

describe('shiftHeadings', () => {
  it('ATX 見出しを下げ、6 段で止める。フェンスの中は触らない', () => {
    expect(shiftHeadings('# a\n## b\n##### c\n```\n# code\n```\n#nospace\n', 2)).toBe('### a\n#### b\n###### c\n```\n# code\n```\n#nospace\n')
  })
})

describe('splitLeadingH1', () => {
  it('先頭の # 見出しを外す。無ければそのまま', () => {
    expect(splitLeadingH1('\n# 表題\n\n本文\n')).toEqual({ heading: '表題', body: '\n本文\n' })
    expect(splitLeadingH1('本文\n# 後ろ\n')).toEqual({ heading: null, body: '本文\n# 後ろ\n' })
  })
})

describe('buildCombinedMarkdown', () => {
  it('ノードを見出しでつなぎ、添付が入らないこと・取り込むと 1 ノードになることを書く。id と rev は入れない', () => {
    const md = buildCombinedMarkdown({
      title: '/projects/foo（2 件）',
      exportedBy: 'たろう',
      exportedAt: new Date(2026, 10, 12, 9, 5),
      sections: [
        { path: '/projects/foo/a', title: null, tldr: 'A の要約', body: '# A\n\n## 節\n\n本文 A\n' },
        { path: '/projects/foo/b', title: 'B', tldr: 'B の要約', body: '本文 B\n' },
      ],
    })
    expect(md).toContain('# /projects/foo（2 件）\n')
    expect(md).toContain('たろう、2026-11-12 09:05')
    expect(md).toContain('添付（画像・ファイル）は入っていません。取り込むと 1 つのノードになります。')
    expect(md).toContain('## A\n\n`/projects/foo/a` — A の要約\n\n#### 節\n\n本文 A\n')
    expect(md).toContain('## B\n\n`/projects/foo/b` — B の要約\n\n本文 B\n')
    expect(md).not.toMatch(/^id:/m)
    expect(md).not.toMatch(/^rev:/m)
    expect(md.endsWith('本文 B\n')).toBe(true)
  })
})
