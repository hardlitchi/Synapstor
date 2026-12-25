import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '@synapstor/server'
import { afterEach, describe, expect, it } from 'vitest'

import { createToken, initProject } from './commands.js'
import { attachFile, listUnreferencedFiles, purgeFile, resolveAttachTarget } from './files.js'
import { runCli } from './main.js'
import { loadProjectConfig } from './project.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-cli-files-'))
  dirs.push(dir)
  return dir
}

describe('synapstor attach / files', () => {
  it('serve に上げて記法を返し、未参照の一覧に出て、purge で実体が消える', async () => {
    const dir = tempDir()
    initProject({ dir, humanName: 'synaps', port: 0, tokenFile: join(dir, '.human-token') })
    const config = { ...loadProjectConfig(join(dir, 'synapstor.config.json')), files: { ...loadProjectConfig(join(dir, 'synapstor.config.json')).files, minFreeBytes: 1 } }
    const { token } = createToken(config, { actor: 'agent:claude-code' })
    const running = await startServer({ ...config, port: 0, webDistDir: null, log: () => undefined })
    try {
      const path = join(dir, 'memo.txt')
      writeFileSync(path, 'プロトタイプのメモ')
      const result = await attachFile({ url: running.url, token }, path)
      expect(result.file).toMatchObject({ name: 'memo.txt', kind: 'download', created_by: 'agent:claude-code' })
      expect(result.markdown).toBe(`[memo.txt](/files/${result.file.id}/memo.txt)`)
      await expect(attachFile({ url: running.url, token: 'syn_bad' }, path)).rejects.toThrow(/トークンが無効/)
    } finally {
      await running.stop()
    }
    const unreferenced = listUnreferencedFiles(config)
    expect(unreferenced).toHaveLength(1)
    const file = unreferenced[0]!
    const stored = join(config.files.dir, file.sha256.slice(0, 2), file.sha256)
    expect(existsSync(stored)).toBe(true)
    expect(purgeFile(config, file.id).removedContent).toBe(true)
    expect(existsSync(stored)).toBe(false)
  })

  it('無い id の purge は、スタックトレースではなく案内を出して 1', async () => {
    const dir = tempDir()
    initProject({ dir, humanName: 'synaps', tokenFile: join(dir, '.human-token') })
    const err: string[] = []
    const code = await runCli(['files', 'purge', '01ARZ3NDEKTSV4RRFFQ69G5FAV', '--config', join(dir, 'synapstor.config.json')], { out: () => {}, err: (l) => err.push(l) })
    expect(code).toBe(1)
    expect(err.join('\n')).toMatch(/^synapstor: ファイル「01ARZ3NDEKTSV4RRFFQ69G5FAV」が見つかりません\n {2}Check the file id/)
  })

  it('つなぎ先は環境変数か connect.json から。どちらも無ければ案内付きで止める', () => {
    expect(resolveAttachTarget({ SYNAPSTOR_URL: 'http://127.0.0.1:7777', SYNAPSTOR_TOKEN: 'syn_x' }, tempDir(), undefined)).toEqual({ url: 'http://127.0.0.1:7777', token: 'syn_x' })
    expect(() => resolveAttachTarget({}, tempDir(), undefined)).toThrow(/synapstor connect/)
  })
})
