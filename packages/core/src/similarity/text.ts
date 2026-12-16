/**
 * ノードからベクトルにかける文字列を取り出す（decisions §27）。
 *
 * コードブロックを外すのは、数十行のコードがあると n-gram（や埋め込みの注意）をコードが占めてしまい、
 * 「同じ言語で書いたノード」が近く見えるだけになるため。mermaid はノードのラベル（[] () {} "" の中）だけを残す。
 * 図の中身は話題を表すが、矢印や記号は表さないため。URL と frontmatter も話題ではないので外す。
 */

export interface NodeTextFields {
  title?: string | null
  tldr: string
  tags: readonly string[]
  path: string
  body: string
}

export interface ExtractedText {
  title: string
  tldr: string
  tags: string[]
  body: string
}

const FENCE = /^(\s{0,3})(`{3,}|~{3,})\s*([^\s`]*)[^\n]*$/

export function extractText(node: NodeTextFields, maxBodyChars: number): ExtractedText {
  return {
    title: clean(node.title ?? lastSegment(node.path)),
    tldr: clean(node.tldr),
    tags: [...node.tags],
    body: truncate(clean(stripMarkdown(node.body)), maxBodyChars),
  }
}

/** 埋め込み API に送る 1 本の文字列。見出し代わりに title と tldr を先頭に置く（長文でも話題が先に来るように）。 */
export function joinedText(text: ExtractedText, maxChars: number): string {
  const head = [text.title, text.tldr, text.tags.length > 0 ? text.tags.join(' ') : ''].filter((part) => part !== '').join('\n')
  return truncate(`${head}\n\n${text.body}`.trim(), maxChars)
}

function stripMarkdown(body: string): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let index = 0
  // frontmatter（本文に紛れ込んだもの）
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
    if (end > 0) index = end + 1
  }
  for (; index < lines.length; index++) {
    const line = lines[index]!
    const fence = FENCE.exec(line)
    if (!fence) {
      out.push(line)
      continue
    }
    const marker = fence[2]!
    const info = fence[3]!.toLowerCase()
    const block: string[] = []
    index++
    for (; index < lines.length; index++) {
      const inner = lines[index]!
      const close = inner.trim()
      if (close.length >= marker.length && close === marker[0]!.repeat(close.length)) break
      block.push(inner)
    }
    if (info === 'mermaid') out.push(mermaidLabels(block.join('\n')))
    else if (info === 'wireframe') out.push(block.map((item) => item.replace(/^\s*\S+\s*/, '')).join('\n'))
    // ほかのコードは捨てる
  }
  return out
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|]+)(\|([^\]]+))?\]\]/g, (_, target: string, _2, label?: string) => label ?? target)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[|*_~#>]+/g, ' ')
}

function mermaidLabels(source: string): string {
  const labels: string[] = []
  const pattern = /\[([^\]]+)\]|\(([^)]+)\)|\{([^}]+)\}|"([^"]+)"|:\s*([^\n:]+)$/gm
  for (const match of source.matchAll(pattern)) {
    const label = match.slice(1).find((part) => part !== undefined)
    if (label) labels.push(label.replace(/[[\](){}"]/g, ' '))
  }
  return labels.join(' ')
}

function clean(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim()
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

function lastSegment(path: string): string {
  return path.split('/').filter((part) => part !== '').pop() ?? path
}
