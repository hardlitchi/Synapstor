// リンクカード（decisions §48）の控えの写し。編集のプレビューは打つたびに描き直すので、URL ごとに少しのあいだ覚える。
// 控えはサーバーが書き込みの後に取るので、「まだ無い」は短く覚える（保存してしばらく後に開き直せば出るように）。
import type { LinkCardView } from '@synapstor/shared'

import { api } from '@/api'

const HIT_TTL_MS = 5 * 60_000
const MISS_TTL_MS = 15_000
const CHUNK = 50

const cache = new Map<string, { view: LinkCardView | null; at: number }>()
let enabled = true

export function linkCardsEnabled(): boolean {
  return enabled
}

/** 覚えている控えをすぐ返す（知らなければ undefined）。描き直しのたびに「読み込み中」を挟まないため。 */
export function peekLinkCard(url: string): LinkCardView | null | undefined {
  const hit = cache.get(url)
  if (!hit) return undefined
  return Date.now() - hit.at < (hit.view ? HIT_TTL_MS : MISS_TTL_MS) ? hit.view : undefined
}

/** urls の控えを引く。返り値は URL → 控え（無ければ null）。通信に失敗した分は返り値から外す。 */
export async function loadLinkCards(urls: string[]): Promise<Map<string, LinkCardView | null>> {
  const result = new Map<string, LinkCardView | null>()
  const missing: string[] = []
  for (const url of new Set(urls)) {
    const hit = peekLinkCard(url)
    if (hit !== undefined) result.set(url, hit)
    else missing.push(url)
  }
  for (let i = 0; i < missing.length; i += CHUNK) {
    const chunk = missing.slice(i, i + CHUNK)
    try {
      const res = await api().listLinkCards(chunk)
      enabled = res.enabled
      const found = new Map(res.items.map((item) => [item.url, item]))
      for (const url of chunk) {
        const view = found.get(url) ?? null
        cache.set(url, { view, at: Date.now() })
        result.set(url, view)
      }
    } catch {
      // 本文のほかの部分は描けるので投げない（そのカードはドメインだけのまま）
    }
  }
  return result
}

/** 取り直しを頼んだ後に、覚えている分を捨てる（次に描くときに引き直す）。 */
export function forgetLinkCards(urls: string[]): void {
  for (const url of urls) cache.delete(url)
}
