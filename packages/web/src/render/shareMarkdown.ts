import { formatStamp } from './shareHtml'

/**
 * =============================================================================
 * Markdown（1 ファイルにまとめる・読む用）の組み立て — DOM を使わない部分（docs/design/sharing.md §4）
 * =============================================================================
 * 選んだノードを見出しでつないだ 1 つの .md。HTML と同じく、画面が GET /api/nodes/:id で本文を読んでから組む。
 * 取り込み用のバンドル（.synapstor.zip）と違い、id・rev・relations・添付は入れない。読む人に渡すためのもので、
 * 相手の Synapstor で取り込むと 1 つのノードになる（ノードごとに取り込むならバンドルを使う）。
 *
 * 各ノードの本文の見出しは 2 段下げる（文書の表題が #、ノードが ##）。本文の先頭の # 見出しは
 * ノードの見出しと重なるので、その文字をノードの見出しに使って本文からは外す。
 */

export interface CombinedSection {
  path: string
  title: string | null
  tldr: string
  body: string
}

export interface CombinedMarkdownInput {
  title: string
  exportedBy: string
  exportedAt: Date
  sections: CombinedSection[]
}

export function buildCombinedMarkdown(input: CombinedMarkdownInput): string {
  const by = input.exportedBy.trim()
  const lines: string[] = [
    '---',
    `title: ${JSON.stringify(input.title)}`,
    `tldr: ${JSON.stringify(`${input.title}（${input.sections.length} 件のノードを 1 つにまとめた読む用の文書）`.slice(0, 200))}`,
    '---',
    '',
    `# ${oneLine(input.title)}`,
    '',
    `> Synapstor から書き出しました（${by ? `${oneLine(by)}、` : ''}${formatStamp(input.exportedAt)}）。${input.sections.length} 件のノードを 1 つにまとめた読む用の文書です。`,
    '> 添付（画像・ファイル）は入っていません。取り込むと 1 つのノードになります。',
    '',
  ]
  for (const section of input.sections) {
    const { heading, body } = splitLeadingH1(section.body)
    lines.push(`## ${oneLine(section.title ?? heading ?? section.path)}`, '', `\`${section.path}\` — ${oneLine(section.tldr)}`, '')
    const shifted = shiftHeadings(body, 2).replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '')
    if (shifted !== '') lines.push(shifted, '')
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

/** 本文の先頭（空行を除く）が # 見出しなら、その文字と残りの本文に分ける。 */
export function splitLeadingH1(body: string): { heading: string | null; body: string } {
  const match = /^(?:[ \t]*\n)*[ ]{0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\n|$)/.exec(body)
  if (!match) return { heading: null, body }
  return { heading: match[1]!.trim(), body: body.slice(match[0].length) }
}

/**
 * ATX 見出し（`#`〜`######`）を by 段下げる（6 段で止める）。フェンスのコードの中は触らない。
 * Setext（下線）の見出しはそのまま（行の組み替えになり、原文から離れるため）。
 */
export function shiftHeadings(body: string, by: number): string {
  const out: string[] = []
  let fence: { char: string; length: number } | null = null
  for (const line of body.split('\n')) {
    const open = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (open && open[1]![0] === fence.char && open[1]!.length >= fence.length && line.trim() === open[1]) fence = null
      out.push(line)
      continue
    }
    if (open) {
      fence = { char: open[1]![0]!, length: open[1]!.length }
      out.push(line)
      continue
    }
    const heading = /^([ ]{0,3})(#{1,6})(?=[ \t]|$)/.exec(line)
    out.push(heading ? `${heading[1]}${'#'.repeat(Math.min(6, heading[2]!.length + by))}${line.slice(heading[0].length)}` : line)
  }
  return out.join('\n')
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}
