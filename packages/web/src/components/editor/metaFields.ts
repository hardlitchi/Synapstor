/** 編集画面のメタデータ欄の中身。入力欄に合わせて文字列で持ち、保存時に API の形へ直す。 */
export interface MetaFields {
  title: string
  tldr: string
  /** カンマか空白区切り。保存時に配列へ直す。 */
  tags: string
  status: 'draft' | 'active' | 'deprecated'
  /** project / app のリポジトリ（git の remote の URL）。改行・空白・カンマ区切り。保存時にサーバーが正規化する。 */
  repos: string
}

export function parseRepos(text: string): string[] {
  return Array.from(new Set(text.split(/[\s,、]+/).map((repo) => repo.trim()).filter(Boolean)))
}

export function parseTags(text: string): string[] {
  return Array.from(new Set(text.split(/[\s,、]+/).map((tag) => tag.trim()).filter(Boolean)))
}
