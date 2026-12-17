import { isSynapstorError, parseActor, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { ManualClock } from '../util/clock.js'
import { SynapstorCore } from './core.js'
import { findSecrets, maskSecret, newSecrets } from './secrets.js'

/**
 * 秘密の形をした文字列を含む書き込みは断る（2026-11-20 利用者の判断）。
 * - 発行元の接頭辞と長さで言い切れるものだけを見る（文書の例示や ULID・SHA は通す）
 * - 前からあったものは断らない（そのノードが二度と書き換えられなくなるため）
 * - エラーには全体を載せない（ログに残るため）
 */

// 本物と同じ形の、使えない値（文字の並びは決め打ち）
const FAKE = {
  github: `ghp_${'a1B2c3D4e5'.repeat(4)}`,
  aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  anthropic: `sk-ant-api03-${'x9Y8z7W6v5'.repeat(4)}`,
  synapstor: `syn_${'Q'.repeat(43)}`,
  pem: `-----BEGIN OPENSSH PRIVATE KEY-----\n${'b3BlbnNzaC1rZXktdjEAAAAA'.repeat(3)}\n-----END OPENSSH PRIVATE KEY-----`,
}

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

function catchError(fn: () => unknown): SynapstorError {
  try {
    fn()
  } catch (error) {
    if (isSynapstorError(error)) return error
    throw error
  }
  throw new Error('SynapstorError が投げられませんでした')
}

describe('秘密らしい文字列の検出', () => {
  it('発行元の形のトークンと秘密鍵の見出しを見つける', () => {
    const found = findSecrets(Object.values(FAKE).join('\n'))
    expect(found.map((f) => f.kind)).toEqual(['private key (PEM)', 'AWS access key id', 'GitHub token', 'Anthropic API key', 'Synapstor token'])
  })

  it('例示・公開鍵・ULID・コミット SHA・ハッシュには当たらない', () => {
    const text = [
      '接続トークンは `syn_...` の形。GitHub は ghp_xxxx のような形式',
      '-----BEGIN PUBLIC KEY-----',
      '貼り付ける欄の例: -----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----',
      '01M7VBVT2A0D2CGZV8BHHM611Q',
      '0198c0f3a01ffe0c8e5ca53405d444c3ae053da2',
      'sha256: 69432eaf03ecf125dc75eaf305f6dd6a69432eaf03ecf125dc75eaf305f6dd6a',
      'sk-ant-... は .env の ANTHROPIC_API_KEY に入れる',
    ].join('\n')
    expect(findSecrets(text)).toEqual([])
  })

  it('前からあったものは新しいものに数えない。伏せて返す', () => {
    expect(newSecrets(`a ${FAKE.github}`, `old ${FAKE.github}`)).toEqual([])
    expect(newSecrets(`a ${FAKE.github} ${FAKE.aws}`, `old ${FAKE.github}`).map((f) => f.kind)).toEqual(['AWS access key id'])
    expect(maskSecret(FAKE.github)).toBe('ghp_…(44 chars)')
  })

  it('PEM ヘッダ風の長い繰り返しでもバックトラックで止まらない', () => {
    const pathological = `-----BEGIN PRIVATE KEY-----\n-: ${'\r\n-: '.repeat(200)}!`
    const started = performance.now()
    expect(findSecrets(pathological)).toEqual([])
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('書き込みでの拒否', () => {
  function setup() {
    return new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock: new ManualClock(), rateLimit: false })
  }

  it('create_node / propose_mutation の本文・tldr・title に入っていたら、人でもエージェントでも断る', () => {
    const core = setup()
    const create = catchError(() => core.createNode(agent, { path: '/memory/leak', kind: 'memory', tldr: 'x', body: `token: ${FAKE.github}` }))
    expect(create.code).toBe('VALIDATION_FAILED')
    expect(create.hint).toContain('Never store secrets')
    expect(create.extra.issues).toEqual([{ path: 'body', message: 'possible GitHub token: ghp_…(44 chars)' }])
    expect(JSON.stringify(create)).not.toContain(FAKE.github)
    expect(core.searchIndex(agent, { path_prefix: '/memory' }).items).toEqual([])

    const byHuman = catchError(() => core.createNode(human, { path: '/memory/leak', kind: 'memory', tldr: `key ${FAKE.aws}`, body: 'x' }))
    expect(byHuman.extra.issues).toEqual([{ path: 'tldr', message: 'possible AWS access key id: AKIA…(20 chars)' }])

    const node = core.createNode(agent, { path: '/memory/ok', kind: 'memory', tldr: 'x', body: 'x' }).node
    const update = catchError(() =>
      core.proposeMutation(agent, { ref: node.id, base_rev: 1, reason: 'r', tldr_unchanged_ack: true, ops: [{ op: 'append', text: FAKE.pem }] }),
    )
    expect(update.extra.issues).toEqual([{ path: 'body', message: expect.stringContaining('private key (PEM)') }])
    expect(core.getNode(agent, node.id).node.rev).toBe(1)
  })
})
