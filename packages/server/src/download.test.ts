import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import type { ApiErrorResponse } from '@synapstor/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type AppConfig } from './app.js'
import { resolveConfig, resolveExposure } from './config.js'
import { applyEnvOverrides } from './config-env.js'
import { gitDirProblem, resolveSourceRef } from './download.js'

const BASE = 'http://127.0.0.1:7777'
const PASSWORD = 'correct-horse-battery'
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

/**
 * 本物の git で小さなリポジトリを作る。main と、それより新しい feature の 2 本。
 * コミットしていない .env を作業ツリーに置き、ZIP に混ざらないことを確かめるのに使う。
 */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-src-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const git = (args: string[], date: string) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    })
  git(['init', '-q', '-b', 'main'], '2026-10-01T00:00:00Z')
  writeFileSync(join(dir, 'README.md'), '# Synapstor\n')
  git(['add', 'README.md'], '2026-10-01T00:00:00Z')
  git(['commit', '-q', '-m', 'main'], '2026-10-01T00:00:00Z')
  git(['checkout', '-q', '-b', 'claude/feature'], '2026-10-02T00:00:00Z')
  writeFileSync(join(dir, 'feature.ts'), 'export const x = 1\n')
  git(['add', 'feature.ts'], '2026-10-02T00:00:00Z')
  git(['commit', '-q', '-m', 'feature'], '2026-10-02T00:00:00Z')
  git(['checkout', '-q', 'main'], '2026-10-02T00:00:00Z')
  writeFileSync(join(dir, '.env'), 'SECRET=do-not-ship\n')
  return join(dir, '.git')
}

function rawGit(gitDir: string, args: string[]): string {
  return execFileSync('git', [`--git-dir=${gitDir}`, ...args], { encoding: 'utf8' }).trim()
}

function setup(config: Partial<AppConfig> = {}) {
  const core = openSynapstorCore(':memory:', { rateLimit: false })
  const synapstor = createApp({ core, config: { humanName: 'synaps', webDistDir: null, eventsPollMs: 20, ...config } })
  cleanups.push(() => synapstor.close())
  const request = (path: string, init: { method?: string; form?: Record<string, string>; json?: unknown; origin?: string } = {}) => {
    const headers: Record<string, string> = {}
    let body: string | undefined
    if (init.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded'
      body = new URLSearchParams(init.form).toString()
    } else if (init.json !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(init.json)
    }
    if (init.method === 'POST') headers.origin = init.origin ?? BASE
    return synapstor.app.request(`${init.origin ?? BASE}${path}`, { method: init.method ?? 'GET', headers, body })
  }
  return { core, synapstor, request }
}

