// `synapstor health`（decisions §50）: serve の /api/health を読み、表と行を出し、--fail-on で終了コード 2 を返す。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseActor } from '@synapstor/shared'
import { startServer } from '@synapstor/server'
import { afterEach, describe, expect, it } from 'vitest'

import { createToken, initProject } from './commands.js'
import { fetchHealth, severitiesAtLeast } from './health.js'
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

describe('synapstor health', () => {
  it('serve から読み、--fail-on の重さ以上があれば終了コード 2、無ければ 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-cli-health-'))
    dirs.push(dir)
    initProject({ dir, humanName: 'synaps', port: 0, tokenFile: join(dir, '.human-token') })
    const config = loadProjectConfig(join(dir, 'synapstor.config.json'))
    withCore(config, (core) => {
      core.createNode(parseActor('human:synaps'), { path: '/projects/alpha/knowledge/a', kind: 'memory', tldr: 'a', body: 'x', status: 'active', tags: ['bare'] })
    })
    const { token } = createToken(config, { actor: 'agent:claude-code' })
    const running = await startServer({ ...config, port: 0, webDistDir: null, log: () => undefined })
    try {
      const report = await fetchHealth({ url: running.url, token }, { project: 'alpha' })
      expect(report.counts.map((c) => c.rule)).toEqual(['PROJECT_NODE_MISSING', 'TAG_UNNAMESPACED'])

      process.env.SYNAPSTOR_URL = running.url
      process.env.SYNAPSTOR_TOKEN = token
      const out: string[] = []
      const err: string[] = []
      const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) }
      expect(await runCli(['health', '--fail-on', 'warn'], io)).toBe(2)
      expect(out.join('\n')).toContain('PROJECT_NODE_MISSING')
      expect(out.join('\n')).toContain('/projects/alpha')
      expect(err.join('\n')).toContain('warn 以上が 1 件')
      // info だけに絞れば warn 以上は 0 件（--rule は表示と判定の両方を絞る）
      expect(await runCli(['health', '--rule', 'TAG_UNNAMESPACED', '--fail-on', 'warn'], io)).toBe(0)
      out.length = 0
      expect(await runCli(['health', '--json', '--project', 'alpha'], io)).toBe(0)
      expect(JSON.parse(out.join('\n')).total).toBe(2)
      expect(await runCli(['health', '--rule', 'NOPE'], io)).toBe(1)
      await expect(fetchHealth({ url: running.url, token: 'syn_bad' })).rejects.toThrow(/トークンが無効/)
    } finally {
      await running.stop()
    }
  })

  it('同梱のマニュアルだけを入れた直後は --fail-on warn が 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-cli-health-'))
    dirs.push(dir)
    initProject({ dir, humanName: 'synaps', port: 0, tokenFile: join(dir, '.human-token') })
    const config = loadProjectConfig(join(dir, 'synapstor.config.json'))
    withCore(config, (core) => core.syncManual('sync'))
    const { token } = createToken(config, { actor: 'agent:claude-code' })
    const running = await startServer({ ...config, port: 0, webDistDir: null, log: () => undefined })
    try {
      process.env.SYNAPSTOR_URL = running.url
      process.env.SYNAPSTOR_TOKEN = token
      const err: string[] = []
      expect(await runCli(['health', '--fail-on', 'warn'], { out: () => undefined, err: (line) => err.push(line) })).toBe(0)
      expect(err).toEqual([])
    } finally {
      await running.stop()
    }
  })

  it('--fail-on の閾値は自分より重いものを含む', () => {
    expect(severitiesAtLeast('error')).toEqual(['error'])
    expect(severitiesAtLeast('warn')).toEqual(['error', 'warn'])
    expect(severitiesAtLeast('info')).toEqual(['error', 'warn', 'info'])
  })
})
