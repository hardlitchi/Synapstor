import { describe, expect, it } from 'vitest'
import type { WebAuthnCredentialRecord } from '../repositories.js'
import type { SqliteDriverName } from './driver.js'
import { openSqliteRepositories } from './sqlite-repositories.js'

function nodeSqliteAvailable(): boolean {
  try {
    process.getBuiltinModule('node:sqlite')
    return true
  } catch {
    return false
  }
}

const drivers: SqliteDriverName[] = ['better-sqlite3', ...(nodeSqliteAvailable() ? (['node:sqlite'] as const) : [])]
const NOW = '2026-10-29T10:00:00.000Z'

function credential(overrides: Partial<WebAuthnCredentialRecord> = {}): WebAuthnCredentialRecord {
  return {
    id: '01JBQ7Z8Y6X5W4V3T2S1R0QPK0',
    actor: 'human:synaps',
    credential_id: 'cred-1',
    public_key: 'pQECAyYgASFYIA',
    counter: 0,
    transports: ['internal', 'hybrid'],
    user_handle: 'dXNlcg',
    name: 'iPhone',
    backed_up: true,
    status: 'active',
    created_at: NOW,
    last_used_at: null,
    revoked_at: null,
    ...overrides,
  }
}

// パスキーの行（0004_webauthn.sql）。消さない・鍵を書き換えない・取り消しを戻さない・カウンタを戻さない、を
// トリガで止めていること、カウンタの比べて書く更新（recordUse）が 1 文で判定することを、両方のドライバで確かめる
describe.each(drivers)('webauthn_credentials（%s）', (driver) => {
  const open = () => openSqliteRepositories(':memory:', { driver })

  it('書いて読める（transports は配列、backed_up は真偽値に戻る）', () => {
    const repos = open()
    repos.webauthn.insert(credential())
    expect(repos.webauthn.findByCredentialId('cred-1')).toEqual(credential())
    expect(repos.webauthn.countActive()).toBe(1)
    expect(repos.webauthn.listActive('human:synaps')).toHaveLength(1)
    expect(repos.webauthn.listActive('human:other')).toHaveLength(0)
  })

  it('取り消しは論理削除。行は残り、DELETE と取り消しの取り消しはトリガが止める', () => {
    const repos = open()
    repos.webauthn.insert(credential())
    expect(repos.webauthn.revoke('01JBQ7Z8Y6X5W4V3T2S1R0QPK0', NOW)).toBe(true)
    expect(repos.webauthn.revoke('01JBQ7Z8Y6X5W4V3T2S1R0QPK0', NOW)).toBe(false)
    expect(repos.webauthn.countActive()).toBe(0)
    expect(repos.webauthn.findById('01JBQ7Z8Y6X5W4V3T2S1R0QPK0')?.status).toBe('revoked')
    expect(repos.webauthn.rename('01JBQ7Z8Y6X5W4V3T2S1R0QPK0', 'x')).toBe(false)
    expect(() => repos.db.prepare('DELETE FROM webauthn_credentials').run()).toThrow(/消せません/)
    expect(() => repos.db.prepare(`UPDATE webauthn_credentials SET status = 'active', revoked_at = NULL`).run()).toThrow(/戻せません/)
  })

  it('鍵と持ち主は書き換えられず、カウンタは戻せない', () => {
    const repos = open()
    repos.webauthn.insert(credential({ counter: 5 }))
    expect(() => repos.db.prepare(`UPDATE webauthn_credentials SET public_key = 'AA'`).run()).toThrow(/書き換えられません/)
    expect(() => repos.db.prepare(`UPDATE webauthn_credentials SET actor = 'human:evil'`).run()).toThrow(/書き換えられません/)
    expect(() => repos.db.prepare('UPDATE webauthn_credentials SET counter = 4').run()).toThrow(/減らせません/)
  })

  it('recordUse: カウンタは前より大きいときだけ進む（0 のままの認証器は 0 同士だけ）', () => {
    const repos = open()
    repos.webauthn.insert(credential({ counter: 5 }))
    const id = '01JBQ7Z8Y6X5W4V3T2S1R0QPK0'
    expect(repos.webauthn.recordUse(id, 5, NOW)).toBe(false)
    expect(repos.webauthn.recordUse(id, 0, NOW)).toBe(false)
    expect(repos.webauthn.recordUse(id, 6, NOW)).toBe(true)
    expect(repos.webauthn.findById(id)).toMatchObject({ counter: 6, last_used_at: NOW })

    repos.webauthn.insert(credential({ id: '01JBQ7Z8Y6X5W4V3T2S1R0QPK1', credential_id: 'cred-2' }))
    expect(repos.webauthn.recordUse('01JBQ7Z8Y6X5W4V3T2S1R0QPK1', 0, NOW)).toBe(true)
    expect(repos.webauthn.recordUse('01JBQ7Z8Y6X5W4V3T2S1R0QPK1', 0, NOW)).toBe(true)
    // 取り消したものは使えない
    repos.webauthn.revoke('01JBQ7Z8Y6X5W4V3T2S1R0QPK1', NOW)
    expect(repos.webauthn.recordUse('01JBQ7Z8Y6X5W4V3T2S1R0QPK1', 1, NOW)).toBe(false)
  })

  it('Web セッション: enroll を full に上げ、パスキーごとに消せる', () => {
    const repos = open()
    repos.webauthn.insert(credential())
    const session = { id_sha256: 'a'.repeat(64), actor: 'human:synaps' as const, created_at: NOW, last_seen_at: NOW, expires_at: '2099-01-01T00:00:00.000Z' }
    repos.tokens.insertWebSession({ ...session, scope: 'enroll', credential_id: null })
    repos.tokens.insertWebSession({ ...session, id_sha256: 'b'.repeat(64), scope: 'full', credential_id: null })
    expect(repos.tokens.findWebSession('a'.repeat(64), NOW)?.scope).toBe('enroll')
    expect(repos.tokens.upgradeWebSession('a'.repeat(64), '01JBQ7Z8Y6X5W4V3T2S1R0QPK0')).toBe(true)
    expect(repos.tokens.findWebSession('a'.repeat(64), NOW)).toMatchObject({ scope: 'full', credential_id: '01JBQ7Z8Y6X5W4V3T2S1R0QPK0' })
    expect(repos.tokens.deleteWebSessionsByCredential('01JBQ7Z8Y6X5W4V3T2S1R0QPK0')).toBe(1)
    expect(repos.tokens.findWebSession('a'.repeat(64), NOW)).toBeNull()
    expect(repos.tokens.findWebSession('b'.repeat(64), NOW)).not.toBeNull()
    expect(() => repos.db.prepare(`UPDATE web_sessions SET scope = 'admin'`).run()).toThrow()
  })
})
