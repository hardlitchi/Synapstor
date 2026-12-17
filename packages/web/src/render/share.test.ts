// 共有（書き出し・取り込み）の選びかたと名前の決めかた（docs/design/sharing.md §2・§3）。DOM の要らない部分だけ。
import { describe, expect, it } from 'vitest'

import { filenameFromDisposition } from '@/api/client'
import { commonRoot, coveredBy, defaultImportPrefix, EMPTY_SCOPE, exportFileName, exportRequestOf, exportTitle, slugSegment, toggleScope, withinDepth } from './share'

const A = '01JAAAAAAAAAAAAAAAAAAAAAAA'
const B = '01JBBBBBBBBBBBBBBBBBBBBBBB'

describe('coveredBy', () => {
  it('段そのものと、その下を含む。名前が前方一致するだけの隣は含まない', () => {
    expect(coveredBy('/a/b', ['/a'])).toBe('/a')
    expect(coveredBy('/a', ['/a'])).toBe('/a')
    expect(coveredBy('/ab', ['/a'])).toBeNull()
  })
})

describe('toggleScope', () => {
  const paths = new Map([
    [A, '/p/x'],
    [B, '/q/y'],
  ])
  const pathOf = (id: string) => paths.get(id)

  it('ノードは付け外しする', () => {
    const on = toggleScope(EMPTY_SCOPE, { kind: 'node', id: A }, pathOf)
    expect(on.ids).toEqual([A])
    expect(toggleScope(on, { kind: 'node', id: A }, pathOf).ids).toEqual([])
  })

  it('段を選ぶと、その下で個別に選んでいたノードと段を外す', () => {
    let scope = toggleScope(EMPTY_SCOPE, { kind: 'node', id: A }, pathOf)
    scope = toggleScope(scope, { kind: 'node', id: B }, pathOf)
    scope = toggleScope(scope, { kind: 'prefix', path: '/p/sub' }, pathOf)
    scope = toggleScope(scope, { kind: 'prefix', path: '/p' }, pathOf)
    expect(scope.ids).toEqual([B])
    expect(scope.prefixes).toEqual(['/p'])
  })
})

describe('exportRequestOf', () => {
  it('段が 1 つなら prefix と depth、ids は和集合としてそのまま', () => {
    const { request, expand } = exportRequestOf({ ids: [A], prefixes: ['/p'], depth: 1 }, { format: 'bundle', includeDrafts: true, exportedBy: ' たろー ' })
    expect(request).toEqual({ format: 'bundle', include_drafts: true, ids: [A], prefix: '/p', depth: 1, exported_by: 'たろー' })
    expect(expand).toEqual([])
  })

  it('段が 2 つ以上なら 1 つ目だけを prefix にし、残りは開いて足す。深さは 1 つ目にも当てる（残りは withinDepth で絞る）', () => {
    const { request, expand } = exportRequestOf({ ids: [], prefixes: ['/p', '/q'], depth: 2 }, { format: 'md', includeDrafts: false, exportedBy: '' })
    expect(request).toEqual({ format: 'md', include_drafts: false, prefix: '/p', depth: 2 })
    expect(expand).toEqual(['/q'])
  })
})

describe('withinDepth', () => {
  it('段そのものは 0、子は 1。名前が前方一致するだけの隣は含まない', () => {
    expect(withinDepth('/q', '/q', 0)).toBe(true)
    expect(withinDepth('/q/a', '/q', 0)).toBe(false)
    expect(withinDepth('/q/a', '/q', 1)).toBe(true)
    expect(withinDepth('/q/a/b', '/q', 1)).toBe(false)
    expect(withinDepth('/q/a/b', '/q', undefined)).toBe(true)
    expect(withinDepth('/qq/a', '/q', undefined)).toBe(false)
  })
})

describe('slugSegment / defaultImportPrefix', () => {
  it('かな・長音符はそのまま、英字は小文字と - に寄せる', () => {
    expect(slugSegment('たろー')).toBe('たろー')
    expect(slugSegment('Taro Yamada')).toBe('taro-yamada')
    expect(slugSegment('  ..Ｔａｒｏ!! ')).toBe('taro')
  })

  it('何も残らなければ null、既定の取り込み先は /shared に落ちる', () => {
    expect(slugSegment('!!!')).toBeNull()
    expect(defaultImportPrefix(null)).toBe('/shared')
    expect(defaultImportPrefix('!!!')).toBe('/shared')
    expect(defaultImportPrefix('Ta Ro')).toBe('/shared/ta-ro')
  })

  it('長すぎる名前は切り、末尾の - を残さない', () => {
    const slug = slugSegment(`${'a'.repeat(39)} b`)
    expect(slug).toBe('a'.repeat(39))
  })
})

describe('exportTitle / commonRoot / exportFileName', () => {
  it('1 件なら表題、複数なら共通の根と件数', () => {
    expect(exportTitle([{ path: '/a/b', title: '認証' }])).toBe('認証')
    expect(exportTitle([{ path: '/a/b', title: null }, { path: '/a/c', title: null }])).toBe('/a（2 件）')
    expect(exportTitle([{ path: '/a', title: null }, { path: '/b', title: null }])).toBe('Synapstor のナレッジ 2 件')
  })

  it('共通の根は、祖先と子が混ざっていても祖先にする', () => {
    expect(commonRoot(['/a', '/a/b'])).toBe('/a')
    expect(commonRoot(['/a/b/c', '/a/b/d'])).toBe('/a/b')
  })

  it('ファイル名から OS で使えない文字を落とし、日付を付ける', () => {
    expect(exportFileName('a/b: c?', 'html', new Date(2026, 10, 12))).toBe('a-b- c--20261112.html')
  })
})

describe('filenameFromDisposition', () => {
  it('filename* の UTF-8 を先に読む', () => {
    expect(filenameFromDisposition(`attachment; filename="a.md"; filename*=UTF-8''%E8%AA%8D%E8%A8%BC.md`)).toBe('認証.md')
    expect(filenameFromDisposition('attachment; filename="bundle.synapstor.zip"')).toBe('bundle.synapstor.zip')
    expect(filenameFromDisposition(null)).toBeNull()
  })
})
