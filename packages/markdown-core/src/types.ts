/**
 * =============================================================================
 * Markdown を読んだ結果の型（Block / InlinePart）
 * =============================================================================
 * vellum frontend/src/types/index.ts の Block・InlinePart から、Markdown 解析に要る部分だけを
 * 持ってきて広げたもの。vellum は「画面で編集する段」のための型だったので、Note や
 * 画面の状態とは切り離し、往復（parse → serialize）で 1 バイトも変えないための
 * 「書きかたの記憶」（マーカー・空行の数・原文の行）を足している。
 *
 * 原則: 中身（意味）を表すフィールドと、書きかた（体裁）を表すフィールドを分ける。
 * 体裁のフィールドはすべて省略可能で、無ければ serializer が既定の書きかたで出す。
 * 編集画面やエージェントが段を作るときは、中身だけ埋めればよい。
 */

/**
 * 段の種類。vellum の 1 文字コードを引き継いでいる（vellum に戻しやすくするため）。
 *   'p' 段落 / 'h' 見出し / 'q' 引用・GitHub Alert / 'hr' 水平線
 *   'l' 箇条書きの 1 項目 / 'n' 番号付きの 1 項目
 *   'tbl' 表 / 'code' コード（フェンス・字下げ）/ 'math' 数式ブロック
 *   'inc' 埋め込み（<!-- include: … -->）/ 'html' 生の HTML のかたまり
 *   'style' 真下の表・段落に型を当てる印（<!-- style: 名前 -->、decisions §43）
 *   'def' 参照リンクの定義（[label]: url）/ 'fn' 脚注の定義（[^1]: …）
 * vellum の 'i'（用語行）・'img'（図版）・'moc' は廃した（VELLUM.md の変更履歴を参照）。
 */
export type BlockType = 'p' | 'h' | 'q' | 'hr' | 'l' | 'n' | 'tbl' | 'code' | 'math' | 'inc' | 'html' | 'style' | 'def' | 'fn'

/** GitHub Blockquote Alert の種類。 */
export type AlertType = 'note' | 'tip' | 'important' | 'warning' | 'caution'

/** 表の列の揃え。null は指定なし（`---`）。 */
export type TableAlign = 'left' | 'center' | 'right' | null

/* ---------------------------------------------------------------------------
 * InlinePart（段の中の文字の並び）
 * ------------------------------------------------------------------------- */

/**
 * ふつうの文字。原文のまま（エスケープを外さず、記号もそのまま）持つ。
 * 原文どおりに持つのは、書き戻したときに 1 文字も変えないため。
 * 編集画面が記号そのものを書きたいときは EscapePart を使う。
 */
export interface TextPart {
  text: string
  /**
   * vellum 互換のインラインコード印。true のとき text はコードの中身。
   * ticks はバッククォートの数（`` `` a`b `` `` のように中に ` を含むため 2 以上になる）。
   */
  code?: boolean
  ticks?: number
}

/**
 * 強調。vellum は太字・斜体を TextPart の b / i フラグで持っていたが、
 * `**太字の中に *斜体* がある**` のような入れ子を書き戻せないので木にした。
 */
export interface EmphasisPart {
  /** em = 斜体, strong = 太字, del = 打ち消し線 */
  mark: 'em' | 'strong' | 'del'
  /** 原文の区切り記号（'*' '_' '**' '__' '~~' '~'）。書き戻しに使う。 */
  delim?: string
  children: InlinePart[]
}

/** リンクの書かれかた。往復で同じ書きかたに戻すために覚える。 */
export type LinkKind = 'inline' | 'full' | 'collapsed' | 'shortcut' | 'autolink' | 'bare' | 'wiki'

/**
 * リンク。vellum の LinkPart（label / to / anchor / isWiki / wikiTarget / isExternal）を引き継ぐ。
 * vellum は to を「文書のパスから解決した絶対パス」にしていたが、ここでは原文の宛先を
 * そのまま持つ（解決は MarkdownHost.resolveLink に任せる。往復でパスを書き換えないため）。
 */
export interface LinkPart {
  /** 装飾を外したラベルの文字列。 */
  label: string
  /** 宛先から #… を除いた部分（原文のまま）。参照リンクなら定義側の宛先。 */
  to: string
  /** '#見出し' のようなアンカー（# を含む）。 */
  anchor?: string
  /** [[…]] で書かれていたとき true（vellum 互換）。 */
  isWiki?: boolean
  /** [[target|label]] の target（vellum 互換）。 */
  wikiTarget?: string
  /** スキーム付き（https: など）の宛先なら true。 */
  isExternal?: boolean
  /** リンクの title 属性（`[a](url "title")`）。 */
  title?: string
  kind?: LinkKind
  /** 参照リンクの参照名（`[text][ref]` の ref。shortcut / collapsed ではラベルと同じ）。 */
  ref?: string
  /** 括弧の中の原文（`(url "title")` の中身）。中身が変わっていなければこれで書き戻す。 */
  destRaw?: string
  /** ラベルの中の装飾（`[**太字**](url)`）。無ければ label をそのまま書く。 */
  children?: InlinePart[]
}

