// webauthn.ts の検証を、細工した応答で直接たたく（passkey.test.ts は API の道筋、こちらは暗号と形式の境目）。
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { decodeCbor, verifyAuthentication, verifyRegistration, type RegistrationResponseJSON } from './webauthn.js'

type Cbor = number | string | Buffer | Map<Cbor, Cbor>

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n])
  return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff])
}

function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value)
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)])
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value])
  const parts = [head(5, value.size)]
  for (const [k, v] of value) parts.push(cbor(k), cbor(v))
  return Buffer.concat(parts)
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest()
const b64 = (b: Buffer) => b.toString('base64url')

const RP = 'syn.example.com'
const ORIGIN = 'https://syn.example.com'
const UP = 0x01
const UV = 0x04
const BS = 0x10
const AT = 0x40
const ED = 0x80

class Authenticator {
  readonly credentialId = randomBytes(16)
  readonly privateKey: KeyObject
  readonly cose: Buffer
  counter = 0

  constructor(readonly alg: 'ES256' | 'RS256' | 'ES384' = 'ES256') {
    if (alg === 'RS256') {
      const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
      const jwk = pair.publicKey.export({ format: 'jwk' })
      this.privateKey = pair.privateKey
      this.cose = cbor(new Map<Cbor, Cbor>([[1, 3], [3, -257], [-1, Buffer.from(jwk.n!, 'base64url')], [-2, Buffer.from(jwk.e!, 'base64url')]]))
    } else {
      const pair = generateKeyPairSync('ec', { namedCurve: alg === 'ES384' ? 'P-384' : 'P-256' })
      const jwk = pair.publicKey.export({ format: 'jwk' })
      this.privateKey = pair.privateKey
      // ES384 の鍵を ES256 と偽って出す（曲線の確認が効くかを見る）
      const crv = alg === 'ES384' ? 2 : 1
      this.cose = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, crv], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]))
    }
  }

  authData(flags: number, opts: { rp?: string; credential?: boolean; extra?: Buffer } = {}): Buffer {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(this.counter)
    const parts: Buffer[] = [sha(opts.rp ?? RP), Buffer.from([flags]), count]
    if (opts.credential) {
      const len = Buffer.alloc(2)
      len.writeUInt16BE(this.credentialId.length)
      parts.push(Buffer.alloc(16), len, this.credentialId, this.cose)
    }
    if (opts.extra) parts.push(opts.extra)
    return Buffer.concat(parts)
  }

  create(challenge: string, o: { flags?: number; fmt?: string; client?: Record<string, unknown>; extra?: Buffer } = {}): RegistrationResponseJSON {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin: ORIGIN, crossOrigin: false, ...o.client }))
    const authData = this.authData(o.flags ?? UP | UV | AT, { credential: true, extra: o.extra })
    const attestationObject = cbor(new Map<Cbor, Cbor>([['fmt', o.fmt ?? 'none'], ['attStmt', new Map()], ['authData', authData]]))
    return { id: b64(this.credentialId), rawId: b64(this.credentialId), type: 'public-key', response: { clientDataJSON: b64(clientData), attestationObject: b64(attestationObject) } }
  }

  get(challenge: string, o: { flags?: number; client?: Record<string, unknown>; tamper?: boolean } = {}) {
    this.counter++
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: ORIGIN, crossOrigin: false, ...o.client }))
    const authData = this.authData(o.flags ?? UP | UV)
    const signature = sign('sha256', Buffer.concat([authData, sha(clientData)]), this.privateKey)
    if (o.tamper) signature.writeUInt8(signature.readUInt8(signature.length - 1) ^ 1, signature.length - 1)
    return { id: b64(this.credentialId), rawId: b64(this.credentialId), type: 'public-key', response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) } }
  }
}

const expected = (challenge: string) => ({ challenge, origins: [ORIGIN], rpId: RP })

