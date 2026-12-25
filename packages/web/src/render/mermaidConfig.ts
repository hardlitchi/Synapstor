/**
 * 図のソース（`%%{init: …}%%` と frontmatter の `config:`）から変えさせない mermaid の設定（純粋な部分）。
 *
 * 本文はエージェントも書くので、CSS や書体を差し込める設定は全部ここで止める:
 *   - themeCSS: 任意の CSS がそのまま <style> に入る（position: fixed で画面全体を覆える）
 *   - themeVariables / theme / darkMode / look: 配色・線の描き方をこちらの初期化から外させない
 *   - fontFamily / altFontFamily と、図ごとの *FontFamily・*Font（sequence・C4・gantt など）:
 *     書体名の欄は CSS の値や style 属性に入る
 *   - htmlLabels / html: ラベルを HTML（foreignObject）に戻させない（useMermaid の初期化の理由）
 *   - arrowMarkerAbsolute: マーカーを url(<ページの URL>#…) で指させない
 *
 * mermaid 12 までは `secure` の名前がどの深さの設定にも効いたが、13 は**いちばん上の階層の名前にしか効かない**。
 * `sequence.actorFontFamily` のような入れ子の設定は止まらないので、図ごとに設定を読み、
 * 止めたい名前を含む区分（この例なら sequence）を、その図に限って丸ごと `secure` に足す。
 * 区分ごと落とすと同じ区分の無害な設定も効かなくなるが、混ぜて書かれた図は少なく、選り分けて
 * こちらの設定として渡し直すと、mermaid が本文の値に掛ける検査を通らなくなる。
 */

/** いつも止める名前。mermaid は自分の既定の並びにこれを足す（減らすことはできない）。 */
export const SECURE_KEYS: readonly string[] = [
  'themeCSS', 'themeVariables', 'theme', 'darkMode', 'look', 'handDrawnSeed',
  'fontFamily', 'altFontFamily', 'fontSize', 'fontWeight',
  'htmlLabels', 'html', 'arrowMarkerAbsolute',
]

/** 名前だけで止めるもの。図の種類が増えても並べ直さずに済むよう、名前の一部で見る。 */
const STYLING_KEY = /font|css|style|colou?r|fill|theme|htmlLabels/i

function isProtected(key: string): boolean {
  return SECURE_KEYS.includes(key) || STYLING_KEY.test(key)
}

/** 入れ子のどこかに止めたい名前があるか。深すぎて調べ切れないものは、あるものとして扱う。 */
function hasProtected(value: unknown, depth: number): boolean {
  if (!value || typeof value !== 'object') return false
  if (depth > 20) return true
  return Object.entries(value).some(([key, child]) => isProtected(key) || hasProtected(child, depth + 1))
}

/** ソースに書かれた設定（mermaid.parse の config）から、その図を描くときの `secure` を作る。 */
export function secureKeysFor(config: unknown): string[] {
  const keys = new Set(SECURE_KEYS)
  if (config && typeof config === 'object') {
    for (const [key, value] of Object.entries(config)) {
      if (isProtected(key) || hasProtected(value, 0)) keys.add(key)
    }
  }
  return [...keys]
}
