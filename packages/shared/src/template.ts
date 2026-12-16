/**
 * テンプレートからノードを作る（decisions §59）。タグ `template` を付けたノードが雛形で、
 * 中の `{{date}}` などをその日の値に置き換えて写す。Web（ブラウザ）と core（create_node の from_template）が
 * 同じ関数を使い、人とエージェントで写した結果がずれないようにする。
 */

/** 雛形の印。名前空間を付けないのは、人がタグ欄に打つ語として短く覚えやすくするため。 */
export const TEMPLATE_TAG = 'template'

/**
 * 写した先のパスの型を本文に書く印（`<!-- template-path: /users/me/daily/{{date}} -->`）。
 * 列やタグにしないのは、タグは 48 字・小文字だけでパスが入らず、列は「運用の目印」には重いため（§13）。
 * 写すときはこの行を消す（写した先のノードには要らない）。
 */
const PATH_MARK = /^[ \t]*<!--[ \t]*template-path:[ \t]*(\S+)[ \t]*-->[ \t]*(?:\r?\n|$)/m

/** 置き換える名前。ここに無い `{{…}}` はそのまま残す（本文に `{{` を書くほかの記法を壊さないため）。 */
export const TEMPLATE_VARIABLES = ['date', 'time', 'year', 'month', 'day', 'weekday'] as const
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number]
export type TemplateValues = Record<TemplateVariable, string>

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'] as const

/**
 * その時刻の置き換え値。timeZone を省くと実行している環境の時刻帯（ブラウザなら端末、サーバーなら TZ）。
 * 日報は「その土地の今日」が要るので UTC には寄せない。
 */
export function templateValues(at: Date, timeZone?: string): TemplateValues {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(at)
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? ''
  const weekdayIndex = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'))
  const year = get('year')
  const month = get('month')
  const day = get('day')
  return {
    date: `${year}-${month}-${day}`,
    time: `${get('hour')}:${get('minute')}`,
    year,
    month,
    day,
    weekday: WEEKDAYS[weekdayIndex] ?? '',
  }
}

/** `{{ name }}` を値に置き換える。知らない名前は残す。 */
export function fillTemplate(text: string, values: TemplateValues): string {
  return text.replace(/\{\{\s*([a-z]+)\s*\}\}/g, (whole, name: string) =>
    (TEMPLATE_VARIABLES as readonly string[]).includes(name) ? values[name as TemplateVariable] : whole,
  )
}

export interface TemplateSource {
  kind: string
  tldr: string
  title?: string | undefined
  tags: readonly string[]
  body: string
}

export interface ExpandedTemplate {
  /** 本文の `template-path` 印から作ったパス。印が無ければ undefined（呼ぶ側が決める）。 */
  path?: string
  kind: string
  tldr: string
  title?: string
  /** 雛形の印 `template` を除いたタグ（写した先は雛形ではないため）。 */
  tags: string[]
  body: string
}

/** 雛形のノードを写した先の項目にする。DB にも画面にも触らない計算だけ。 */
export function expandTemplate(source: TemplateSource, values: TemplateValues): ExpandedTemplate {
  const mark = PATH_MARK.exec(source.body)
  // 印が先頭の行なら、続く空行も落とす（写した本文が空行から始まらないように）
  const body = mark
    ? mark.index === 0
      ? source.body.slice(mark[0].length).replace(/^(?:[ \t]*\r?\n)+/, '')
      : source.body.slice(0, mark.index) + source.body.slice(mark.index + mark[0].length)
    : source.body
  const title = source.title ? fillTemplate(source.title, values) : undefined
  return {
    ...(mark?.[1] ? { path: fillTemplate(mark[1], values) } : {}),
    kind: source.kind,
    tldr: fillTemplate(source.tldr, values),
    ...(title ? { title } : {}),
    tags: source.tags.filter((tag) => tag !== TEMPLATE_TAG),
    body: fillTemplate(body, values),
  }
}

export function isTemplate(tags: readonly string[]): boolean {
  return tags.includes(TEMPLATE_TAG)
}
