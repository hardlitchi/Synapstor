import type { FileRecord } from '@synapstor/shared'

import { api } from '@/api'
import { chunkIds } from '@/render/attachments'

/**
 * 添付のメタデータ（kind・mime・name など）の写し。
 *
 * 本文は打つたびに描き直す（編集のプレビュー）ので、描くたびに GET /api/files?ids= を飛ばすと
 * 1 文字ごとに問い合わせが出る。id ごとに少しのあいだ覚えておき、まだ知らない id だけを引く。
 * 長く覚えないのは、別の人が保管済みにしたことを、開き直したときには映したいため。
 * 「無い」（引けなかった）ことも覚える。無い id を何度も尋ねて、壊れた本文で問い合わせが続かないように。
 */

const TTL_MS = 60_000

const cache = new Map<string, { record: FileRecord | null; at: number }>()

/** 上げた直後のファイルを入れておく（プレビューがすぐ描けるように。上げた応答にメタが全部ある）。 */
export function primeFileMeta(record: FileRecord): void {
  cache.set(record.id, { record, at: Date.now() })
}

/**
 * 覚えているメタをすぐ返す（まだ知らなければ undefined）。編集のプレビューは描き直すたびに部品を
 * 載せ直すので、知っているものは「読み込み中」を挟まずに描き、画像のちらつきを出さないため。
 */
export function peekFileMeta(id: string): FileRecord | null | undefined {
  const hit = cache.get(id)
  return hit && Date.now() - hit.at < TTL_MS ? hit.record : undefined
}

/**
 * ids のメタを引く。返り値は id → メタ（無ければ null）。
 * 引けなかったとき（通信の失敗）は、その分を null にせず返り値から外す（「見つかりません」と言い切らないため）。
 */
export async function loadFileMeta(ids: string[]): Promise<Map<string, FileRecord | null>> {
  const now = Date.now()
  const result = new Map<string, FileRecord | null>()
  const missing: string[] = []
  for (const id of new Set(ids)) {
    const hit = cache.get(id)
    if (hit && now - hit.at < TTL_MS) result.set(id, hit.record)
    else missing.push(id)
  }
  await Promise.all(
    chunkIds(missing).map(async (chunk) => {
      try {
        const { items } = await api().listFiles(chunk)
        const found = new Map(items.map((item) => [item.id, item]))
        for (const id of chunk) {
          const record = found.get(id) ?? null
          cache.set(id, { record, at: Date.now() })
          result.set(id, record)
        }
      } catch {
        // 画面のほかの部分は描けるので、ここで投げない（その添付は「読み込めません」になる）
      }
    }),
  )
  return result
}
