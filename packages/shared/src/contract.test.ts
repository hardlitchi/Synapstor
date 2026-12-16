import { describe, expect, it } from 'vitest'
import { parseActor, roleOf } from './actor.js'
import { formatSearchLine, formatTags, truncateChars } from './format.js'
import { isUlid } from './ids.js'
import { LIMITS } from './limits.js'
import { normalizeHostName, normalizeProjectSource, normalizeRepoKey } from './session.js'
import { NodeMetaSchema, TagSchema, validateNodePath } from './node.js'
import { sessionLiveness } from './session.js'

const ID = '01JBQ7Z8Y6X5W4V3T2S1R0QPNM'

describe('ULID', () => {
  it('形を見分ける', () => {
    expect(isUlid(ID)).toBe(true)
    expect(isUlid('01jbq7z8y6x5w4v3t2s1r0qpnm')).toBe(false)
    expect(isUlid('81JBQ7Z8Y6X5W4V3T2S1R0QPNM')).toBe(false)
    expect(isUlid('01JBQ7Z8Y6X5W4V3T2S1R0QPNI')).toBe(false) // I は Crockford に無い
  })
})

describe('論理パス', () => {
  it.each(['/a', '/architecture/auth-flow', '/設計/認証', '/設計/トークン', '/人々', '/a/b.c/d_e', '/v1.2'])('%s は通る', (path) => {
    expect(validateNodePath(path)).toBeNull()
  })
  it.each(['a/b', '/', '/a/', '//a', '/a//b', '/A', '/a/../b', '/.hidden', '/a b', '/a|b'])('%s は弾く', (path) => {
    expect(validateNodePath(path)).not.toBeNull()
  })
})

describe('タグ', () => {
  it.each(['domain:auth', 'lang:ts', 'urgent', '設計', '領域:トークン'])('%s は通る', (tag) => {
    expect(TagSchema.safeParse(tag).success).toBe(true)
  })
  it.each(['a:b:c', 'Domain:auth', 'a,b', 'a|b', 'a b', ''])('%s は弾く', (tag) => {
    expect(TagSchema.safeParse(tag).success).toBe(false)
  })
})

describe('actor', () => {
  it('役割は接頭辞から決まる', () => {
    expect(parseActor('agent:gemini-cli')).toEqual({ actor: 'agent:gemini-cli', role: 'agent' })
    expect(roleOf('human:synaps')).toBe('human')
    expect(() => parseActor('root')).toThrow()
    expect(() => parseActor('human:Synaps')).toThrow()
  })
})

describe('NodeMeta', () => {
  it('tldr は 200 字まで', () => {
    const base = {
      id: ID,
      path: '/a',
      kind: 'spec',
      tldr: 'x',
      tags: [],
      status: 'active',
      author: 'agent:claude-code',
      created_by: 'human:synaps',
      relations: {},
      rev: 1,
      head_revision_id: ID,
      protected: false,
      created_at: '2026-10-29T00:00:00.000Z',
      updated_at: '2026-10-29T00:00:00.000Z',
    }
    expect(NodeMetaSchema.safeParse(base).success).toBe(true)
    expect(NodeMetaSchema.safeParse({ ...base, tldr: 'あ'.repeat(201) }).success).toBe(false)
    expect(NodeMetaSchema.safeParse({ ...base, tldr: '' }).success).toBe(false)
  })
})

