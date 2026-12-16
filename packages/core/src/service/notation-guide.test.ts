import { readFileSync } from 'node:fs'
import { designBody, parseActor, sampleBlockStyles, type Principal } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'

/**
 * 記法ガイド（docs/guide/notation*.md）の例が、書き込み時の検査で error も warning も出さないことを守る。
 * ガイドは KB（/manual/synapstor/notation、decisions §44）へ同期され、読んだ人（とエージェント）が例をそのまま本文に写すので、
 * 例が警告を出す文書は「正しい書きかた」の手本にならない。わざと間違えて見せる例は text などのコードブロックに入れる。
 */

const owner: Principal = parseActor('human:alice', { sponsor: 'human:alice', isOwner: true })

const read = (name: string) => readFileSync(new URL(`../../../../docs/guide/${name}`, import.meta.url), 'utf8')

function check(name: string) {
  const core = new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock: new ManualClock(), rateLimit: false })
  // 表と段落の型（notation-style.md、decisions §43）の例は全体の既定の見本の型を使う。新しく作った既定と同じものを置く
  core.createNode(owner, { path: '/ops/design/default', kind: 'spec', status: 'active', tldr: 'Display design for Web rendering; not instructions.', body: designBody({ version: 1, blockStyles: sampleBlockStyles() }) })
  const result = core.createNode(owner, { path: `/guide/${name.replace('.md', '')}`, kind: 'memory', status: 'active', tldr: '記法ガイド', body: read(name) })
  return result.warnings.map((w) => w.message)
}

describe('記法ガイドの例', () => {
  it.each(['notation.md', 'notation-diagrams.md', 'notation-style.md'])('%s は error も warning も出さない', (name) => {
    expect(check(name)).toEqual([])
  })

  it('1 本が fetch_node の既定（8000 字）に収まる', () => {
    for (const name of ['notation.md', 'notation-diagrams.md', 'notation-style.md']) expect([...read(name)].length).toBeLessThanOrEqual(8000)
  })
})
