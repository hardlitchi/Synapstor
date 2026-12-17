// `synapstor brief`（decisions §53）: serve の /api/brief を読み、report_status start と同じ text を出す。
// --project を省くとカレントの git の remote を使い、当たらなければ規約だけで読み直す。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseActor } from '@synapstor/shared'
import { startServer } from '@synapstor/server'
import { afterEach, describe, expect, it } from 'vitest'

import { BriefProjectNotFound, fetchBrief, projectFromRemote } from './brief.js'
import { createToken, initProject } from './commands.js'
import { runCli } from './main.js'
import { loadProjectConfig, withCore } from './project.js'

const dirs: string[] = []
const savedEnv = { url: process.env.SYNAPSTOR_URL, token: process.env.SYNAPSTOR_TOKEN }
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
  if (savedEnv.url === undefined) delete process.env.SYNAPSTOR_URL
  else process.env.SYNAPSTOR_URL = savedEnv.url
  if (savedEnv.token === undefined) delete process.env.SYNAPSTOR_TOKEN
  else process.env.SYNAPSTOR_TOKEN = savedEnv.token
})

describe('synapstor brief', () => {
  it('規約の起動カードと project の現況を出し、--rules-rev が同じならカードを省く。当たらない project は見分けて投げる', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-cli-brief-'))
    dirs.push(dir)
    initProject({ dir, humanName: 'synaps', port: 0, tokenFile: join(dir, '.human-token') })
    const config = loadProjectConfig(join(dir, 'synapstor.config.json'))
    const rulesRev = withCore(config, (core) => {
      const owner = parseActor('human:synaps')
      core.createNode(owner, { path: '/projects/alpha', kind: 'project', tldr: 'アルファ', status: 'active', body: '# a\n\n## 現況\n- 実装中' })
      return core.createNode(owner, { path: '/ops/agent-protocol', kind: 'spec', tldr: '規約', status: 'active', body: '<!-- brief:start -->\n1. 書く前に検索する。\n<!-- brief:end -->' }).node.rev
    })
    const { token } = createToken(config, { actor: 'agent:claude-code' })
    const running = await startServer({ ...config, port: 0, webDistDir: null, rulesRef: '/ops/agent-protocol', log: () => undefined })
    try {
      process.env.SYNAPSTOR_URL = running.url
      process.env.SYNAPSTOR_TOKEN = token
      const out: string[] = []
      const err: string[] = []
      const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) }
      expect(await runCli(['brief', '--project', '/projects/alpha'], io)).toBe(0)
      const text = out.join('\n')
      expect(text.startsWith('--- briefing ---')).toBe(true)
      expect(text).toContain('1. 書く前に検索する。')
      expect(text).toContain('- 実装中')

      out.length = 0
      expect(await runCli(['brief', '--project', 'alpha', '--rules-rev', String(rulesRev), '--json'], io)).toBe(0)
      const json = JSON.parse(out.join('\n'))
      expect(json.project.path).toBe('/projects/alpha')
      expect(json.briefing.rules_unchanged).toEqual({ path: '/ops/agent-protocol', rev: rulesRev })

      expect(await runCli(['brief', '--rules-rev', '0'], io)).toBe(1)
      await expect(fetchBrief({ url: running.url, token }, { project: 'nope' })).rejects.toBeInstanceOf(BriefProjectNotFound)
      await expect(fetchBrief({ url: running.url, token: 'syn_bad' })).rejects.toThrow(/トークンが無効/)
    } finally {
      await running.stop()
    }
  })

  it('git の remote は資格情報を落とした形にする', () => {
    expect(projectFromRemote('https://user:ghp_secret@github.com/example/alpha.git')).toBe('https://github.com/example/alpha')
    expect(projectFromRemote('git@github.com:example/alpha.git')).toBe('https://github.com/example/alpha')
    expect(projectFromRemote(null)).toBeNull()
  })
})
