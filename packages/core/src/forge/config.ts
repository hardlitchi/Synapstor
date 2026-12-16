import { FORGE_TYPES, type ForgeType } from '@synapstor/shared'

/**
 * 取り込むフォージの設定（decisions §29 の第 2 段）。
 *
 * 環境変数 SYNAPSTOR_FORGES_FILE が指す JSON ファイル（Docker secret などで渡す）からだけ読む。
 * .env・設定ファイル・DB・画面には書かせない。トークンを平文の .env や DB に置かず、
 * 接続先（SSRF の入口になりうる）を画面や MCP から足せないようにするため。
 * ファイルの形: [{ "id": "github", "type": "github", "url": "https://github.com", "token": "github_pat_…" }, …]
 */
export interface ForgeConfig {
  /** 画面・ログに出す名前（英小文字・数字・-）。 */
  id: string
  type: ForgeType
  /** Web のベース URL（リンクを組み立てる）。末尾の / は落とす。 */
  url: string
  /** API のベース URL。省けば type から決める（github.com は api.github.com、GHE は /api/v3、GitLab は /api/v4、Forgejo は /api/v1）。 */
  apiUrl: string
  /** repo_key（host/owner/repo）の host と照らすホスト名。 */
  host: string
  token: string
  /** LAN の内側のフォージ（プライベートなアドレス・http を許す）。 */
  allowPrivate: boolean
}

export class ForgeConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ForgeConfigError'
  }
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/

function defaultApiUrl(type: ForgeType, url: URL): string {
  const base = url.toString().replace(/\/+$/, '')
  if (type === 'github') return url.hostname === 'github.com' ? 'https://api.github.com' : `${base}/api/v3`
  if (type === 'gitlab') return `${base}/api/v4`
  return `${base}/api/v1`
}

/** JSON を検査して設定にする。誤りは起動時に止める（黙って捨てると、取り込まれない理由が分からないため）。 */
export function parseForgeConfigs(json: unknown): ForgeConfig[] {
  if (!Array.isArray(json)) throw new ForgeConfigError('フォージの設定ファイルは配列にしてください（[{ "id", "type", "url", "token" }]）')
  const seenIds = new Set<string>()
  const seenHosts = new Set<string>()
  return json.map((entry, index) => {
    const at = `フォージの設定 ${index + 1} 番目`
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new ForgeConfigError(`${at} がオブジェクトではありません`)
    const e = entry as Record<string, unknown>
    const type = e.type
    if (typeof type !== 'string' || !(FORGE_TYPES as readonly string[]).includes(type)) throw new ForgeConfigError(`${at}: type は ${FORGE_TYPES.join(' / ')} のどれかにしてください`)
    const id = typeof e.id === 'string' ? e.id : type
    if (!ID_PATTERN.test(id) || seenIds.has(id)) throw new ForgeConfigError(`${at}: id は英小文字・数字・- の 40 文字までで、重ならないようにしてください`)
    seenIds.add(id)
    const allowPrivate = e.allow_private === true
    const url = parseUrl(e.url, `${at}: url`, allowPrivate)
    const apiUrl = e.api_url === undefined ? defaultApiUrl(type as ForgeType, url) : parseUrl(e.api_url, `${at}: api_url`, allowPrivate).toString().replace(/\/+$/, '')
    const token = e.token
    if (typeof token !== 'string' || token.trim() === '' || /\s/.test(token.trim())) throw new ForgeConfigError(`${at}: token（読み取り専用のトークン）を書いてください`)
    const host = url.hostname.toLowerCase()
    if (seenHosts.has(host)) throw new ForgeConfigError(`${at}: 同じホスト ${host} のフォージが 2 つあります`)
    seenHosts.add(host)
    return { id, type: type as ForgeType, url: url.toString().replace(/\/+$/, ''), apiUrl, host, token: token.trim(), allowPrivate }
  })
}

function parseUrl(value: unknown, what: string, allowPrivate: boolean): URL {
  if (typeof value !== 'string') throw new ForgeConfigError(`${what} を書いてください`)
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ForgeConfigError(`${what} が URL として読めません`)
  }
  if (url.username || url.password) throw new ForgeConfigError(`${what} に認証情報を入れないでください（token に書く）`)
  if (url.search || url.hash) throw new ForgeConfigError(`${what} にクエリ・# を入れないでください`)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowPrivate)) throw new ForgeConfigError(`${what} は https にしてください（http は allow_private の LAN のフォージだけ）`)
  return url
}

/** repo_key（host/owner/repo）がどのフォージのものか。設定に無ければ null（取り込まない）。 */
export function forgeForRepoKey(forges: readonly ForgeConfig[], repoKey: string): { forge: ForgeConfig; path: string } | null {
  const slash = repoKey.indexOf('/')
  if (slash <= 0) return null
  const host = repoKey.slice(0, slash)
  const path = repoKey.slice(slash + 1)
  const forge = forges.find((f) => f.host === host)
  // GitHub と Forgejo は owner/repo の 2 段だけ。GitLab はグループの入れ子があるので段数を問わない
  if (!forge || path === '' || (forge.type !== 'gitlab' && path.split('/').length !== 2)) return null
  return { forge, path }
}

/** PR / MR の Web のリンク。API の html_url は使わない（フォージが返す値を信じてリンクにしないため）。 */
export function pullUrl(forge: Pick<ForgeConfig, 'type' | 'url'>, path: string, number: number): string {
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  if (forge.type === 'gitlab') return `${forge.url}/${encoded}/-/merge_requests/${number}`
  if (forge.type === 'forgejo') return `${forge.url}/${encoded}/pulls/${number}`
  return `${forge.url}/${encoded}/pull/${number}`
}