/** 画像（`![alt](src "title")` と参照形式）。 */
export interface ImagePart {
  image: {
    alt: string
    src: string
    title?: string
    kind?: Exclude<LinkKind, 'autolink' | 'bare' | 'wiki'>
    ref?: string
    destRaw?: string
  }
}

/**
 * 文中に直接書かれた HTML の断片（vellum 互換）。タグ 1 つで 1 件。
 * 表示では既定でエスケープする（MarkdownHost.renderRawHtml を渡したときだけ効かせる）。
 */
export interface HtmlPart {
  html: string
}

/** 文字参照（`&amp;` `&#12354;`）。HTML ではなく文字として扱うため HtmlPart と分けた。 */
export interface EntityPart {
  entity: string
}

/** vellum のインラインバッジ（`!badge[text]{color=…}`）。 */
export interface BadgePartItem {
  text: string
  color?: string
  style?: string
  size?: string
  icon?: string
  link?: string
}

export interface BadgePart {
  badge: BadgePartItem
  /** 原文。属性の並びや書きかたを変えずに戻すため。 */
  raw?: string
}

/** 文中の数式（`$…$` / `` $`…`$ ``）。vellum 互換。描画は使う側（Web）がする。 */
export interface MathPart {
  math: string
  ticked?: boolean
}

/** バックスラッシュで打ち消した記号（`\*`）。escaped は記号 1 文字。 */
export interface EscapePart {
  escaped: string
}

/**
 * 段落の中の改行。
 * soft は ただの改行（表示では空白と同じ）、hard は `  ` か `\` を行末に置いた強制改行。
 * raw は前の行の終わりから次の行の文字の手前まで（`"  \n   "` など）。書き戻しに使う。
 */
export interface BreakPart {
  br: 'soft' | 'hard'
  raw?: string
}

/** 脚注の参照（`[^1]`）。 */
export interface FootnoteRefPart {
  footnote: string
}

export type InlinePart =
  | TextPart
  | EmphasisPart
  | LinkPart
  | ImagePart
  | HtmlPart
  | EntityPart
  | BadgePart
  | MathPart
  | EscapePart
  | BreakPart
  | FootnoteRefPart

export function isLinkPart(part: InlinePart): part is LinkPart {
  return 'to' in part && 'label' in part
}
export function isHtmlPart(part: InlinePart): part is HtmlPart {
  return 'html' in part
}
export function isBadgePart(part: InlinePart): part is BadgePart {
  return 'badge' in part
}
export function isMathPart(part: InlinePart): part is MathPart {
  return 'math' in part
}
export function isEmphasisPart(part: InlinePart): part is EmphasisPart {
  return 'mark' in part
}
export function isImagePart(part: InlinePart): part is ImagePart {
  return 'image' in part
}
export function isEntityPart(part: InlinePart): part is EntityPart {
  return 'entity' in part
}
export function isEscapePart(part: InlinePart): part is EscapePart {
  return 'escaped' in part
}
export function isBreakPart(part: InlinePart): part is BreakPart {
  return 'br' in part
}
export function isFootnoteRefPart(part: InlinePart): part is FootnoteRefPart {
  return 'footnote' in part
}
export function isTextPart(part: InlinePart): part is TextPart {
  return 'text' in part
}

/* ---------------------------------------------------------------------------
 * Block（段）
 * ------------------------------------------------------------------------- */

/** フェンスの書きかた（```` ``` ```` か `~~~` か、何文字か、字下げ）。 */
export interface FenceStyle {
  char: '`' | '~'
  length: number
  /** 開きフェンスの手前の空白（0〜3 個）。 */
  indent?: string
  /** 閉じフェンスの行の原文。長さ違い・行末空白をそのまま戻すため。 */
  closeRaw?: string
  /** 閉じないまま文書が終わっていた。書き戻しで閉じを足さないため。 */
  unclosed?: boolean
}

/**
 * 文書を構成する 1 段。vellum と同じく type ごとに使うフィールドが変わる。
 * 体裁のフィールド（blank / marker / raw…）は省略可能。
 */
export interface Block {
  type: BlockType
  /**
   * この段の手前にある空行の数。parse は必ず入れる。
   * 省略時は serializer が決める（多くは 1、続く箇条書きの項目どうしは 0）。
   */
  blank?: number
  /** 原文での開始行（0 始まり、本文の先頭から数える）。 */
  line?: number
  /** 原文での最終行（0 始まり、この行を含む）。 */
  endLine?: number