describe('formatSearchLine', () => {
  const item = {
    id: ID,
    kind: 'spec',
    path: '/architecture/auth',
    status: 'active' as const,
    rev: 12,
    tags: ['domain:auth', 'lang:ts'],
    tldr: 'OAuth の流れ\nPKCE 必須',
  }

  it('7 欄を | でつなぐ', () => {
    expect(formatSearchLine(item)).toBe(`${ID}|spec|/architecture/auth|active|r12|domain:auth,lang:ts|OAuth の流れ PKCE 必須`)
  })

  it('タグは 5 個まで、残りは +n、無ければ -', () => {
    expect(formatTags(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe('a,b,c,d,e,+2')
    expect(formatTags(['a', 'b', 'c', 'd', 'e'])).toBe('a,b,c,d,e')
    expect(formatTags([])).toBe('-')
  })

  it('タグの表示は判断に効く名前空間を先、project: を後ろにする（保存順は変えない）', () => {
    const stored = ['project:synapstor', 'domain:a', 'domain:b', 'doc:spec', 'domain:c', 'state:done', 'lifecycle:obsolete']
    expect(formatTags(stored)).toBe('lifecycle:obsolete,state:done,doc:spec,domain:a,domain:b,+2')
    expect(stored[0]).toBe('project:synapstor')
    expect(formatTags(['project:x', 'type:memo'])).toBe('type:memo,project:x')
  })

  it('tldr は 150 字（… 込み）で切る', () => {
    const line = formatSearchLine({ ...item, tldr: '漢'.repeat(200) })
    const tldr = line.split('|').slice(6).join('|')
    expect(Array.from(tldr)).toHaveLength(LIMITS.searchTldrMaxChars)
    expect(tldr.endsWith('…')).toBe(true)
  })

  it('サロゲートペアを割らない', () => {
    expect(truncateChars('😀'.repeat(10), 5)).toBe('😀😀😀😀…')
  })

  it('tldr に | があっても先頭 6 つで切れば復元できる', () => {
    const line = formatSearchLine({ ...item, tldr: 'a|b' })
    expect(line.split('|').slice(6).join('|')).toBe('a|b')
  })
})

describe('sessionLiveness', () => {
  const now = new Date('2026-10-29T12:00:00.000Z')
  it('last_seen_at からの経過で判定する', () => {
    expect(sessionLiveness({ state: 'active', last_seen_at: '2026-10-29T11:55:00.000Z' }, now)).toBe('working')
    expect(sessionLiveness({ state: 'active', last_seen_at: '2026-10-29T11:00:00.000Z' }, now)).toBe('stalled')
    expect(sessionLiveness({ state: 'ended', last_seen_at: '2026-10-29T11:59:00.000Z' }, now)).toBe('ended')
  })
})

describe('normalizeHostName', () => {
  it('hostname の出力を、actor に入れられる端末名に揃える', () => {
    expect(normalizeHostName('Synaps-MacBook.local')).toBe('synaps-macbook')
    expect(normalizeHostName('  VPS_1 ')).toBe('vps_1')
    expect(normalizeHostName('my pc (home)')).toBe('my-pc-home')
    expect(normalizeHostName('-x-')).toBe('x')
    expect(normalizeHostName('a'.repeat(60))).toHaveLength(40)
  })

  it('何も残らなければ null', () => {
    expect(normalizeHostName('')).toBeNull()
    expect(normalizeHostName('...')).toBeNull()
    expect(normalizeHostName('日本語')).toBeNull()
    expect(normalizeHostName(undefined)).toBeNull()
  })
})

describe('normalizeProjectSource', () => {
  it('git の remote の書きかたを揃え、資格情報を落とす', () => {
    const expected = { key: 'github.com/hardlitchi/synapstor', slug: 'synapstor' }
    expect(normalizeProjectSource('https://github.com/hardlitchi/Synapstor.git')).toEqual(expected)
    expect(normalizeProjectSource('https://synaps:ghp_secret@github.com/hardlitchi/Synapstor')).toEqual(expected)
    expect(normalizeProjectSource('git@github.com:hardlitchi/Synapstor.git')).toEqual(expected)
    expect(normalizeProjectSource('ssh://git@github.com/hardlitchi/synapstor.git/')).toEqual(expected)
    expect(normalizeProjectSource('git@gitlab.example.com:team/sub/Tool.git')).toEqual({ key: 'gitlab.example.com/team/sub/tool', slug: 'tool' })
  })

  it('名前やローカルのパスは key 無しで slug だけ', () => {
    expect(normalizeProjectSource('My Project')).toEqual({ key: null, slug: 'my-project' })
    expect(normalizeProjectSource('/home/synaps/work/notes')).toEqual({ key: null, slug: 'notes' })
    expect(normalizeProjectSource('C:\\Users\\synaps\\知識')).toEqual({ key: null, slug: '知識' })
    expect(normalizeProjectSource('   ')).toBeNull()
    expect(normalizeProjectSource('https://github.com/')).toBeNull()
  })
})

describe('normalizeRepoKey（repos と report_status の project の照合キー）', () => {
  const KEY = 'github.com/hardlitchi/synapstor'

  it.each([
    ['https', 'https://github.com/hardlitchi/Synapstor'],
    ['https + .git', 'https://github.com/hardlitchi/Synapstor.git'],
    ['https + 末尾 /', 'https://github.com/hardlitchi/Synapstor/'],
    ['https + .git + 末尾 /', 'https://github.com/hardlitchi/synapstor.git/'],
    ['https + ユーザー名とトークン', 'https://synaps:ghp_secret@github.com/hardlitchi/Synapstor.git'],
    ['https + ポート', 'https://github.com:443/hardlitchi/Synapstor.git'],
    ['ホスト名の大文字', 'https://GitHub.COM/hardlitchi/Synapstor'],
    ['パスの大文字', 'https://github.com/HARDLITCHI/SYNAPSTOR.GIT'],
    ['http', 'http://github.com/hardlitchi/synapstor'],
    ['scp 形式', 'git@github.com:hardlitchi/Synapstor.git'],
    ['scp 形式 .git 無し', 'git@github.com:hardlitchi/synapstor'],
    ['scp 形式 ホストの大文字', 'git@GitHub.com:hardlitchi/Synapstor.git'],
    ['scp 形式 ユーザー名無し', 'github.com:hardlitchi/synapstor.git'],
    ['ssh://', 'ssh://git@github.com/hardlitchi/synapstor.git'],
    ['ssh:// + ポート', 'ssh://git@github.com:22/hardlitchi/Synapstor.git'],
    ['git+ssh://', 'git+ssh://git@github.com/hardlitchi/synapstor.git'],
    ['git://', 'git://github.com/hardlitchi/synapstor.git'],
    ['スキーム無し（正規化済みのキー）', 'github.com/hardlitchi/synapstor'],
    ['前後の空白', '  https://github.com/hardlitchi/synapstor  '],
  ])('%s は同じキーになる', (_label, url) => {
    expect(normalizeRepoKey(url)).toBe(KEY)
  })

  it('ポート違いの ssh と https も同じキーになる（自前の GitLab）', () => {
    const https = normalizeRepoKey('https://gitlab.example.com:8443/team/sub/Tool.git')
    expect(https).toBe('gitlab.example.com/team/sub/tool')
    expect(normalizeRepoKey('ssh://git@gitlab.example.com:2222/team/sub/tool.git')).toBe(https)
    expect(normalizeRepoKey('git@gitlab.example.com:team/sub/tool')).toBe(https)
  })

  it('点の無い ssh の別名も、利用者名があればホストとして読む', () => {
    expect(normalizeRepoKey('git@myserver:team/repo.git')).toBe('myserver/team/repo')
  })

  it('別のリポジトリは別のキー', () => {
    expect(normalizeRepoKey('https://github.com/hardlitchi/vellum')).not.toBe(KEY)
    expect(normalizeRepoKey('https://github.com/other/synapstor')).not.toBe(KEY)
    expect(normalizeRepoKey('https://gitlab.com/hardlitchi/synapstor')).not.toBe(KEY)
  })

  it('リモートとして読めないものは null（名前・ローカルのパス・Windows のパス）', () => {
    expect(normalizeRepoKey('synapstor')).toBeNull()
    expect(normalizeRepoKey('/home/synaps/work/synapstor')).toBeNull()
    expect(normalizeRepoKey('C:\\Users\\synaps\\synapstor')).toBeNull()
    expect(normalizeRepoKey('C:/Users/synaps/synapstor')).toBeNull()
    expect(normalizeRepoKey('https://github.com/')).toBeNull()
    expect(normalizeRepoKey('')).toBeNull()
  })

  it('資格情報はキーに残らない', () => {
    expect(normalizeRepoKey('https://user:ghp_abcdef@github.com/a/b')).toBe('github.com/a/b')
  })
})
