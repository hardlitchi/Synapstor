// front matter の切り分けと書き戻し。vellum frontend/tests/test_frontmatter.ts の確認をここに移した
// （vellum は title / tags / owner を決まったフィールドに読み分けていたが、ここでは汎用の値として読む）。
import { describe, expect, it } from 'vitest'
import { joinFrontmatter, serializeFrontmatter, splitFrontmatter } from './frontmatter.js'
import { isRoundTripSafe, parse, serializeDocument } from './index.js'

const vellumSample = `---
title: Vault Knowledge Architecture
tags:
  - README
  - meta
  - documentation
owner: hardlitchi
date: 2026/08/04
link: https://github.com/example/notes
authors:
  - Alice
  - Bob
summary: "人間とAIエージェントが協調して利用する高度なハイブリッドナレッジベース (PARA x Zettelkasten x MOC) の公式構成ガイド"
---

## 本文の見出し

本文のテキストです。
`

describe('front matter（vellum test_frontmatter.ts から）', () => {
  it('YAML を汎用の値として読み、未知のキーも残す', () => {
    const { frontmatter, body } = splitFrontmatter(vellumSample)
    expect(frontmatter?.data).toMatchObject({
      title: 'Vault Knowledge Architecture',
      tags: ['README', 'meta', 'documentation'],
      owner: 'hardlitchi',
      date: '2026/08/04',
      link: 'https://github.com/example/notes',
      authors: ['Alice', 'Bob'],
    })
    expect(body.startsWith('\n## 本文の見出し')).toBe(true)
  })

  it('往復しても 1 バイトも変わらない（コメント・空白・引用符も）', () => {
    expect(isRoundTripSafe(vellumSample)).toBe(true)
    expect(isRoundTripSafe('---\n# comment\ntitle:   "x"   \n---\nbody\n')).toBe(true)
  })

  it('日付は文字列のまま（YAML 1.2 の core スキーマ）', () => {
    expect(splitFrontmatter('---\ndate: 2026-08-06\n---\n').frontmatter?.data.date).toBe('2026-08-06')
  })
})

describe('front matter とみなさないもの', () => {
  it('YAML のマッピングでない（本文が水平線で始まるだけ）', () => {
    const md = '---\n# 見出し\n---\n本文\n'
    expect(splitFrontmatter(md).frontmatter).toBeNull()
    expect(parse(md).blocks.map((b) => b.type)).toEqual(['hr', 'h', 'hr', 'p'])
  })

  it('閉じが無い・YAML が壊れている・キーが重複している', () => {
    expect(splitFrontmatter('---\ntitle: x\n').frontmatter).toBeNull()
    expect(splitFrontmatter('---\ntitle: [x\n---\n').frontmatter).toBeNull()
    expect(splitFrontmatter('---\na: 1\na: 2\n---\n').frontmatter).toBeNull()
  })

  it('空の front matter は空のオブジェクト', () => {
    expect(splitFrontmatter('---\n---\nbody').frontmatter?.data).toEqual({})
  })
})

describe('書き戻し', () => {
  it('値を変えたら keyOrder の順 → 残りは元の順で書き直す', () => {
    const p = parse('---\nzeta: 1\ntitle: 題\nkind: spec\n---\n本文\n')
    p.frontmatter!.data.status = 'draft'
    const out = serializeDocument(p, { keyOrder: ['kind', 'title', 'status'] })
    expect(out).toBe('---\nkind: spec\ntitle: 題\nstatus: draft\nzeta: 1\n---\n本文\n')
  })

  it('値が同じでもキー順の指定と違えば並べ直す。同じなら原文のまま', () => {
    const md = '---\ntitle: 題  # 原文のコメント\nkind: spec\n---\nx\n'
    const p = parse(md)
    expect(serializeDocument(p)).toBe(md)
    expect(serializeDocument(p, { keyOrder: ['title', 'kind'] })).toBe(md)
    expect(serializeDocument(p, { keyOrder: ['kind'] })).toBe('---\nkind: spec\ntitle: 題\n---\nx\n')
  })

  it('serializeFrontmatter は長い文字列を折り返さず、キーが無ければ空文字', () => {
    const long = 'あ'.repeat(200)
    expect(serializeFrontmatter({ summary: long })).toBe(`---\nsummary: ${long}\n---\n`)
    expect(serializeFrontmatter({})).toBe('')
    expect(joinFrontmatter(null, 'body')).toBe('body')
  })
})