  /** 'p' / 'h' / 'l' / 'n' / 'q' / 'fn' の文中要素。 */
  parts?: InlinePart[]
  /** 'h' の見出しレベル（1〜6）。vellum は 2〜6 だった（# を title に回していたため）。 */
  level?: number
  /** 'h' の装飾なしの文字列（vellum 互換）。 */
  text?: string
  /** 'h' の setext 形式（下線）の原文（'===' など）。ATX 形式なら undefined。 */
  setext?: string
  /** 'h' の ATX の閉じ（`## 見出し ##` の ' ##'）。 */
  closing?: string

  /** 'l' / 'n': タスクリストか、チェック済みか（vellum 互換）。 */
  isTodo?: boolean
  checked?: boolean
  /** 'l' / 'n': チェック印の原文（'[x] ' '[X]  ' のように後ろの空白まで）。 */
  checkMark?: string
  /** 'l' / 'n': 入れ子の深さ（0 始まり）。表示の補助で、書き戻しには indentRaw を使う。 */
  indent?: number
  /** 'l' / 'n' / 'fn' / 'h': 行頭の空白の原文。 */
  indentRaw?: string
  /** 'l' / 'n': マーカーの原文（'-' '*' '+' '1.' '3)' など）。 */
  marker?: string
  /** 'l' / 'n' / 'fn': マーカーと中身のあいだの空白。'h': # と見出しの文字のあいだの空白。 */
  spacing?: string
  /**
   * 'l' / 'n' / 'fn': 1 行目の段落に続く中身（2 段落目・入れ子のリスト・コードなど）。
   * 'q': 引用の中身（vellum 互換。引用は parts ではなく children を正とする）。
   */
  children?: Block[]
  /** 'q' / 'l' / 'n' / 'fn': 中身の末尾にある空行の数（引用の最後の `>` だけの行など）。 */
  tail?: number

  /** 'q': GitHub Alert の種類。 */
  alertType?: AlertType
  /** 'q': 各行の `>` の原文（'> ' '>' など）。行数が合っているときだけ書き戻しに使う。 */
  prefixes?: string[]

  /** 'tbl': セル（原文の Markdown を前後の空白を除いて持つ）。1 行目が見出し行（vellum 互換）。 */
  rows?: string[][]
  /** 'tbl': 列の揃え。 */
  align?: TableAlign[]
  /** 'tbl': 行の原文（index 1 は区切り行）。中身が変わっていない行はこれで書き戻す。 */
  rawRows?: string[]

  /** 原文 1 行（'hr' / 'inc' / 'style' / 'def'、'math' の開きの `$$` 行、'q' の `[!NOTE]` 行）。中身と合うときだけ書き戻しに使う。 */
  raw?: string

  /** 'code' / 'math': 中身（原文のまま）。 */
  code?: string
  /** 'code': 言語（info 文字列の最初の語を小文字にしたもの）。 */
  lang?: string
  /** 'code' / 'math': info 文字列の原文（```` ```js title="a.js" ```` の `js title="a.js"`）。 */
  info?: string
  /** 'code' / 'math': フェンスの書きかた。 */
  fence?: FenceStyle
  /** 'code': 4 文字字下げのコードブロックだった。 */
  indented?: boolean
  /** 'code': registerFence された記法なら、その parse の結果。 */
  params?: unknown
  /** 'code': registerFence の parse が失敗したときの理由。 */
  paramsError?: string
  /** 'math': `$$` / 1 行の `$$ … $$` / ```` ```math ```` のどれで書かれていたか。 */
  mathNotation?: '$$' | '$$1' | 'fence'

  /** 'inc': 埋め込む文書と見出し。 */
  target?: string
  section?: string

  /** 'style': 型の名前（STYLE_NAME_PATTERN に合うものだけが 'style' の段になる）。原文は raw。 */
  styleName?: string

  /** 'html': 書かれていたとおりの HTML（1 文字も変えない）。 */
  html?: string

  /** 'def' / 'fn': 参照名（'def' は [label]、'fn' は [^label] の label）。 */
  label?: string
  /** 'def': 宛先と title。 */
  href?: string
  title?: string
}

/** 参照リンクの定義を引く表（参照名は正規化済み: 小文字・空白 1 つ）。 */
export interface LinkReference {
  href: string
  title?: string
}

/** 文中の解析に渡す文脈。参照リンクと脚注は定義があるときだけ記法として読むため。 */
export interface InlineContext {
  refs: Map<string, LinkReference>
  footnotes: Set<string>
}