describe('verifyRegistration / verifyAuthentication', () => {
  for (const alg of ['ES256', 'RS256'] as const) {
    it(`${alg}: 登録して、その鍵でログインできる。カウンタを返す`, () => {
      const a = new Authenticator(alg)
      const reg = verifyRegistration(a.create('c1'), expected('c1'))
      expect(reg.credentialId).toBe(b64(a.credentialId))
      expect(Buffer.from(reg.publicKey)).toEqual(a.cose)
      expect(verifyAuthentication(a.get('c2'), expected('c2'), reg.publicKey)).toEqual({ counter: 1 })
    })
  }

  it('署名が壊れていればログインできない', () => {
    const a = new Authenticator()
    const reg = verifyRegistration(a.create('c'), expected('c'))
    expect(() => verifyAuthentication(a.get('c', { tamper: true }), expected('c'), reg.publicKey)).toThrow(/signature/)
  })

  it('別の鍵の署名は通らない', () => {
    const a = new Authenticator()
    const b = new Authenticator()
    const reg = verifyRegistration(a.create('c'), expected('c'))
    expect(() => verifyAuthentication(b.get('c'), expected('c'), reg.publicKey)).toThrow(/signature/)
  })

  it('チャレンジ・type・origin・cross-origin が違えば通らない', () => {
    const a = new Authenticator()
    expect(() => verifyRegistration(a.create('other'), expected('c'))).toThrow(/challenge/)
    expect(() => verifyRegistration(a.create('c', { client: { type: 'webauthn.get' } }), expected('c'))).toThrow(/type/)
    expect(() => verifyRegistration(a.create('c', { client: { origin: 'https://evil.example' } }), expected('c'))).toThrow(/origin/)
    expect(() => verifyRegistration(a.create('c', { client: { crossOrigin: true } }), expected('c'))).toThrow(/cross-origin/)
    const reg = verifyRegistration(a.create('c'), expected('c'))
    expect(() => verifyAuthentication(a.get('c', { client: { type: 'webauthn.create' } }), expected('c'), reg.publicKey)).toThrow(/type/)
  })

  it('UV が無い・バックアップできないのにバックアップ済み、は通らない', () => {
    const a = new Authenticator()
    expect(() => verifyRegistration(a.create('c', { flags: UP | AT }), expected('c'))).toThrow(/verified/)
    expect(() => verifyRegistration(a.create('c', { flags: UP | UV | AT | BS }), expected('c'))).toThrow(/backup/)
  })

  it('attestation は none だけ。拡張データは読み飛ばし、余りのバイトは拒む', () => {
    const a = new Authenticator()
    expect(() => verifyRegistration(a.create('c', { fmt: 'packed' }), expected('c'))).toThrow(/attestation format/)
    expect(() => verifyRegistration(a.create('c', { flags: UP | UV | AT | ED, extra: cbor(new Map<Cbor, Cbor>([['credProtect', 2]])) }), expected('c'))).not.toThrow()
    expect(() => verifyRegistration(a.create('c', { extra: Buffer.from([0]) }), expected('c'))).toThrow(/leftover/)
  })

  it('ES256 と名乗る P-256 以外の鍵は登録できない', () => {
    expect(() => verifyRegistration(new Authenticator('ES384').create('c'), expected('c'))).toThrow(/P-256/)
  })

  it('id と rawId が違う応答は通らない', () => {
    const a = new Authenticator()
    const response = a.create('c')
    expect(() => verifyRegistration({ ...response, rawId: 'AAAA' }, expected('c'))).toThrow(/rawId/)
  })
})

describe('decodeCbor', () => {
  it('重複したキー・不定長・入れ子の深すぎるものは投げる', () => {
    expect(() => decodeCbor(Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02]))).toThrow(/duplicate/)
    expect(() => decodeCbor(Buffer.from([0x9f, 0xff]))).toThrow(/indefinite/)
    expect(() => decodeCbor(Buffer.from([...Array(20).fill(0x81), 0x00]))).toThrow(/deeply/)
    expect(() => decodeCbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff]))).toThrow(/ended early|too large/)
  })
})
