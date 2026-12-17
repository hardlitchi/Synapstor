/**
 * 見出しのアンカー（GitHub と同じ作りかた）。
 *
 * エージェントは `#見出し` のアンカーで節を指す（fetch_node の sections、replace_section）。
 * GitHub で表示したときのリンクとも一致させたいので、github-slugger と同じ手順にしている:
 *   1. 小文字にする
 *   2. 文字・結合記号・数字・連結句読点（_）・半角空白・ハイフン以外を消す
 *      （日本語の文字は残り、「（）」「・」「、」などの全角記号は消える）
 *   3. 半角空白をハイフンにする
 *   4. 同じ文書で 2 回目以降は `-1` `-2` … を付ける
 * github-slugger は 2 の判定を巨大な文字クラスで持っているが、Unicode プロパティで同じ範囲になる。
 */

const STRIP = /[^\p{L}\p{M}\p{N}\p{Pc} -]/gu

/** 重複を考えない、1 つの見出しのスラッグ。 */
export function slugify(text: string): string {
  return text.toLowerCase().replace(STRIP, '').replace(/ /g, '-')
}

/**
 * 文書 1 つぶんのスラッグを順に払い出す。
 * github-slugger と同じく、`a` `a` `a-1` は `a` `a-1` `a-1-1` になる（後から来た a-1 が衝突するため）。
 */
export class Slugger {
  private occurrences = new Map<string, number>()

  slug(text: string): string {
    const original = slugify(text)
    let result = original
    while (this.occurrences.has(result)) {
      const n = (this.occurrences.get(original) ?? 0) + 1
      this.occurrences.set(original, n)
      result = `${original}-${n}`
    }
    this.occurrences.set(result, 0)
    return result
  }

  reset(): void {
    this.occurrences.clear()
  }
}
