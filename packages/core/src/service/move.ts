import { internalLinkTarget, relativePath, rewriteLinks } from '@synapstor/markdown-core'

/**
 * =============================================================================
 * 人の移動（decisions §31）の部品。DB に触らない計算だけを置く（core.moveNode が使う）
 * =============================================================================
 */

/** 移動先のパス。prefix ごと動かすので、下のノードは「from の後ろ」をそのまま to に付け替える。 */
export function movedPath(path: string, from: string, to: string): string {
  return path === from ? to : `${to}${path.slice(from.length)}`
}

/**
 * 書く順番。パスは一意（生きているノードの中で）なので、古いパスと新しいパスが重なる移動
 * （例: /p/q → /p で /p/q/q → /p/q）は、先に空く側から動かさないと一意制約に当たる。
 * to が from より浅ければ浅いノードから、深ければ深いノードから動かすと、行き先はいつも空いている
 * （行き先が別の移すノードの今のパスと同じになるのは、そのノードより 1 段以上深い/浅いときだけのため）。
 */
export function moveOrder<T extends { path: string }>(items: T[], from: string, to: string): T[] {
  const depth = (path: string) => path.split('/').length
  const shallowFirst = depth(to) <= depth(from)
  return [...items].sort((a, b) => (shallowFirst ? depth(a.path) - depth(b.path) : depth(b.path) - depth(a.path)) || (a.path < b.path ? -1 : 1))
}

/**
 * 入口のパス（運用規約の RL-1）。リポジトリの AGENTS.md・各自の CLAUDE.md・ブックマークなど DB の外から指されていて、
 * 移動に合わせて書き換えられない。移すこと自体は人の判断に任せるが、確かめなしでは動かさない。
 */
export function isEntryPath(path: string): boolean {
  return /\/index$/.test(path) || /^\/projects\/[^/]+$/.test(path) || path === '/ops' || path.startsWith('/ops/') || path.split('/').length === 2
}

/**
 * 本文のリンクを移動に合わせて書き換える。moved は「古いパス → 新しいパス」（移すノードだけ）。
 * self は書き手自身の古いパスと新しいパス（移さない書き手なら同じ）。
 *
 * - `/` 始まりのリンクと wikilink: 宛先が移すノードなら新しいパスにする（`#節` と `.md` は残す）
 * - 相対リンク: 書き手か宛先が動いて、書いたままでは同じノードに届かなくなるものだけを、新しい位置から
 *   計算し直した相対パスにする。絶対パスにしないのは、ミラー（mirror/<path>.md）を GitHub などで読むとき
 *   `/a/b` がリポジトリの根から解決されて mirror/ の下に届かなくなるため。
 * - コードの中・外部 URL・`synapstor://node/<id>`（id は動かない）は触らない
 */
export function rewriteForMove(body: string, self: { from: string; to: string }, moved: ReadonlyMap<string, string>): { body: string; links: number } {
  const relative = (dest: string): string | undefined => {
    const before = internalLinkTarget(dest, 'md', self.from)
    if (!before || before.kind !== 'path') return dest
    const intended = moved.get(before.value) ?? before.value
    const after = internalLinkTarget(dest, 'md', self.to)
    if (after?.kind === 'path' && after.value === intended) return dest
    // 宛先の後ろ（`.md`・`?…`・`#節`）は書き手の書きかたのまま残す
    const cut = dest.search(/[?#]/)
    const pathPart = cut === -1 ? dest : dest.slice(0, cut)
    const rest = cut === -1 ? '' : dest.slice(cut)
    const md = /\.md$/i.test(pathPart) ? pathPart.slice(-3) : ''
    return `${relativePath(self.to, intended)}${md}${rest}`
  }
  const result = rewriteLinks(body, {
    path: (path) => moved.get(path) ?? path,
    relative,
  })
  return { body: result.body, links: result.rewritten }
}
