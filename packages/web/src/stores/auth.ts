import type { AuthMeResponse } from '@synapstor/shared'
import { defineStore } from 'pinia'
import { ref } from 'vue'

import { api, isApiError, onUnauthenticated } from '@/api'

/**
 * ログインの状態。
 *
 * 人のログインはパスキー（decisions §14）。パスワードは持たない。serve が出す 1 回限りのログイン URL は
 * 初期設定と復旧のためのもので、外（リバースプロキシ越し）から開くと「パスキーの登録しかできない」
 * セッション（scope: enroll）になる。その間は画面を「パスキーを登録」に固定する。
 *
 * - checking: 起動直後、/api/auth/me の返事待ち
 * - in: ログイン済み
 * - enroll: 外からチケットで入った直後。パスキーを登録するまでほかの画面は出さない
 * - out: 401。ログインの画面（パスキーでログイン・ログイン URL の案内）を出す
 * - unreachable: serve につながらない（止まっている・別のポート）
 */
export type AuthState = 'checking' | 'in' | 'enroll' | 'out' | 'unreachable'

export const useAuthStore = defineStore('auth', () => {
  const state = ref<AuthState>('checking')
  const me = ref<AuthMeResponse | null>(null)
  const message = ref<string | null>(null)

  async function check(): Promise<void> {
    try {
      me.value = await api().me()
      state.value = me.value.scope === 'enroll' ? 'enroll' : 'in'
      message.value = null
    } catch (e) {
      me.value = null
      if (isApiError(e, 'UNAUTHENTICATED')) {
        state.value = 'out'
      } else {
        state.value = 'unreachable'
        message.value = e instanceof Error ? e.message : String(e)
      }
    }
  }

  async function logout(): Promise<void> {
    try {
      await api().logout()
    } finally {
      me.value = null
      state.value = 'out'
    }
  }

  // 使っている途中で Cookie が切れた（30 日放置・別のタブでログアウト）ときも、同じ案内に移る
  onUnauthenticated(() => {
    me.value = null
    state.value = 'out'
  })

  return { state, me, message, check, logout }
})
