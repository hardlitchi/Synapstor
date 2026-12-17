// リンクカード（decisions §48）: 控えを読む・人が取り直す。取得そのものは link-cards/service.ts の列が行う。
// どちらも人だけ（エージェントは本文の URL を読めば足りる。外の文字をエージェントへ本文のように渡す道を作らない）。
import { LINK_CARD_QUERY_MAX, type LinkCardsRefreshResponse, type LinkCardsResponse, type Principal } from '@synapstor/shared'
import { forbidden, validationFailed } from '../errors.js'
import type { CoreKernel } from '../kernel.js'
import { resolveNode } from '../resolve.js'
import { assertPrincipal } from '../helpers.js'

/** 同じノードの取り直しは 1 分に 1 回（押し続けて外へ連打させない）。 */
const REFRESH_INTERVAL_MS = 60_000
const lastRefresh = new WeakMap<CoreKernel, Map<string, number>>()

function assertHuman(principal: Principal): void {
  if (principal.role !== 'human') throw forbidden('リンクカードは Web の画面の機能です', 'Link cards are rendered by the web UI only. Read the URL in the node body instead.')
}

export function listLinkCards(k: CoreKernel, principal: Principal, urls: string[]): LinkCardsResponse {
  assertPrincipal(principal)
  assertHuman(principal)
  if (urls.length > LINK_CARD_QUERY_MAX) {
    throw validationFailed(`一度に問い合わせられるのは ${LINK_CARD_QUERY_MAX} 件までです`, [{ path: 'url', message: `max ${LINK_CARD_QUERY_MAX}` }], `Send at most ${LINK_CARD_QUERY_MAX} url parameters.`)
  }
  return { items: k.linkCards.list(urls), enabled: k.linkCards.enabled }
}

export function refreshLinkCards(k: CoreKernel, principal: Principal, ref: string): LinkCardsRefreshResponse {
  assertPrincipal(principal)
  assertHuman(principal)
  const node = resolveNode(k, ref)
  const marks = lastRefresh.get(k) ?? new Map<string, number>()
  lastRefresh.set(k, marks)
  const now = k.clock.now().getTime()
  const last = marks.get(node.id)
  if (last !== undefined && now - last < REFRESH_INTERVAL_MS) return { queued: 0 }
  marks.set(node.id, now)
  return { queued: k.linkCards.enqueueNode(node.id, true) }
}
