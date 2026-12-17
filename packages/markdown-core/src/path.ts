/**
 * =============================================================================
 * パスと HTML 文字の小道具（vellum frontend/src/composables/usePath.ts から）
 * =============================================================================
 * vellum では文書のリンクを解析の時点で絶対パスに直していたが、markdown-core は
 * 原文の宛先をそのまま持つ（往復で書き換えないため）。ここの関数は、使う側が
 * 宛先を解決するとき（MarkdownHost の実装など）に使う道具として残している。
 */

/**
 * `from` の文書から見た `to` の文書への相対パス。
 * 例: relativePath('guides/yougo.md', 'specs/api/ninshou.md') → '../specs/api/ninshou.md'
 */
export function relativePath(from: string, to: string): string {
  const fromDir = String(from ?? '').split('/').slice(0, -1)
  const toParts = String(to ?? '').split('/')
  const file = toParts.pop() ?? ''

  let i = 0
  while (i < fromDir.length && i < toParts.length && fromDir[i] === toParts[i]) i++

  const up = fromDir.slice(i).map(() => '..')
  const rest = [...up, ...toParts.slice(i), file]
  // 同じ階層以下なら './' を付けて「相対パスであること」を明示する
  return up.length > 0 ? rest.join('/') : `./${rest.join('/')}`
}

/**
 * `from` の文書に書かれた相対パス `rel` を、ルートからのパスに直す。
 * スキーム付き（外部 URL）なら null。
 */
export function resolvePath(from: string, rel: string): string | null {
  if (!rel || /^[a-z][a-z0-9+.-]*:/i.test(rel)) return null
  // `/` で始まるものはルートからのパスとして扱う（GitHub の相対リンクと同じ）
  const dir = rel.startsWith('/') ? [] : String(from ?? '').split('/').slice(0, -1)
  for (const seg of rel.split('/')) {
    if (seg === '.' || seg === '') continue
    if (seg === '..') dir.pop()
    else dir.push(seg)
  }
  return dir.join('/')
}

/**
 * HTML に埋め込む前に特殊文字を実体参照へ置き換える。
 * 引用符も置き換えるので属性値の中にも使える（置き換えないと値の " で属性が閉じてしまう）。
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export interface WikiResolution {
  to: string
  anchor?: string
}

/**
 * WikiLink のターゲット（'hajime', 'guides/hajime', 'hajime.md#見出し'）を、既知のパスへ解決する。
 * 探す順: そのまま / .md 付き → from からの相対 → ルート相対 → ファイル名一致。
 */
export function resolveWikiPath(from: string, target: string, knownPaths?: Set<string> | string[]): WikiResolution {
  const hashIdx = target.indexOf('#')
  const cleanTarget = hashIdx !== -1 ? target.slice(0, hashIdx).trim() : target.trim()
  const anchor = hashIdx !== -1 ? target.slice(hashIdx).trim() : undefined

  // [[#見出し]] は同じ文書の中のアンカー
  if (!cleanTarget) return anchor === undefined ? { to: from } : { to: from, anchor }

  const withAnchor = (to: string): WikiResolution => (anchor === undefined ? { to } : { to, anchor })
  const pathsSet = knownPaths instanceof Set ? knownPaths : new Set(knownPaths ?? [])

  if (pathsSet.size > 0) {
    if (pathsSet.has(cleanTarget)) return withAnchor(cleanTarget)
    if (!cleanTarget.endsWith('.md') && pathsSet.has(`${cleanTarget}.md`)) return withAnchor(`${cleanTarget}.md`)

    const relResolved = resolvePath(from, cleanTarget)
    if (relResolved) {
      if (pathsSet.has(relResolved)) return withAnchor(relResolved)
      if (!relResolved.endsWith('.md') && pathsSet.has(`${relResolved}.md`)) return withAnchor(`${relResolved}.md`)
    }

    const rootRel = cleanTarget.replace(/^(\.\/|\/)/, '')
    if (pathsSet.has(rootRel)) return withAnchor(rootRel)
    if (!rootRel.endsWith('.md') && pathsSet.has(`${rootRel}.md`)) return withAnchor(`${rootRel}.md`)

    const targetName = cleanTarget.split('/').pop() ?? cleanTarget
    const targetNameWithMd = targetName.endsWith('.md') ? targetName : `${targetName}.md`
    for (const kp of pathsSet) {
      const kpName = kp.split('/').pop()
      if (kpName && (kpName === targetName || kpName === targetNameWithMd)) return withAnchor(kp)
    }
  }

  const targetWithMd = cleanTarget.endsWith('.md') ? cleanTarget : `${cleanTarget}.md`
  return withAnchor(resolvePath(from, targetWithMd) ?? targetWithMd)
}