describe('resolveSourceRef', () => {
  it('既定は main。より新しい作業ブランチがあっても配らない', async () => {
    const gitDir = makeRepo()
    const ref = await resolveSourceRef({ gitDir })
    expect(ref.name).toBe('main')
    expect(ref.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(ref.committedAt).toContain('2026-10-01')
  })

  it('main という名前のタグや紛らわしいブランチがあっても、本物の main を配る', async () => {
    const gitDir = makeRepo()
    const main = rawGit(gitDir, ['rev-parse', 'refs/heads/main'])
    const feature = rawGit(gitDir, ['rev-parse', 'refs/heads/claude/feature'])
    rawGit(gitDir, ['update-ref', 'refs/tags/main', feature])
    rawGit(gitDir, ['update-ref', 'refs/heads/origin/main', feature])
    expect((await resolveSourceRef({ gitDir })).commit).toBe(main)
  })

  it('ローカルに main が無ければ origin/main。どちらも無ければ配らない', async () => {
    const gitDir = makeRepo()
    const main = rawGit(gitDir, ['rev-parse', 'refs/heads/main'])
    rawGit(gitDir, ['symbolic-ref', 'HEAD', 'refs/heads/claude/feature'])
    rawGit(gitDir, ['update-ref', 'refs/remotes/origin/main', main])
    rawGit(gitDir, ['update-ref', '-d', 'refs/heads/main'])
    const ref = await resolveSourceRef({ gitDir })
    expect(ref).toMatchObject({ name: 'main', commit: main })

    rawGit(gitDir, ['update-ref', '-d', 'refs/remotes/origin/main'])
    // ほかのブランチ（claude/feature）は残っているが、代わりに配らない
    await expect(resolveSourceRef({ gitDir })).rejects.toThrow(/SYNAPSTOR_DOWNLOAD_REF/)
  })

  it('fetch だけで更新されてローカルの main が遅れていれば、origin/main の新しい版を配る', async () => {
    const gitDir = makeRepo()
    const main = rawGit(gitDir, ['rev-parse', 'refs/heads/main'])
    // feature は main の子孫。fetch 済みの origin/main が main より先に進んだ状態を作る
    const newer = rawGit(gitDir, ['rev-parse', 'refs/heads/claude/feature'])
    rawGit(gitDir, ['update-ref', 'refs/remotes/origin/main', newer])
    expect(await resolveSourceRef({ gitDir })).toMatchObject({ name: 'main', commit: newer })

    // ローカルが先に進んでいるときはローカル（手元の main を遠くの追跡ブランチで上書きしない）
    rawGit(gitDir, ['update-ref', 'refs/heads/main', newer])
    rawGit(gitDir, ['update-ref', 'refs/remotes/origin/main', main])
    expect((await resolveSourceRef({ gitDir })).commit).toBe(newer)

    // 分かれているときもローカル
    const tree = rawGit(gitDir, ['rev-parse', `${main}^{tree}`])
    const diverged = execFileSync('git', [`--git-dir=${gitDir}`, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit-tree', tree, '-p', main, '-m', 'other'], { encoding: 'utf8' }).trim()
    rawGit(gitDir, ['update-ref', 'refs/remotes/origin/main', diverged])
    expect((await resolveSourceRef({ gitDir })).commit).toBe(newer)
  })

  it('ref に範囲やオプションの形を書いても、別のコミットを配らない', async () => {
    const gitDir = makeRepo()
    await expect(resolveSourceRef({ gitDir, ref: 'main..claude/feature' })).rejects.toThrow(/SYNAPSTOR_DOWNLOAD_REF/)
    await expect(resolveSourceRef({ gitDir, ref: '--all' })).rejects.toThrow(/SYNAPSTOR_DOWNLOAD_REF/)
  })

  it('ref を書けばそのブランチに固定する', async () => {
    const gitDir = makeRepo()
    const ref = await resolveSourceRef({ gitDir, ref: 'main' })
    expect(ref.name).toBe('main')
    expect(ref.committedAt).toContain('2026-10-01')
    await expect(resolveSourceRef({ gitDir, ref: 'no-such-branch' })).rejects.toThrow()
  })
})

describe('/download', () => {
  it('パスワードが無ければ閉じている（404）', async () => {
    const { request } = setup()
    expect((await request('/download')).status).toBe(404)
    expect((await request('/api/download-source', { method: 'POST', form: { password: PASSWORD } })).status).toBe(404)
  })

  it('画面には配るブランチを出さず、正しいパスワードでコミット済みのファイルだけの ZIP を返す', async () => {
    const gitDir = makeRepo()
    const { request } = setup({ download: { password: PASSWORD, gitDir, ref: 'claude/feature' } })
    const page = await request('/download')
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).not.toContain('claude/feature')
    expect(html).not.toContain('最新')
    expect(html).toContain('action="/api/download-source"')
    expect(html).not.toContain('<script')

    const res = await request('/api/download-source', { method: 'POST', form: { password: PASSWORD } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="synapstor-claude-feature-[0-9a-f]{7}\.zip"$/)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const zip = Buffer.from(await res.arrayBuffer())
    expect(zip.subarray(0, 4).toString('hex')).toBe('504b0304')
    expect(zip.includes('README.md')).toBe(true)
    expect(zip.includes('feature.ts')).toBe(true)
    expect(zip.includes('.env')).toBe(false)
    expect(zip.includes('do-not-ship')).toBe(false)
  })

  it('JSON でも受け取れる', async () => {
    const gitDir = makeRepo()
    const { request } = setup({ download: { password: PASSWORD, gitDir, ref: 'main' } })
    const res = await request('/api/download-source', { method: 'POST', json: { password: PASSWORD } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain('synapstor-main-')
    expect(Buffer.from(await res.arrayBuffer()).includes('feature.ts')).toBe(false)
  })

  it('違うパスワードは 403。フォームなら画面を出し直し、JSON なら FORBIDDEN', async () => {
    const gitDir = makeRepo()
    const { request } = setup({ download: { password: PASSWORD, gitDir } })
    const form = await request('/api/download-source', { method: 'POST', form: { password: 'wrong-password-123' } })
    expect(form.status).toBe(403)
    expect(await form.text()).toContain('パスワードが正しくありません')
    const json = await request('/api/download-source', { method: 'POST', json: { password: 'wrong-password-123' } })
    expect(json.status).toBe(403)
    expect(((await json.json()) as ApiErrorResponse).error.code).toBe('FORBIDDEN')
    expect((await request('/api/download-source', { method: 'POST', json: {} })).status).toBe(403)
  })

  it('パスワードをクエリ文字列では受けない（URL はログや履歴に残るため）', async () => {
    const gitDir = makeRepo()
    const { request } = setup({ download: { password: PASSWORD, gitDir } })
    const res = await request(`/download?password=${PASSWORD}`)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect((await request(`/api/download-source?password=${PASSWORD}`, { method: 'POST' })).status).toBe(403)
  })

  it('試行は IP ごとに 10 分で 10 回まで', async () => {
    const gitDir = makeRepo()
    const { request } = setup({ download: { password: PASSWORD, gitDir } })
    for (let i = 0; i < 10; i++) expect((await request('/api/download-source', { method: 'POST', json: { password: 'wrong-password-123' } })).status).toBe(403)
    const res = await request('/api/download-source', { method: 'POST', json: { password: PASSWORD } })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBeTruthy()
  })

  it('成功と失敗を認証の記録に残す', async () => {
    const gitDir = makeRepo()
    const { request, core } = setup({ download: { password: PASSWORD, gitDir } })
    await request('/api/download-source', { method: 'POST', json: { password: 'wrong-password-123' } })
    await request('/api/download-source', { method: 'POST', json: { password: PASSWORD } })
    const events = core.repos.oauth.listEvents({ limit: 10 }).filter((e) => e.kind === 'download')
    expect(events.map((e) => e.outcome).sort()).toEqual(['fail', 'ok'])
    expect(JSON.stringify(events)).not.toContain(PASSWORD)
  })

  it('外（https の公開 URL）からは、パスキー登録前は他の画面と同じく閉じている', async () => {
    const gitDir = makeRepo()
    const exposure = resolveExposure({ publicUrl: 'https://kb.example.com' })
    const { request } = setup({ download: { password: PASSWORD, gitDir }, publicUrl: exposure.publicUrl, expose: exposure.expose, oauth: exposure.oauth })
    const origin = 'https://kb.example.com'
    expect((await request('/download', { origin })).status).toBe(403)
    expect((await request('/api/download-source', { method: 'POST', json: { password: PASSWORD }, origin })).status).toBe(403)
    // ホストから（ループバック）は開ける
    expect((await request('/download')).status).toBe(200)
  })
})

describe('SYNAPSTOR_DOWNLOAD_*', () => {
  it('読めない git のディレクトリでは起動を止めず、理由を説明する（/download だけが配らない）', () => {
    const out = applyEnvOverrides(resolveConfig({ humanName: 'synaps' }, '/data', '/data/synapstor.config.json'), {
      SYNAPSTOR_DOWNLOAD_PASSWORD: PASSWORD,
      SYNAPSTOR_DOWNLOAD_GIT_DIR: '/no/such/.git',
    })
    expect(out.download?.gitDir).toBe('/no/such/.git')
    expect(gitDirProblem('/no/such/.git')).toMatch(/読めません.*ENOENT/)
    expect(gitDirProblem(makeRepo())).toBeNull()
  })

  const base = () => resolveConfig({ humanName: 'synaps' }, '/data', '/data/synapstor.config.json')

  it('パスワードが無ければ無効のまま（GIT_DIR だけでは開かない）', () => {
    expect(applyEnvOverrides(base(), { SYNAPSTOR_DOWNLOAD_GIT_DIR: '/src.git' }).download).toBeUndefined()
  })

  it('パスワード・git のディレクトリ・ref を読む', () => {
    const gitDir = makeRepo()
    const out = applyEnvOverrides(base(), { SYNAPSTOR_DOWNLOAD_PASSWORD: PASSWORD, SYNAPSTOR_DOWNLOAD_GIT_DIR: gitDir, SYNAPSTOR_DOWNLOAD_REF: 'main' })
    expect(out.download).toEqual({ password: PASSWORD, gitDir, ref: 'main' })
  })

  it('短いパスワード・オプションに化ける ref は起動時に止める', () => {
    const gitDir = makeRepo()
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_DOWNLOAD_PASSWORD: 'short', SYNAPSTOR_DOWNLOAD_GIT_DIR: gitDir })).toThrow(/12 文字以上/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_DOWNLOAD_PASSWORD: PASSWORD, SYNAPSTOR_DOWNLOAD_GIT_DIR: gitDir, SYNAPSTOR_DOWNLOAD_REF: '--output=/tmp/x' })).toThrow(/ブランチかタグ/)
  })
})
