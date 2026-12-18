/*! Adapted from SimpleWebAuthn, Copyright (c) 2020 Matthew Miller. @license MIT (licenses/simplewebauthn.txt) */
// WebAuthn の options を作り、登録（attestation）と認証（assertion）の応答を確かめる（@simplewebauthn/server の置き換え）。
// Synapstor が受けるのは attestation none・ES256 / RS256 だけなので、要るのは最小の CBOR と authenticatorData の読み取り、
// COSE の鍵から node:crypto の公開鍵を作って署名を確かめることだけ。手順は WebAuthn L3 §7.1・§7.2 の順に並べてある。
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify, type KeyObject } from 'node:crypto'

// --- 型（WebAuthn L3 の JSON 形。ブラウザの webauthn.ts と同じ形） ---------------------------------

export type AuthenticatorTransport = 'ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb'

export interface RegistrationResponseJSON {
  id: string
  rawId: string
  type: string
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] }
  clientExtensionResults?: unknown
  authenticatorAttachment?: string
}

export interface AuthenticationResponseJSON {
  id: string
  rawId: string
  type: string
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle?: string }
  clientExtensionResults?: unknown
  authenticatorAttachment?: string
}

interface CredentialDescriptorJSON {
  id: string
  type: 'public-key'
  transports?: AuthenticatorTransport[]
}

export interface PublicKeyCredentialCreationOptionsJSON {
  challenge: string
  rp: { name: string; id: string }
  user: { id: string; name: string; displayName: string }
  pubKeyCredParams: { alg: number; type: 'public-key' }[]
  timeout: number
  attestation: 'none'
  excludeCredentials: CredentialDescriptorJSON[]
  authenticatorSelection: { residentKey: 'required'; requireResidentKey: true; userVerification: 'required' }
  extensions: { credProps: true }
  hints: string[]
}

export interface PublicKeyCredentialRequestOptionsJSON {
  challenge: string
  rpId: string
  allowCredentials: CredentialDescriptorJSON[]
  userVerification: 'required'
  timeout: number
}

/** 受け付ける署名方式。ES256 と RS256（Windows Hello）。EdDSA は対応する認証器が少なく、検証の経路を増やすだけなので外す。 */
export const COSE_ES256 = -7
export const COSE_RS256 = -257
export const SUPPORTED_ALGORITHMS = [COSE_ES256, COSE_RS256] as const

// --- options ------------------------------------------------------------------------------

/** チャレンジは 32 バイトの乱数（推測できない長さ。WebAuthn §13.4.3 は 16 バイト以上を求める）。 */
function newChallenge(): string {
  return randomBytes(32).toString('base64url')
}

export function registrationOptions(input: {
  rpName: string
  rpId: string
  userName: string
  userHandle: string
  exclude: { id: string; transports: string[] }[]
  timeout: number
}): PublicKeyCredentialCreationOptionsJSON {
  return {
    challenge: newChallenge(),
    rp: { name: input.rpName, id: input.rpId },
    user: { id: input.userHandle, name: input.userName, displayName: input.userName },
    pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ alg, type: 'public-key' as const })),
    timeout: input.timeout,
    attestation: 'none',
    excludeCredentials: input.exclude.map((c) => ({ id: c.id, type: 'public-key' as const, transports: c.transports as AuthenticatorTransport[] })),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    extensions: { credProps: true },
    hints: [],
  }
}

export function authenticationOptions(input: { rpId: string; timeout: number }): PublicKeyCredentialRequestOptionsJSON {
  // allowCredentials は空（発見可能な資格情報だけを使う。未ログインの相手に資格情報の ID を見せない）
  return { challenge: newChallenge(), rpId: input.rpId, allowCredentials: [], userVerification: 'required', timeout: input.timeout }
}

// --- 最小の CBOR --------------------------------------------------------------------------

type CborValue = number | bigint | string | Uint8Array | boolean | null | undefined | CborValue[] | Map<CborValue, CborValue>

/** 認証器が送ってくる長さの上限は小さいので、入れ子と要素数に上限を付けて、細工した入力で手間取らないようにする。 */
const CBOR_MAX_DEPTH = 8
const CBOR_MAX_ITEMS = 1024

