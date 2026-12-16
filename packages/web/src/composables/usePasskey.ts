import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnError } from '@simplewebauthn/browser'
import type { PasskeyRegisteredResponse } from '@synapstor/shared'
import { ref } from 'vue'

import { api, isApiError } from '@/api'

/**
 * パスキーのログインと登録（@simplewebauthn/browser）。
 *
 * チャレンジは押す前に取っておく（prefetch）。iOS の Safari は、ボタンを押してから通信を挟んで
 * navigator.credentials を呼ぶと「利用者の操作から呼ばれていない」として拒むことがあるため、
 * 押したらすぐ認証器を呼べるようにしておく。チャレンジは serve で 5 分・1 回限りなので、
 * 4 分を過ぎた取り置きは使わずに取り直す（取り直す間はもう一度押してもらう）。
 */

const STALE_MS = 4 * 60 * 1000

export const passkeySupported = (): boolean => typeof window !== 'undefined' && browserSupportsWebAuthn()

/** 認証器・ブラウザ・serve のエラーを、画面に出す日本語にする。 */
export function passkeyErrorMessage(error: unknown): string {
  const name = error instanceof WebAuthnError ? (error.cause as Error | undefined)?.name ?? error.name : (error as Error | undefined)?.name
  if (error instanceof WebAuthnError && error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
    return 'この認証器のパスキーは登録済みです。別の端末か、パスワードマネージャーで試してください。'
  }
  if (name === 'NotAllowedError' || name === 'AbortError') return 'パスキーの操作を取りやめました（または時間切れ）。もう一度押してください。'
  if (name === 'SecurityError') return 'この URL ではパスキーを使えません。Synapstor の公開 URL（https）から開いてください。'
  if (name === 'InvalidStateError') return 'この認証器のパスキーは登録済みです。'
  if (isApiError(error)) return error.message
  return error instanceof Error ? error.message : String(error)
}

function prefetched<T>(load: () => Promise<T>) {
  let held: { value: T; at: number } | null = null
  const error = ref<unknown>(null)
  async function prefetch(): Promise<void> {
    held = null
    try {
      held = { value: await load(), at: Date.now() }
      error.value = null
    } catch (e) {
      error.value = e
    }
  }
  /** 新しい取り置きを 1 回だけ渡す（同じチャレンジを 2 回使わない）。無ければ null。 */
  function take(): T | null {
    const current = held
    held = null
    if (!current || Date.now() - current.at > STALE_MS) return null
    return current.value
  }
  return { prefetch, take, error }
}

export function usePasskeyLogin() {
  const options = prefetched(() => api().passkeyLoginOptions())
  const busy = ref(false)
  const message = ref<string | null>(null)

  /** ログインできたら true。 */
  async function login(): Promise<boolean> {
    const optionsJSON = options.take()
    if (!optionsJSON) {
      message.value = '準備しています。少し待ってからもう一度押してください。'
      void options.prefetch()
      return false
    }
    busy.value = true
    message.value = null
    try {
      const response = await startAuthentication({ optionsJSON })
      await api().passkeyLoginVerify(response)
      return true
    } catch (e) {
      message.value = passkeyErrorMessage(e)
      void options.prefetch()
      return false
    } finally {
      busy.value = false
    }
  }

  return { prefetch: options.prefetch, prefetchError: options.error, login, busy, message }
}

export function usePasskeyRegistration() {
  const options = prefetched(() => api().passkeyRegisterOptions())
  const busy = ref(false)
  const message = ref<string | null>(null)

  async function register(name?: string): Promise<PasskeyRegisteredResponse | null> {
    const optionsJSON = options.take()
    if (!optionsJSON) {
      message.value = '準備しています。少し待ってからもう一度押してください。'
      void options.prefetch()
      return null
    }
    busy.value = true
    message.value = null
    try {
      const response = await startRegistration({ optionsJSON })
      return await api().passkeyRegisterVerify(response, name?.trim() || undefined)
    } catch (e) {
      message.value = passkeyErrorMessage(e)
      return null
    } finally {
      busy.value = false
      // 次の登録（2 本目）に備えて取り直す。失敗したときもチャレンジは使い切っている
      void options.prefetch()
    }
  }

  return { prefetch: options.prefetch, prefetchError: options.error, register, busy, message }
}
