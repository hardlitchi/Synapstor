/*! Adapted from SimpleWebAuthn, Copyright (c) 2020 Matthew Miller. @license MIT (licenses/simplewebauthn.txt) */
// パスキーの登録・ログインでブラウザの WebAuthn を呼ぶ薄い包み（@simplewebauthn/browser の置き換え）。
// serve は options を JSON（バイト列は base64url）で返すので、ここでバイト列に直して
// navigator.credentials に渡し、返ってきた資格情報をまた base64url の JSON に戻すだけ。

/**
 * serve の verify に送る形。名前と項目は WebAuthn L3 の RegistrationResponseJSON に合わせている
 * （serve 側の検証がこの形で読むため）。lib.dom には options の JSON 型しかないので、ここで持つ。
 */
export interface RegistrationResponseJSON {
  id: string
  rawId: string
  response: {
    clientDataJSON: string
    attestationObject: string
    authenticatorData?: string
    transports?: AuthenticatorTransport[]
    publicKeyAlgorithm?: number
    publicKey?: string
  }
  authenticatorAttachment?: AuthenticatorAttachment
  clientExtensionResults: AuthenticationExtensionsClientOutputs
  type: PublicKeyCredentialType
}

export interface AuthenticationResponseJSON {
  id: string
  rawId: string
  response: {
    clientDataJSON: string
    authenticatorData: string
    signature: string
    userHandle?: string
  }
  authenticatorAttachment?: AuthenticatorAttachment
  clientExtensionResults: AuthenticationExtensionsClientOutputs
  type: PublicKeyCredentialType
}

/** 認証器が「この端末のパスキーは登録済み」と断ったとき（excludeCredentials に当たった）に投げる。 */
export class PasskeyAlreadyRegisteredError extends Error {
  constructor(cause: unknown) {
    super('この認証器のパスキーは登録済みです。', { cause })
    this.name = 'PasskeyAlreadyRegisteredError'
  }
}

export function browserSupportsWebAuthn(): boolean {
  return typeof globalThis.PublicKeyCredential === 'function'
}

function fromBase64URL(value: string): ArrayBuffer {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '='))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

function toBase64URL(buffer: ArrayBuffer): string {
  let binary = ''
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function toDescriptor(descriptor: PublicKeyCredentialDescriptorJSON): PublicKeyCredentialDescriptor {
  return { type: descriptor.type as PublicKeyCredentialType, id: fromBase64URL(descriptor.id), transports: descriptor.transports as AuthenticatorTransport[] | undefined }
}

function attachment(value: string | null): AuthenticatorAttachment | undefined {
  return value === 'platform' || value === 'cross-platform' ? value : undefined
}

/**
 * 同時に 2 つの儀式を走らせない。前のものが残っていると、Safari は次の呼び出しを
 * 「処理中」として断るので、新しく始めるときに前のものを取り消す。
 */
let pending: AbortController | null = null
function freshSignal(): AbortSignal {
  pending?.abort(new DOMException('新しいパスキーの操作を始めたため取り消しました', 'AbortError'))
  pending = new AbortController()
  return pending.signal
}

/**
 * パスワードマネージャーの拡張機能が L3 のメソッドを中途半端に実装していることがあるので、
 * 任意の項目は取れなければ省く（serve の検証は attestationObject だけで足りる）。
 */
function optional<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

export async function startRegistration(optionsJSON: PublicKeyCredentialCreationOptionsJSON): Promise<RegistrationResponseJSON> {
  if (!browserSupportsWebAuthn()) throw new Error('このブラウザはパスキーに対応していません')
  const publicKey: PublicKeyCredentialCreationOptions = {
    ...(optionsJSON as unknown as PublicKeyCredentialCreationOptions),
    challenge: fromBase64URL(optionsJSON.challenge),
    user: { ...optionsJSON.user, id: fromBase64URL(optionsJSON.user.id) },
    excludeCredentials: optionsJSON.excludeCredentials?.map(toDescriptor),
  }
  let credential: Credential | null
  try {
    credential = await navigator.credentials.create({ publicKey, signal: freshSignal() })
  } catch (error) {
    // excludeCredentials を渡しているときの InvalidStateError は「この認証器は登録済み」の意味（WebAuthn §6.3.2）
    if ((error as Error | undefined)?.name === 'InvalidStateError' && publicKey.excludeCredentials?.length) {
      throw new PasskeyAlreadyRegisteredError(error)
    }
    throw error
  }
  if (!(credential instanceof PublicKeyCredential)) throw new Error('パスキーの登録が完了しませんでした')
  const response = credential.response as AuthenticatorAttestationResponse
  const publicKeyBytes = optional(() => response.getPublicKey?.())
  const authenticatorData = optional(() => response.getAuthenticatorData?.())
  return {
    id: credential.id,
    rawId: toBase64URL(credential.rawId),
    response: {
      clientDataJSON: toBase64URL(response.clientDataJSON),
      attestationObject: toBase64URL(response.attestationObject),
      transports: optional(() => response.getTransports?.()) as AuthenticatorTransport[] | undefined,
      publicKeyAlgorithm: optional(() => response.getPublicKeyAlgorithm?.()),
      publicKey: publicKeyBytes ? toBase64URL(publicKeyBytes) : undefined,
      authenticatorData: authenticatorData ? toBase64URL(authenticatorData) : undefined,
    },
    authenticatorAttachment: attachment(credential.authenticatorAttachment),
    clientExtensionResults: credential.getClientExtensionResults(),
    type: credential.type as PublicKeyCredentialType,
  }
}

export async function startAuthentication(optionsJSON: PublicKeyCredentialRequestOptionsJSON): Promise<AuthenticationResponseJSON> {
  if (!browserSupportsWebAuthn()) throw new Error('このブラウザはパスキーに対応していません')
  const publicKey: PublicKeyCredentialRequestOptions = {
    ...(optionsJSON as unknown as PublicKeyCredentialRequestOptions),
    challenge: fromBase64URL(optionsJSON.challenge),
    // 空の配列は「どれでもよい」ではなく「どれも許さない」と読むブラウザがあるので、空なら渡さない
    allowCredentials: optionsJSON.allowCredentials?.length ? optionsJSON.allowCredentials.map(toDescriptor) : undefined,
  }
  const credential = await navigator.credentials.get({ publicKey, signal: freshSignal() })
  if (!(credential instanceof PublicKeyCredential)) throw new Error('パスキーのログインが完了しませんでした')
  const response = credential.response as AuthenticatorAssertionResponse
  return {
    id: credential.id,
    rawId: toBase64URL(credential.rawId),
    response: {
      clientDataJSON: toBase64URL(response.clientDataJSON),
      authenticatorData: toBase64URL(response.authenticatorData),
      signature: toBase64URL(response.signature),
      userHandle: response.userHandle ? toBase64URL(response.userHandle) : undefined,
    },
    authenticatorAttachment: attachment(credential.authenticatorAttachment),
    clientExtensionResults: credential.getClientExtensionResults(),
    type: credential.type as PublicKeyCredentialType,
  }
}
