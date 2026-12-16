import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ONBOARD_PROMPT, SYNAPSTOR_INSTRUCTIONS } from '@synapstor/mcp'
import { CORE_TOOLS } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { initProject } from './commands.js'
import { AGENTS_GUIDE, AGENTS_MARKER_END, AGENTS_MARKER_START, AGENTS_SNIPPET, replaceAgentsSection } from './snippets.js'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

/**
 * 手引きの正本（AGENTS_GUIDE）と、それを写した場所・要約が食い違わないことを確かめる。
 * どれか 1 つだけ直して他を忘れると、クライアントによって違う約束を読むことになるため。
 */
describe('エージェント向け手引き', () => {
  it('80 行以内で、決めた規則（2 段階・base_rev・tldr・提案・report_status・kind の使い分け・タグ・秘密）を全部含む', () => {
    expect(AGENTS_SNIPPET.split('\n').length).toBeLessThanOrEqual(80)
    for (const word of [
      'search_index',
      'fetch_node',
      'outline_only',
      'collapse_blocks',
      'base_rev',
      'REVISION_CONFLICT',
      'tldr_unchanged_ack',
      'TLDR_STALE',
      'waiting for human review',
      'Do not resend',
      'report_status',
      'action=start',
      'action=update',
      'action=end',
      'summary',
      '`memory`',
      '`task`',
      '`scratchpad`',
      '`project`',
      '`app`',
      'namespace:value',
      'Never put secrets',
      'describe_schema',
    ]) {
      expect(AGENTS_GUIDE).toContain(word)
    }
  })

  it('手引きに出てくるツール名はどれも実在する', () => {
    const mentioned = [...AGENTS_GUIDE.matchAll(/`([a-z_]+)`/g)]
      .map((m) => m[1]!)
      .filter((name) => /_(index|node|mutation|status|schema|revisions|graph|task|attachment)$/.test(name))
    expect(mentioned.length).toBeGreaterThan(4)
    for (const name of mentioned) expect(Object.keys(CORE_TOOLS)).toContain(name)
  })

  it('skills/synapstor-agent/SKILL.md は同じ本文を持ち、frontmatter に name と description がある', () => {
    const skill = readFileSync(join(repoRoot, 'skills', 'synapstor-agent', 'SKILL.md'), 'utf8')
    expect(skill).toMatch(/^---\nname: synapstor-agent\ndescription: .{40,}\n---\n/)
    expect(skill).toContain(AGENTS_SNIPPET)
  })

  it('MCP の instructions と onboard プロンプトも同じ要点を言う', () => {
    for (const text of [SYNAPSTOR_INSTRUCTIONS, ONBOARD_PROMPT]) {
      for (const word of ['search_index', 'fetch_node', 'base_rev', 'tldr_unchanged_ack', 'collapse_blocks', 'report_status', 'memory', 'task', 'scratchpad', 'secrets']) {
        expect(text).toContain(word)
      }
    }
    expect(SYNAPSTOR_INSTRUCTIONS).toContain('AGENTS.md')
    expect(SYNAPSTOR_INSTRUCTIONS).toContain('do not resend')
  })

  it('init をやり直すと、古い文面の節だけを入れ替え、利用者が書いた部分は残す', () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-guide-'))
    try {
      const old = `# AGENTS.md\n\nmy rules\n\n${AGENTS_MARKER_START}\n## Synapstor\nold text\n${AGENTS_MARKER_END}\n\nmore rules\n`
      writeFileSync(join(dir, 'AGENTS.md'), old)
      expect(initProject({ dir, humanName: 'synaps' }).agentsMd).toBe('updated')
      const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
      expect(text).toBe(`# AGENTS.md\n\nmy rules\n\n${AGENTS_SNIPPET}\nmore rules\n`)
      expect(initProject({ dir, humanName: 'synaps' }).agentsMd).toBe('unchanged')
      expect(replaceAgentsSection('no markers')).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
