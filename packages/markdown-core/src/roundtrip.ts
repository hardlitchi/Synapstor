/**
 * =============================================================================
 * 往復（parse → serialize）で原文が変わらないかの確認
 * =============================================================================
 * 保存の正は常に原文（vellum の方針を継承、decisions §1）。段を組み替えて書き戻すのは、
 * 往復で原文が 1 バイトも変わらない文書に限る。vellum の isRoundTripSafe は改行コード・
 * 行末の空白・空行の数を「意味の変わらない差」として吸収してから比べていたが、ここでは
 * 吸収しない（書きかたを覚えるようにしたので、吸収しなくても大半の文書が一致する）。
 * その分「安全」の意味が「バイト単位で一致」に強まっている。
 */
import { joinFrontmatter, splitFrontmatter } from './frontmatter.js'
import { parseBody } from './analyze.js'
import { serializeBlocks } from './serialize.js'

/** 読んで書き戻した文書（改行コードは LF にそろえたもの）。 */
export function rebuildMarkdown(markdown: string): string {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n')
  const { frontmatter, body } = splitFrontmatter(normalized)
  const { blocks, tail } = parseBody(body)
  return joinFrontmatter(frontmatter, serializeBlocks(blocks, tail))
}

/**
 * その Markdown が、段に分けて書き戻しても 1 バイトも変わらないか。
 * false のときに段単位の編集（replace_section の再構成、リッチ編集）をすると、触っていない
 * 部分まで書き換わる。呼び出し側は原文のまま扱う（ソース編集・文字列での差し替え）こと。
 */
export function isRoundTripSafe(markdown: string): boolean {
  try {
    return rebuildMarkdown(markdown) === markdown
  } catch {
    // 読めなかった時点で、書き戻せる保証はない
    return false
  }
}

const excerpt = (s: string | undefined): string => {
  if (s === undefined) return '（行なし）'
  const t = s.length > 40 ? `${s.slice(0, 40)}…` : s
  return t === '' ? '（空行）' : t.replace(/\t/g, '→')
}

/**
 * 往復で変わってしまう箇所を探して、日本語の理由にして返す（画面の注意書き・エージェントへの hint 用）。
 * 空配列なら往復しても変わらない。可否の判定そのものは isRoundTripSafe() と同じ基準。
 */
export function describeRoundTripLoss(markdown: string): string[] {
  const original = String(markdown ?? '')
  const reasons: string[] = []
  if (/\r/.test(original)) reasons.push('改行コード（CRLF / CR）は LF にそろえます')

  let rebuilt: string
  try {
    rebuilt = rebuildMarkdown(original)
  } catch (e) {
    return [...reasons, `解釈できませんでした（${e instanceof Error ? e.message : String(e)}）`]
  }

  const a = original.replace(/\r\n?/g, '\n').split('\n')
  const b = rebuilt.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  if (start === a.length && start === b.length) return reasons

  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--
    endB--
  }
  const changed = a.slice(start, endA + 1)

  // よくある原因を先に挙げる（行単位の差分だけでは何を直せばよいか分かりにくいため）
  if (changed.some((l) => l !== '' && l.trim() === '')) reasons.push('空白だけの行は空行に書き換わります')
  if (changed.some((l) => /\t/.test(l))) reasons.push('タブ文字を含む字下げは、空白の字下げに書き換わることがあります')
  if (changed.some((l) => /\S[ \t]+$/.test(l) && !/ {2}$/.test(l))) reasons.push('行末の空白は保持されないことがあります')
  if (changed.some((l) => /^ {1,3}\S/.test(l))) reasons.push('行頭の 1〜3 文字の字下げは保持されないことがあります')
  if (endA - start !== endB - start) reasons.push('行の数が変わります（箇条書き・引用の続き行の書きかたが既定と違う可能性があります）')

  const line = start + 1
  reasons.push(`${line} 行目「${excerpt(a[start])}」は「${excerpt(b[start])}」に書き換わります`)
  return reasons
}
