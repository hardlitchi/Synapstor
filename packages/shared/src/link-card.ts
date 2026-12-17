// リンクカード（decisions §48）の型と上限。本文で URL だけの段落に出す、外のページのサイト名・題名・説明。
// 中身は外のページの文字なので信用しない。画面は文字だけで描き、href は本文の URL だけを使う。

/** 取得した結果。blocked は LAN 宛て・許していないポートなど、取りに行かなかったもの。 */
export const LINK_CARD_STATES = ['ok', 'failed', 'blocked'] as const
export type LinkCardState = (typeof LINK_CARD_STATES)[number]

/** og = ページの OGP・title。x・youtube は宛先をコードに固定した oEmbed（ページの OGP がログイン壁などで取れないため）。 */
export const LINK_CARD_PROVIDERS = ['og', 'x', 'youtube'] as const
export type LinkCardProvider = (typeof LINK_CARD_PROVIDERS)[number]

export const LINK_CARD_TEXT_MAX = { site_name: 60, title: 200, description: 300, author: 80 } as const

/** 一度に問い合わせられる URL の数（本文 1 枚の上限 20 と、書き出しで数ノードをまとめる分）。 */
export const LINK_CARD_QUERY_MAX = 100

/** カードに出す画像（サーバーの置き場から配る。外の URL は渡さない）。 */
export interface LinkCardImage {
  /** `/api/link-cards/images/<sha256>`。 */
  url: string
  width: number
  height: number
  /**
   * この画像が表紙の動画（X の投稿の動画・GIF、decisions §48 の 2026-12-08 の追記）。`/api/link-cards/videos/<sha256>`。
   * 無い・取れなかったものは null（表紙に ▶ を重ねて元のサイトへ送る）。
   */
  video_url: string | null
  /** GIF（X は mp4 に変えて配る）。音が無いので画面は消音・繰り返しで流す。 */
  loop: boolean
}

/** X の動画 1 本の上限（利用者の選択、2026-12-08）。超える動画は表紙だけにする。 */
export const LINK_CARD_VIDEO_MAX_BYTES = 25 * 1024 * 1024

/** 1 枚のカードの画像の数の上限（X の投稿の写真は最大 4 枚）。 */
export const LINK_CARD_IMAGES_MAX = 4

export interface LinkCardView {
  /** 問い合わせた URL（本文に書かれたまま）。 */
  url: string
  state: LinkCardState
  provider: LinkCardProvider
  site_name: string | null
  title: string | null
  description: string | null
  author: string | null
  fetched_at: string
  /** 画像（OGP 画像・投稿の写真・動画の表紙）。無ければ空。 */
  images: LinkCardImage[]
  /** 投稿の中身の種類。video なら images は表紙で、動画を取り込めたもの（video_url）はその場で、YouTube は埋め込みのプレーヤーで再生する。 */
  media: 'photo' | 'video' | null
}

/** GET /api/link-cards?url=…&url=…（控えを返すだけで、取りに行かない）。控えの無い URL は入らない。 */
export interface LinkCardsResponse {
  items: LinkCardView[]
  /** サーバーで取得が止めてある（SYNAPSTOR_LINK_CARDS=off）。画面はドメインだけのカードにする。 */
  enabled: boolean
}

/** POST /api/link-cards/refresh（人の Cookie だけ）。そのノードの head のカードを取り直す。 */
export interface LinkCardsRefreshRequest {
  node_id: string
}

export interface LinkCardsRefreshResponse {
  /** 取得の列に積んだ数（期限内のものも取り直す）。 */
  queued: number
}
