/**
 * =============================================================================
 * 正規表現での検索と置換
 * =============================================================================
 * 文書 1 つの中を探すとき（ソース欄のパネル）と、保管庫を横断して探すとき
 * （見本の保管庫）の両方から使います。どちらも探す相手は**原文の Markdown**
 * です。画面に出ている文字ではなく打たれたままの文字を対象にしているので、
 * `**強調**` の `**` も検索に引っかかりますし、置換した結果もそのまま保存されます。
 *
 * Vue に依存しない純粋な関数だけです。
 *
 * vellum frontend/src/composables/useRegexSearch.ts をそのままコピー（VELLUM.md）。
 * Synapstor では「保管庫」を横断する検索はサーバーの search API の仕事なので、
 * ここを使うのは編集画面のソース欄（FindReplacePanel）だけ。
 */

/** 打たれた検索語をどう読むか。 */
export interface SearchOptions {
  /** 正規表現として読むか。false なら打たれた文字をそのまま探します。 */
  regex: boolean
  /** 大文字と小文字を区別するか。 */
  caseSensitive: boolean
  /** 語の切れ目でだけ合わせるか（英数字向け。和文には効きません）。 */
  wholeWord: boolean
}

/** 見つかった 1 か所。位置は本文の先頭からの文字数です。 */
export interface SearchMatch {
  start: number
  end: number
  /** 合った文字列そのもの。 */
  text: string
}

/** 見つかった 1 か所を、行として言い直したもの。 */
export interface LineHit extends SearchMatch {
  /** 1 から数えた行番号。 */
  line: number
  /** その行ぜんぶ。前後を見せるために使います。 */
  lineText: string
  /** 行の先頭から数えた、合った部分の位置。 */
  lineStart: number
  /** 同じく、合った部分の終わり。 */
  lineEnd: number
}

/** 検索語を組み立てた結果。読めなかったときは `error` に理由が入ります。 */
export interface CompiledPattern {
  /** 探すための正規表現。検索語が空か、読めなかったときは null。 */
  re: RegExp | null
  /** 画面に出す、読めなかった理由。問題なければ null。 */
  error: string | null
}

/** 受け付ける検索語の長さ。これ以上は組み立てる前に断ります。 */
export const MAX_PATTERN_LENGTH = 500

/**
 * 1 回の検索で拾う上限。
 * 「. だけ」のような何にでも合う式を打たれても、画面が固まらないようにするためです。
 */
export const MAX_MATCHES = 2000

/** 正規表現で意味を持つ文字を、ただの文字として扱わせます。 */
export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 検索語から正規表現を組み立てます。
 *
 * `m`（複数行）を必ず付けているのは、`^` `$` を**行**の先頭・末尾として
 * 読ませるためです。文書は複数行が当たり前なので、そちらのほうが打つ人の
 * 期待に合います。`s`（`.` が改行にも合う）は付けません。`.*` が文書を丸ごと
 * 飲み込んでしまい、置換の結果が予想できなくなるためです。
 */
export function compilePattern(pattern: string, options: SearchOptions): CompiledPattern {
  if (!pattern) return { re: null, error: null }

  if (pattern.length > MAX_PATTERN_LENGTH) {
    return { re: null, error: `検索語は ${MAX_PATTERN_LENGTH} 文字までです。` }
  }

  let source = options.regex ? pattern : escapeRegExp(pattern)

  // \b は英数字と記号の切れ目でしか働きません。和文には切れ目が無いので、
  // 「語として合わせる」を選んでも和文の検索結果は変わりません
  if (options.wholeWord) source = `\\b(?:${source})\\b`

  const flags = `gm${options.caseSensitive ? '' : 'i'}`

  try {
    return { re: new RegExp(source, flags), error: null }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { re: null, error: `正規表現として読めません（${detail}）` }
  }
}

/** 同じ式を、位置を数え直した状態で使うための複製。 */
function freshRegExp(re: RegExp): RegExp {
  return new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
}

/**
 * 本文の中で合うところをすべて並べます。
 *
 * 空文字に合う式（`^` や `a*` など）は、そのままだと同じ位置で止まり続けるので、
 * 1 文字ぶん進めています。
 *
 * @returns 見つかった順。`MAX_MATCHES` で打ち切ります
 */
export function findMatches(text: string, re: RegExp): SearchMatch[] {
  const scanner = freshRegExp(re)
  const matches: SearchMatch[] = []

  let found = scanner.exec(text)
  while (found !== null) {
    matches.push({ start: found.index, end: found.index + found[0].length, text: found[0] })

    if (found[0].length === 0) scanner.lastIndex += 1
    if (matches.length >= MAX_MATCHES) break

    found = scanner.exec(text)
  }

  return matches
}

/**
 * 行ごとに（grep と同じく）合うところを並べます。
 *
 * 保管庫を横断してさがすときは、バックエンドが行ごとに当てています。
 * 手もとで数え直すときも同じ数えかたにしないと、「12 か所」と出したのに
 * 置き換えたのが 15 か所、ということが起きます。
 *
 * 行をまたぐ式（`\n` を含むもの）は、この数えかたでは合いません。
 */
export function findMatchesByLine(text: string, re: RegExp): SearchMatch[] {
  const matches: SearchMatch[] = []
  let offset = 0

  for (const line of text.split('\n')) {
    for (const match of findMatches(line, re)) {
      matches.push({ start: offset + match.start, end: offset + match.end, text: match.text })
      if (matches.length >= MAX_MATCHES) return matches
    }
    offset += line.length + 1
  }

  return matches
}