/**
 * CTAP2 の正規形 CBOR（長さが確定しているもの）だけを読む。不定長・タグ・浮動小数は使われないので投げる。
 * 戻り値の end は読み終えた位置（authenticatorData の中で COSE の鍵がどこで終わるかを知るため）。
 */
export function decodeCbor(bytes: Uint8Array, start = 0, depth = 0): { value: CborValue; end: number } {
  if (depth > CBOR_MAX_DEPTH) throw new Error('CBOR is nested too deeply')
  let at = start
  const need = (n: number) => {
    if (at + n > bytes.length) throw new Error('CBOR ended early')
  }
  need(1)
  const head = bytes[at++]!
  const major = head >> 5
  const info = head & 0x1f
  let length: number | bigint
  if (info < 24) length = info
  else if (info === 24) {
    need(1)
    length = bytes[at++]!
  } else if (info === 25) {
    need(2)
    length = (bytes[at]! << 8) | bytes[at + 1]!
    at += 2
  } else if (info === 26) {
    need(4)
    length = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0)
    at += 4
  } else if (info === 27) {
    need(8)
    length = new DataView(bytes.buffer, bytes.byteOffset + at, 8).getBigUint64(0)
    at += 8
  } else throw new Error('indefinite-length CBOR is not supported')

  const count = (): number => {
    if (typeof length === 'bigint' || length > CBOR_MAX_ITEMS) throw new Error('CBOR item is too large')
    return length
  }
  switch (major) {
    case 0:
      return { value: typeof length === 'bigint' ? length : length, end: at }
    case 1:
      return { value: typeof length === 'bigint' ? -1n - length : -1 - length, end: at }
    case 2:
    case 3: {
      if (typeof length === 'bigint' || length > bytes.length) throw new Error('CBOR ended early')
      need(length)
      const slice = bytes.subarray(at, at + length)
      return { value: major === 2 ? slice : new TextDecoder('utf-8', { fatal: true }).decode(slice), end: at + length }
    }
    case 4: {
      const items: CborValue[] = []
      const n = count()
      for (let k = 0; k < n; k++) {
        const item = decodeCbor(bytes, at, depth + 1)
        items.push(item.value)
        at = item.end
      }
      return { value: items, end: at }
    }
    case 5: {
      const map = new Map<CborValue, CborValue>()
      const n = count()
      for (let k = 0; k < n; k++) {
        const key = decodeCbor(bytes, at, depth + 1)
        const value = decodeCbor(bytes, key.end, depth + 1)
        if (map.has(key.value)) throw new Error('CBOR map has a duplicate key')
        map.set(key.value, value.value)
        at = value.end
      }
      return { value: map, end: at }
    }
    case 7:
      if (info === 20) return { value: false, end: at }
      if (info === 21) return { value: true, end: at }
      if (info === 22) return { value: null, end: at }
      if (info === 23) return { value: undefined, end: at }
      throw new Error('CBOR floats and simple values are not supported')
    default:
      throw new Error('CBOR tags are not supported')
  }
}

// --- 公開鍵（COSE_Key） --------------------------------------------------------------------

/** COSE_Key（RFC 9053）から node:crypto の公開鍵を作る。受け付ける方式でなければ投げる。 */
export function coseToPublicKey(cose: Uint8Array): { key: KeyObject; alg: number } {
  const { value, end } = decodeCbor(cose)
  if (!(value instanceof Map) || end !== cose.length) throw new Error('credential public key is not a COSE map')
  const kty = value.get(1)
  const alg = value.get(3)
  const bytes = (label: number): string => {
    const v = value.get(label)
    if (!(v instanceof Uint8Array)) throw new Error(`COSE key parameter ${label} is missing`)
    return Buffer.from(v).toString('base64url')
  }
  if (alg === COSE_ES256) {
    // EC2・P-256 だけ。ほかの曲線を混ぜられないように kty と crv も確かめる
    if (kty !== 2 || value.get(-1) !== 1) throw new Error('ES256 key must be EC2 on P-256')
    return { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: bytes(-2), y: bytes(-3) }, format: 'jwk' }), alg }
  }
  if (alg === COSE_RS256) {
    if (kty !== 3) throw new Error('RS256 key must be RSA')
    return { key: createPublicKey({ key: { kty: 'RSA', n: bytes(-1), e: bytes(-2) }, format: 'jwk' }), alg }
  }
  throw new Error(`unsupported public key algorithm ${String(alg)}`)
}