export interface InternalLinkTarget {
  /** path: ノードのパス（`/` 始まり、`.md` は外したもの）。node: `synapstor://node/<id>` の id。 */
  kind: 'path' | 'node'
  value: string
  /** `#見出し` の見出し部分（`#` は含まない）。 */
  anchor?: string
}

/**
 * 本文のリンクの宛先を、Synapstor の中の宛先（ノードのパスか id）に読み替える。外部の URL や
 * 同じ文書の中のアンカーだけのリンクは null。
 *
 * core（relations の索引）と Web（描画時の `/n/<id>` への付け替え）の両方がこれを使う。
 * 片方だけ解決の規則が違うと、画面では辿れるのに被リンクに出ない、のような食い違いが生まれるため。
 *
 * - wikilink（`[[a/b#節]]`）はルートからのパス（Obsidian と同じく保管庫の根を起点にする）
 * - Markdown のリンクは `/` 始まりならルートから、そうでなければ fromPath のディレクトリから
 *   （ミラー `mirror/<path>.md` を GitHub やエディタで開いたときと同じ辿りかたにする）
 * - 末尾の `.md` は外す（ミラーのファイル名で書かれたリンクもノードに届くように）
 */
export function internalLinkTarget(
  href: string,
  kind: 'md' | 'wikilink' | 'node-ref',
  fromPath = '/',
): InternalLinkTarget | null {
  const raw = String(href ?? '').trim()
  const node = raw.match(/^synapstor:\/\/node\/([^/?#\s]+)/)
  if (node) return { kind: 'node', value: safeDecode(node[1]!) }
  if (kind === 'node-ref') return null
  // スキーム付き（https: mailto: など）と、スキームを省いた外部 URL（//host/…）は外のもの
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return null
  // 添付ファイル（`/files/<ULID>/<名前>`）はノードではない。パスとして解決すると「まだ無いノード」への
  // リンクに見え、被リンクの索引にも残ってしまう（decisions §22）
  if (/^\/files\/[0-7][0-9A-HJKMNP-TV-Z]{25}(?:[/?#]|$)/.test(raw)) return null

  const hash = raw.indexOf('#')
  const anchor = hash === -1 ? undefined : safeDecode(raw.slice(hash + 1)) || undefined
  const beforeHash = hash === -1 ? raw : raw.slice(0, hash)
  const query = beforeHash.indexOf('?')
  let target = (query === -1 ? beforeHash : beforeHash.slice(0, query)).trim()
  if (target === '') return null
  target = safeDecode(target)

  const resolved = kind === 'wikilink' ? resolvePath('/', `/${trimSlashes(target)}`) : resolvePath(fromPath, target)
  if (resolved === null) return null
  const path = `/${trimSlashes(resolved).replace(/\.md$/i, '')}`
  if (path === '/') return null
  return anchor === undefined ? { kind: 'path', value: path } : { kind: 'path', value: path, anchor }
}

function trimSlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start++
  while (end > start && value.charCodeAt(end - 1) === 47) end--
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    // 壊れた %xx はそのまま（解決できなかった宛先として扱われるだけで、例外で索引を止めない）
    return s
  }
}
