// 同梱のマニュアル（pages.generated.ts）がリポジトリの正本と一致していることを守る（decisions §44）。
// 正本を直したら `npm run gen:manual`（SYNAPSTOR_UPDATE_MANUAL=1 でこのテストが書き直す）。
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { renderManualPages } from './build.js'
import { MANUAL_PAGES, MANUAL_VERSION } from './pages.generated.js'

const repoRoot = new URL('../../../../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, repoRoot), 'utf8')

function generatedSource(): string {
  const pages = renderManualPages(read)
  const version = createHash('sha256').update(JSON.stringify(pages)).digest('hex').slice(0, 16)
  return [
    '// 自動生成（packages/core/src/manual/manual.test.ts）。直接直さない。正本は docs/manual・docs/guide/notation*.md・skills/synapstor-agent/SKILL.md で、',
    '// 直したら `npm run gen:manual` で作り直す。',
    "import type { ManualPage } from './build.js'",
    '',
    `export const MANUAL_VERSION = ${JSON.stringify(version)}`,
    '',
    `export const MANUAL_PAGES: readonly ManualPage[] = ${JSON.stringify(pages, null, 2)}`,
    '',
  ].join('\n')
}

describe('同梱のマニュアル', () => {
  it('pages.generated.ts は正本から作ったものと一致する', () => {
    const expected = generatedSource()
    const path = new URL('./pages.generated.ts', import.meta.url)
    if (process.env.SYNAPSTOR_UPDATE_MANUAL === '1') writeFileSync(path, expected)
    expect(readFileSync(path, 'utf8'), 'docs/manual・記法ガイド・SKILL.md を直したら npm run gen:manual').toBe(expected)
  })

  it('ページは /manual/synapstor/ の下に重ならずに並び、tldr は 200 字以内', () => {
    const paths = MANUAL_PAGES.map((page) => page.path)
    expect(new Set(paths).size).toBe(paths.length)
    for (const page of MANUAL_PAGES) {
      expect(page.path === '/manual/synapstor' || page.path.startsWith('/manual/synapstor/')).toBe(true)
      expect([...page.tldr].length).toBeLessThanOrEqual(200)
    }
    expect(MANUAL_VERSION).toMatch(/^[0-9a-f]{16}$/)
  })

  it('記法ガイド同士のリンクは KB のパスに、ほかの .md へのリンクは文字に変わる', () => {
    const style = MANUAL_PAGES.find((page) => page.path === '/manual/synapstor/notation/style')!
    expect(style.body).toContain('](/manual/synapstor/notation)')
    expect(style.body).not.toMatch(/\]\([a-z0-9._-]+\.md/)
  })
})
