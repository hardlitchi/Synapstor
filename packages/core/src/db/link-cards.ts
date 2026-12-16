// リンクカードの控え（0025_link_cards、decisions §48）の読み書き。版の外の表示用の表。
import type { LinkCardRow, LinkCardRepository } from '../repositories.js'
import type { StatementCache } from './rows.js'

const COLUMNS = 'url_key, url, state, provider, site_name, title, description, author, error_code, fetched_at, expires_at, images, media'

export class SqliteLinkCardRepository implements LinkCardRepository {
  constructor(private readonly sql: StatementCache) {}

  getMany(urlKeys: string[]): LinkCardRow[] {
    if (urlKeys.length === 0) return []
    // IN の数は呼び手が LINK_CARD_QUERY_MAX で抑える。文の形が数ごとに変わるので StatementCache に溜まりすぎないよう 1 件ずつ引く
    const stmt = this.sql.get(`SELECT ${COLUMNS} FROM link_cards WHERE url_key = ?`)
    const out: LinkCardRow[] = []
    for (const key of new Set(urlKeys)) {
      const row = stmt.get(key) as LinkCardRow | undefined
      if (row) out.push(row)
    }
    return out
  }

  upsert(row: LinkCardRow): void {
    this.sql
      .get(
        `INSERT INTO link_cards (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (url_key) DO UPDATE SET url = excluded.url, state = excluded.state, provider = excluded.provider,
           site_name = excluded.site_name, title = excluded.title, description = excluded.description, author = excluded.author,
           error_code = excluded.error_code, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at,
           images = excluded.images, media = excluded.media`,
      )
      .run(row.url_key, row.url, row.state, row.provider, row.site_name, row.title, row.description, row.author, row.error_code, row.fetched_at, row.expires_at, row.images, row.media)
  }

  /** 控えから指されている画像・動画の sha256（置き場の prune が残すもの）。 */
  referencedMedia(): { images: Set<string>; videos: Set<string> } {
    const images = new Set<string>()
    const videos = new Set<string>()
    for (const row of this.sql.get(`SELECT images FROM link_cards WHERE images IS NOT NULL`).all() as Array<{ images: string }>) {
      try {
        for (const image of JSON.parse(row.images) as Array<{ sha256?: unknown; video?: unknown }>) {
          if (typeof image.sha256 === 'string') images.add(image.sha256)
          if (typeof image.video === 'string') videos.add(image.video)
        }
      } catch {
        // 壊れた行は指していないものとみなす
      }
    }
    return { images, videos }
  }

  /** 期限が before より前に切れた控えを消す（時間で失効する控え。0025 の頭書き）。消した数。 */
  deleteExpiredBefore(before: string): number {
    return Number(this.sql.get(`DELETE FROM link_cards WHERE expires_at < ?`).run(before).changes)
  }
}