// --- 応答の検証 ----------------------------------------------------------------------------

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_BE = 0x08
const FLAG_BS = 0x10
const FLAG_AT = 0x40
const FLAG_ED = 0x80

interface AuthenticatorData {
  rpIdHash: Uint8Array
  flags: number
  counter: number
  credentialId?: Uint8Array
  /** COSE_Key の原文（保存はこのバイト列のまま）。 */
  credentialPublicKey?: Uint8Array
}

/** authenticatorData（WebAuthn §6.1）を読む。余りのバイトがあれば投げる（細工を見逃さないため）。 */
function parseAuthenticatorData(data: Uint8Array): AuthenticatorData {
  if (data.length < 37) throw new Error('authenticator data is too short')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const flags = data[32]!
  const parsed: AuthenticatorData = { rpIdHash: data.subarray(0, 32), flags, counter: view.getUint32(33) }
  let at = 37
  if (flags & FLAG_AT) {
    if (data.length < at + 18) throw new Error('attested credential data is too short')
    at += 16 // AAGUID（attestation none では使わない）
    const idLength = view.getUint16(at)
    at += 2
    if (idLength === 0 || idLength > 1023 || data.length < at + idLength) throw new Error('credential ID length is invalid')
    parsed.credentialId = data.subarray(at, at + idLength)
    at += idLength
    const key = decodeCbor(data, at)
    parsed.credentialPublicKey = data.subarray(at, key.end)
    at = key.end
  }
  if (flags & FLAG_ED) at = decodeCbor(data, at).end
  if (at !== data.length) throw new Error('authenticator data has leftover bytes')
  return parsed
}

function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest()
}

function base64url(value: unknown, what: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(value)) throw new Error(`${what} is not base64url`)
  return Buffer.from(value, 'base64url')
}

interface Expected {
  challenge: string
  origins: string[]
  rpId: string
}

/** clientDataJSON（§5.8.1）の type・challenge・origin を確かめる。 */
function checkClientData(encoded: unknown, type: 'webauthn.create' | 'webauthn.get', expected: Expected): Buffer {
  const raw = base64url(encoded, 'clientDataJSON')
  let data: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown; topOrigin?: unknown; tokenBinding?: unknown }
  try {
    data = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('clientDataJSON is not JSON')
  }
  if (data.type !== type) throw new Error(`unexpected client data type ${String(data.type)}`)
  // チャレンジは文字列で比べる（どちらも base64url。時間差で漏れて困る値ではないが、長さを揃えてから比べる）
  const challenge = typeof data.challenge === 'string' ? Buffer.from(data.challenge) : Buffer.alloc(0)
  const want = Buffer.from(expected.challenge)
  if (challenge.length !== want.length || !timingSafeEqual(challenge, want)) throw new Error('unexpected challenge')
  if (typeof data.origin !== 'string' || !expected.origins.includes(data.origin)) throw new Error(`unexpected origin ${String(data.origin)}`)
  // iframe の中からの儀式は受けない（Synapstor は自分のページからしか呼ばない）
  if (data.crossOrigin === true || data.topOrigin !== undefined) throw new Error('cross-origin ceremonies are not accepted')
  if (data.tokenBinding !== undefined) {
    const status = (data.tokenBinding as { status?: unknown } | null)?.status
    if (status !== 'present' && status !== 'supported' && status !== 'not-supported' && status !== 'notSupported') throw new Error('unexpected token binding')
  }
  return raw
}

/** rpIdHash・ユーザーの存在と検証・バックアップのフラグを確かめる（§7.1 手順 13〜17、§7.2 手順 15〜18）。 */
function checkAuthenticatorFlags(auth: AuthenticatorData, rpId: string): void {
  const want = sha256(rpId)
  if (auth.rpIdHash.length !== 32 || !timingSafeEqual(Buffer.from(auth.rpIdHash), want)) throw new Error('RP ID hash does not match')
  if (!(auth.flags & FLAG_UP)) throw new Error('user was not present')
  // ユーザー検証（生体認証・PIN）を必須にする。端末に触れるだけでは通さない
  if (!(auth.flags & FLAG_UV)) throw new Error('user was not verified')
  if (auth.flags & FLAG_BS && !(auth.flags & FLAG_BE)) throw new Error('backup state is set on a credential that cannot be backed up')
}

