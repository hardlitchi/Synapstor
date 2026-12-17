// 経路の処理が共通に使う小さな道具（本文の読み取り・クエリの検査・id の検査・人だけの関所）。
// どれも app の状態を持たない純粋な関数なので、AppContext ではなくここに置く。requireHumanCookie は「人の Cookie だけ」の関所。
import { isUlid, SynapstorError } from '@synapstor/shared'
import type { Context } from 'hono'

import type { AuthContext } from '../auth.js'
import type { AppEnv } from '../context.js'
import { invalidRequest, issuesOf } from '../errors.js'

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readJson(c: Context<AppEnv>, allowEmpty = false): Promise<unknown> {
  const text = await c.req.text()
  if (text.trim() === '') {
    if (allowEmpty) return {}
    throw invalidRequest('本文が空です', [{ path: '(root)', message: 'JSON body required' }])
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw invalidRequest('本文が JSON ではありません', [{ path: '(root)', message: 'invalid JSON' }])
  }
}

export function parseQuery<T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> } } }, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw invalidRequest('クエリが不正です', issuesOf(result.error))
  return result.data
}

/** `:id` は ULID だけ（パスでの参照は一覧の path_prefix か MCP の ref、api.md）。 */
export function requireUlid(value: string, what: string): string {
  if (!isUlid(value)) {
    throw new SynapstorError('NOT_FOUND', `${what}「${value}」が見つかりません`, 'Use the ULID id. To look up by path, use GET /api/nodes?path_prefix=.', {
      did_you_mean: [],
    })
  }
  return value
}

export function requireHuman(auth: AuthContext): void {
  if (auth.principal.role !== 'human') {
    throw new SynapstorError('FORBIDDEN', 'この操作は人だけができます', 'Ask a human to do this in the web UI.')
  }
}

/** 人のトークン（Cookie でない）で呼ばれたときの断りの文言。 */
export interface WebOnlyRefusal {
  message: string
  hint: string
  /** 人でない（エージェントの）ときも同じ文言で断る。省略時は requireHuman の文言（「この操作は人だけができます」）。 */
  forAgentsToo?: boolean
}

const WEB_ONLY: WebOnlyRefusal = { message: 'この操作は Web 画面からだけできます', hint: 'Open the Synapstor web UI.' }

/**
 * 人の Cookie（Web のセッション）だけに許す操作の関所。どちらも 403 FORBIDDEN。人のトークンが漏れても、それだけでは
 * 承認・復元・保護・共有などができないようにするため（decisions §7, §14）。経路ごとに `via !== 'cookie'` を写すと、
 * どれか 1 つだけ緩んでも気づけないので、検査はここ 1 か所にして、経路は文言だけを渡す。
 */
export function requireHumanCookie(auth: AuthContext, refusal: WebOnlyRefusal = WEB_ONLY): AuthContext {
  if (refusal.forAgentsToo && auth.principal.role !== 'human') throw new SynapstorError('FORBIDDEN', refusal.message, refusal.hint)
  requireHuman(auth)
  if (auth.via !== 'cookie') throw new SynapstorError('FORBIDDEN', refusal.message, refusal.hint)
  return auth
}

/** 手元で試すためのループバックの URL か（http でも OAuth とパスキーを試せる）。 */
export function isLoopbackUrl(url: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)
}
