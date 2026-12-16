/**
 * MCP ツール名の規則（decisions §11）。
 *
 * `[a-z0-9_]` だけ、40 字以内。ベンダーごとに許す文字や長さがばらばらで
 * （`.` や `-` を嫌うもの、64 字からサーバー名の接頭辞を引かれるもの）、
 * 全員が受け付ける共通部分に寄せた。プラグインのツールは `<plugin>__<tool>` と
 * 二重下線で区切り、コアのツール名（単一下線のみ）と衝突しないようにする。
 */
export const TOOL_NAME_PATTERN = /^[a-z0-9_]{1,40}$/

const PLUGIN_TOOL_PATTERN = /^([a-z0-9]+(?:_[a-z0-9]+)*)__([a-z0-9]+(?:_[a-z0-9]+)*)$/

export const CORE_TOOL_NAMES = [
  'search_index',
  'fetch_node',
  'create_node',
  'propose_mutation',
  'archive_node',
  'list_revisions',
  'describe_schema',
  'report_status',
  'get_graph',
  'claim_task',
  'release_task',
  'fetch_attachment',
  'attach_file',
] as const
export type CoreToolName = (typeof CORE_TOOL_NAMES)[number]

export type ToolNameCheck =
  | { ok: true; kind: 'core'; name: string }
  | { ok: true; kind: 'plugin'; name: string; plugin: string; tool: string }
  | { ok: false; reason: string }

/** 名前を検査する。コアのツールは `__` を含まず、プラグインのツールはちょうど 1 つ含む。 */
export function checkToolName(name: string): ToolNameCheck {
  if (!TOOL_NAME_PATTERN.test(name)) {
    return { ok: false, reason: 'ツール名は [a-z0-9_] の 1〜40 字にしてください' }
  }
  if (!name.includes('__')) {
    if (name.startsWith('_') || name.endsWith('_')) {
      return { ok: false, reason: '先頭・末尾に _ は使えません' }
    }
    return { ok: true, kind: 'core', name }
  }
  const match = PLUGIN_TOOL_PATTERN.exec(name)
  if (!match) {
    return { ok: false, reason: 'プラグインのツール名は `<plugin>__<tool>` の形で、`__` は 1 か所だけです' }
  }
  return { ok: true, kind: 'plugin', name, plugin: match[1]!, tool: match[2]! }
}

export function isValidToolName(name: string): boolean {
  return checkToolName(name).ok
}

/** プラグインのツール名を組み立てる。規則に合わなければ投げる（登録時に早く気づかせるため）。 */
export function pluginToolName(plugin: string, tool: string): string {
  const name = `${plugin}__${tool}`
  const check = checkToolName(name)
  if (!check.ok || check.kind !== 'plugin') {
    throw new Error(`ツール名「${name}」は規則に合いません: ${check.ok ? '`__` が必要です' : check.reason}`)
  }
  return name
}
