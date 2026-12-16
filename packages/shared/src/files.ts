import { ULID_PATTERN } from './ids.js'

/**
 * =============================================================================
 * 添付ファイル（decisions §22、adr 0013）
 * =============================================================================
 * 本体は /data の内容アドレスのファイル、メタデータは SQLite の files。
 * 種類は上げた人の申告（拡張子・Content-Type）ではなく、サーバーが中身から決める。
 * 画面とエージェントはここにある種類（kind）と mime だけを信じる。
 */

/** 画面での出しかた。download は画面の中で開かず、必ずダウンロードで配る。 */
export const FILE_KINDS = ['image', 'video', 'audio', 'pdf', 'download'] as const
export type FileKind = (typeof FILE_KINDS)[number]

export const FILE_STATUSES = ['active', 'archived', 'purged'] as const
export type FileStatus = (typeof FILE_STATUSES)[number]

export interface FileRecord {
  id: string
  sha256: string
  size: number
  /** サーバーが中身から決めた Content-Type。download は application/octet-stream。 */
  mime: string
  kind: FileKind
  /** 上げたときの名前（表示とダウンロードの名前だけに使う。保存先のパスには使わない）。 */
  name: string
  /** 画像の寸法（ヘッダから読めたもの）。 */
  width: number | null
  height: number | null
  /** 位置情報などを消せなかったかもしれない種類（AVIF・動画など）。画面で注意を出す。 */
  metadata_kept: boolean
  created_by: string
  created_at: string
  status: FileStatus
}

/** POST /api/files の応答。markdown は本文に差し込む記法。 */
export interface UploadFileResponse {
  file: FileRecord
  url: string
  markdown: string
  /** MCP の attach_file で、同じ作者・中身・名前の添付を返した（新しい行は作っていない）。 */
  reused?: boolean
}

export interface ListFilesResponse {
  items: FileRecord[]
}

/**
 * 本文に書く URL。`/api` を焼き込まないのは、本文は長く残り、API の場所を後から変えられなくなるため。
 * 名前は飾り（サーバーは id だけで引く）だが、URL を見ただけで何のファイルか分かるように付ける。
 */
export function fileUrl(id: string, name: string): string {
  return `/files/${id}/${encodeURIComponent(urlSafeName(name))}`
}

/** 記法。画像も動画も `![]()`（GitHub の user-attachments と同じ）、ダウンロードだけのものはリンク。 */
export function fileMarkdown(file: Pick<FileRecord, 'id' | 'name' | 'kind'>): string {
  const label = fileLabel(file.name)
  const url = fileUrl(file.id, file.name)
  return file.kind === 'download' ? `[${label}](${url})` : `![${label}](${url})`
}

/**
 * 記法の説明（`![説明]` / `[名前]`）に入れる名前。`]` や改行で記法が壊れないように空白に替える。
 * 置き換え（decisions §38）は、説明がこの形のまま（上げたときに入ったもの）かどうかで付け替えるかを決める。
 */
export function fileLabel(name: string): string {
  return name.replace(/[[\]\\\n\r]/g, ' ').trim() || 'file'
}

const FILE_URL = new RegExp(`^/files/(${ULID_PATTERN.source.slice(1, -1)})(?:/[^/?#]*)?$`)

/**
 * 本文の URL から添付の id を取り出す。厳密に照合し、少しでも外れたら null（`/files/<id>/../x` なども）。
 * 画面はこの id から URL を組み直して使う（書き手の URL をそのまま src に使わない）。
 */
export function parseFileUrl(src: string): string | null {
  const match = FILE_URL.exec(src)
  return match ? match[1]! : null
}

/** 本文が指している添付の id（重複なし）。node_files の索引と fetch_node の一覧に使う。 */
export function extractFileIds(body: string): string[] {
  const ids = new Set<string>()
  for (const match of body.matchAll(/\/files\/([0-7][0-9A-HJKMNP-TV-Z]{25})(?=[/)\s"'>\]]|$)/g)) ids.add(match[1]!)
  return [...ids]
}

/** 名前の URL 用の形。区切りや制御文字を落とし、長さを抑える。 */
function urlSafeName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f/\\?#%‪-‮⁦-⁩]/g, '').trim()
  return (cleaned || 'file').slice(0, 120)
}