function sameId(response: { id?: unknown; rawId?: unknown; type?: unknown }): string {
  if (typeof response.id !== 'string' || response.id === '') throw new Error('credential ID is missing')
  if (response.id !== response.rawId) throw new Error('credential ID and rawId differ')
  if (response.type !== 'public-key') throw new Error(`unexpected credential type ${String(response.type)}`)
  return response.id
}

export interface VerifiedRegistration {
  /** base64url の資格情報 ID。 */
  credentialId: string
  /** COSE_Key のバイト列（保存してログインの検証に使う）。 */
  publicKey: Uint8Array
  counter: number
  backedUp: boolean
}

/**
 * 登録の応答を確かめる（§7.1）。attestation は none だけを受ける。options で none を求めると、
 * ブラウザは認証器の attestation を none に置き換えて返す（§5.4.7）ので、ほかの形式は来ない前提でよい。
 * 認証器の機種を確かめる理由が無いので、ほかの形式の証明書の検証は持たない。
 */
export function verifyRegistration(response: RegistrationResponseJSON, expected: Expected): VerifiedRegistration {
  if (!response || typeof response !== 'object' || !response.response || typeof response.response !== 'object') throw new Error('registration response is malformed')
  const id = sameId(response)
  checkClientData(response.response.clientDataJSON, 'webauthn.create', expected)

  const attestation = decodeCbor(base64url(response.response.attestationObject, 'attestationObject'))
  if (!(attestation.value instanceof Map)) throw new Error('attestation object is not a map')
  const fmt = attestation.value.get('fmt')
  const attStmt = attestation.value.get('attStmt')
  const authData = attestation.value.get('authData')
  if (fmt !== 'none') throw new Error(`unsupported attestation format ${String(fmt)}`)
  if (!(attStmt instanceof Map) || attStmt.size > 0) throw new Error('none attestation must have an empty statement')
  if (!(authData instanceof Uint8Array)) throw new Error('authenticator data is missing')

  const auth = parseAuthenticatorData(authData)
  checkAuthenticatorFlags(auth, expected.rpId)
  if (!auth.credentialId || !auth.credentialPublicKey) throw new Error('attested credential data is missing')
  // 応答の id と、認証器が authenticatorData に入れた ID が同じであること
  if (Buffer.from(auth.credentialId).toString('base64url') !== id.replace(/=+$/, '')) throw new Error('credential ID does not match authenticator data')
  coseToPublicKey(auth.credentialPublicKey) // 受け付ける方式か、鍵として読めるかをここで確かめる
  return {
    credentialId: Buffer.from(auth.credentialId).toString('base64url'),
    publicKey: Uint8Array.from(auth.credentialPublicKey),
    counter: auth.counter,
    backedUp: !!(auth.flags & FLAG_BS),
  }
}

/**
 * 認証の応答を確かめる（§7.2）。通れば認証器のカウンタを返す。
 * カウンタが進んだかの判定はここではしない（core の recordUse が比べて書くのを 1 文で行う）。
 */
export function verifyAuthentication(response: AuthenticationResponseJSON, expected: Expected, storedPublicKey: Uint8Array): { counter: number } {
  if (!response || typeof response !== 'object' || !response.response || typeof response.response !== 'object') throw new Error('authentication response is malformed')
  sameId(response)
  const clientData = checkClientData(response.response.clientDataJSON, 'webauthn.get', expected)
  const authData = base64url(response.response.authenticatorData, 'authenticatorData')
  const signature = base64url(response.response.signature, 'signature')
  if (response.response.userHandle !== undefined && typeof response.response.userHandle !== 'string') throw new Error('userHandle is not a string')

  const auth = parseAuthenticatorData(authData)
  checkAuthenticatorFlags(auth, expected.rpId)
  const { key } = coseToPublicKey(storedPublicKey)
  // 署名の対象は authenticatorData ‖ SHA-256(clientDataJSON)。ES256 は DER の署名、RS256 は PKCS#1 v1.5（node の既定）
  const signed = Buffer.concat([authData, sha256(clientData)])
  if (!verify('sha256', signed, key, signature)) throw new Error('signature is invalid')
  return { counter: auth.counter }
}