/**
 * 置換文字列の中の `$1` などを、実際に合った中身に差し替えます。
 *
 * `String.replace` に関数を渡すと `$1` を展開してくれなくなるため、
 * 「n 番目の 1 か所だけ置換する」ときは自分で展開する必要があります。
 *
 * @param args `String.replace` のコールバックが受け取る引数の並び
 */
function expandReplacement(args: unknown[], replacement: string): string {
  const rest = [...args]

  // 名前付きグループがあるときだけ、最後にオブジェクトが付きます
  const named =
    typeof rest[rest.length - 1] === 'object' && rest[rest.length - 1] !== null
      ? (rest.pop() as Record<string, string | undefined>)
      : undefined

  const source = String(rest.pop() ?? '')
  const offset = Number(rest.pop() ?? 0)
  const matched = String(rest[0] ?? '')
  const captures = rest.slice(1) as (string | undefined)[]

  return replacement.replace(/\$(\$|&|`|'|<([^>]*)>|\d{1,2})/g, (token, key: string, name: string) => {
    if (key === '$') return '$'
    if (key === '&') return matched
    if (key === '`') return source.slice(0, offset)
    if (key === "'") return source.slice(offset + matched.length)
    if (key.startsWith('<')) return named?.[name] ?? ''

    // $12 は「12 番目のグループ」か「1 番目のグループと文字の 2」かが式によって変わります。
    // JavaScript 本体と同じく、その番号のグループがあるかどうかで決めます
    const twoDigit = Number(key)
    if (key.length === 2 && twoDigit >= 1 && twoDigit <= captures.length) {
      return captures[twoDigit - 1] ?? ''
    }
    if (key.length === 2) {
      const oneDigit = Number(key[0])
      if (oneDigit >= 1 && oneDigit <= captures.length) return `${captures[oneDigit - 1] ?? ''}${key[1]}`
      return token
    }

    const single = Number(key)
    if (single >= 1 && single <= captures.length) return captures[single - 1] ?? ''
    return token
  })
}

/**
 * 置換文字列を、その検索のしかたに合わせて読み直します。
 *
 * そのまま探しているとき（`regex: false`）に `$1` を書かれても、それは
 * 後方参照ではなくただの文字です。`$` を二重にして、打たれたとおりに入れます。
 */
function literalReplacement(replacement: string, options: SearchOptions): string {
  return options.regex ? replacement : replacement.replace(/\$/g, '$$$$')
}

/** 合うところをすべて置き換えます。 */
export function replaceAll(
  text: string,
  re: RegExp,
  replacement: string,
  options: SearchOptions,
): string {
  return text.replace(freshRegExp(re), literalReplacement(replacement, options))
}

/** 行ごとに、合うところをすべて置き換えます（`findMatchesByLine` と対になります）。 */
export function replaceAllByLine(
  text: string,
  re: RegExp,
  replacement: string,
  options: SearchOptions,
): string {
  return text
    .split('\n')
    .map((line) => replaceAll(line, re, replacement, options))
    .join('\n')
}

/**
 * 合うところのうち、n 番目の 1 か所だけを置き換えます。
 *
 * 位置で文字列を切って部分だけ `replace` すると、`^` や後読みを使った式が
 * 前後の文脈を見失って結果がずれます。ここでは本文ぜんぶを走らせたうえで、
 * 数えた順番が合った 1 回だけ差し替えています。
 *
 * @param index 0 から数えた、置き換えたい順番
 */
export function replaceMatchAt(
  text: string,
  re: RegExp,
  replacement: string,
  index: number,
  options: SearchOptions,
): string {
  const expanded = literalReplacement(replacement, options)
  let seen = 0

  return text.replace(freshRegExp(re), (...args: unknown[]) => {
    const matched = String(args[0] ?? '')
    if (seen++ !== index) return matched
    return expandReplacement(args, expanded)
  })
}

/**
 * 見つかった位置を、行番号と行の中身に言い直します。
 * 一覧に「12 行目: …」と出すために使います。
 *
 * 行の切り出しは本文を 1 度だけ走査して求めています（1 か所ごとに数え直すと、
 * 大きな文書でヒットが多いときに遅くなるためです）。
 */
export function locateLines(text: string, matches: SearchMatch[]): LineHit[] {
  if (matches.length === 0) return []

  /** 各行の開始位置。行番号 - 1 が添字です。 */
  const lineStarts: number[] = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') lineStarts.push(i + 1)
  }

  const hits: LineHit[] = []
  let line = 0

  for (const match of matches) {
    // マッチは位置の順に並んでいるので、行の走査も前に戻りません
    while (line + 1 < lineStarts.length && (lineStarts[line + 1] ?? 0) <= match.start) line += 1

    const from = lineStarts[line] ?? 0
    const breakAt = text.indexOf('\n', from)
    const to = breakAt === -1 ? text.length : breakAt

    hits.push({
      ...match,
      line: line + 1,
      lineText: text.slice(from, to),
      lineStart: match.start - from,
      // 複数行にまたがったマッチは、その行の終わりまでを示します
      lineEnd: Math.min(match.end, to) - from,
    })
  }

  return hits
}
