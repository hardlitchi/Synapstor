import { lifecycleOf, type ActivityAction, type ActivityGroup, type ChangeKind, type EdgeType, type FileKind, type Lifecycle, type NodeStatus, type RevisionState, type SessionLiveness, type TodoState } from '@synapstor/shared'

/**
 * 画面に出す言葉と書式。
 *
 * 用語は decisions §9 の 1 意味 1 語に揃える: 下書き = status draft、変更提案 = proposed の版、
 * 版 = revision、保管済み = archived、引退 = deprecated（§28）、メモ = scratchpad。
 *
 * git / フォージの語の扱いは decisions §29 に従う。ナレッジ（ノード）の操作文言には「ブランチ」
 * 「コミット」「プルリクエスト」を出さない（CLAUDE.md の用語表: 保管庫 = repository、下書き = 未送信の変更、
 * 提案 = pull request）。一方、/repos と状況画面は git の実際の様子を見せる画面なので、ブランチ名・
 * 「未コミット」「未 push」・「PR」の表記をそのまま出している（WorktreeLine / PullLine / ReposView / DashboardView）。
 * 「提案」と「変更提案」の画面での使い分け: 承認待ちの版（proposed）は「変更提案」が本線（ヘッダーのナビ・
 * 承認画面・保護の説明）で、「提案」だけの表記は活動の記録の種別ラベル（ActivityList）と
 * 提案画面の「〜に提案」という短い言い回しに限られる。ラベルを足すときは
 * 各画面に直書きせずここに足し、同じものが画面ごとに別の名前で呼ばれないようにする。
 */

export const KIND_LABELS: Record<string, string> = {
  spec: '仕様',
  adr: '決定記録',
  task: 'タスク',
  memory: '記憶',
  scratchpad: 'メモ',
  project: 'プロジェクト',
  app: 'アプリ',
  architecture: '構成図（旧）',
}

export const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? kind

/** 添付の種類（サーバーが中身から決めた kind）。本文のキャプションと情報欄で同じ語を使う。 */
export const FILE_KIND_LABELS: Record<FileKind, string> = {
  image: '画像',
  video: '動画',
  audio: '音声',
  pdf: 'PDF',
  download: 'ファイル',
}

export const STATUS_LABELS: Record<NodeStatus, string> = {
  draft: '下書き',
  active: '公開',
  // 「引退」= 役目を終えたが経緯として残すもの（decisions §28）。保管済み（= 削除）・セッションの「終了」・task の「完了」と紛れない語
  deprecated: '引退',
  archived: '保管済み',
}

/** 引退の理由（lifecycle:* タグ）の画面の語。 */
export const LIFECYCLE_LABELS: Record<Lifecycle, string> = {
  done: '完了',
  withdrawn: '取り下げ',
  obsolete: '廃止',
  superseded: '置き換え',
}

export function lifecycleLabel(tags: readonly string[]): string | null {
  const value = lifecycleOf(tags)
  return value ? LIFECYCLE_LABELS[value] : null
}

export const REVISION_STATE_LABELS: Record<RevisionState, string> = {
  applied: '適用済み',
  proposed: '変更提案',
  rejected: '却下',
  conflicted: '衝突',
  merged: 'マージ済み',
}

export const CHANGE_LABELS: Record<ChangeKind, string> = {
  created: '作成',
  updated: '更新',
  moved: '移動',
  archived: '保管',
  proposed: '変更提案',
  approved: '承認',
  rejected: '却下',
  conflicted: '衝突',
}

/**
 * 「最近の更新」の操作（decisions §34）。change_log の kind を引退・復元・担当に分けたもの。
 * 保管（archived）は人の画面では「削除」と呼ぶ（削除の記録と同じ語。§23）。
 */
export const ACTIVITY_LABELS: Record<ActivityAction, string> = {
  created: '作成',
  updated: '更新',
  moved: '移動',
  retired: '引退',
  archived: '削除',
  restored: '元に戻した',
  lease: '担当',
  proposed: '変更提案',
  approved: '承認',
  rejected: '却下',
  conflicted: '衝突',
}

/** 絞り込みの束。 */
export const ACTIVITY_GROUP_LABELS: Record<ActivityGroup, string> = {
  edit: '作成・更新・移動',
  review: '変更提案と判断',
  retire: '引退・削除',
  lease: 'タスクの担当',
}

/** ダッシュボードの ToDo（タスク）の状態。タグ state:blocked|doing|todo|done の呼びかた。 */
export const TODO_STATE_LABELS: Record<TodoState, string> = {
  blocked: '保留中',
  doing: '作業中',
  todo: '未着手',
  done: '完了',
}

/** つながりの種類。図の凡例と絞り込みに出す。 */
export const EDGE_LABELS: Record<EdgeType, string> = {
  depends_on: '依存',
  supersedes: '置き換え',
  refs: '関連',
  link: '本文のリンク',
}

/**
 * つながりを、選んだノードから見た向きで呼ぶ（out = こちらが指している、in = 指されている）。
 * 依存先・置き換え元・関連はメタデータ欄（MetaPane）の呼びかたに揃えている。
 */
export const EDGE_DIRECTION_LABELS: Record<EdgeType, { out: string; in: string }> = {
  depends_on: { out: '依存先', in: '依存元' },
  supersedes: { out: '置き換え元', in: '置き換え先' },
  refs: { out: '関連', in: '関連' },
  link: { out: 'リンク先', in: '参照元' },
}

export const LIVENESS_LABELS: Record<SessionLiveness, string> = {
  working: '作業中',
  paused: '一時停止',
  stalled: '停止?',
  ended: '終了',
}

/** `agent:claude-code` → 役割と名前。画面では名前を出し、役割は印で示す。 */
export function splitActor(actor: string): { role: 'human' | 'agent'; name: string } {
  const [role, ...rest] = actor.split(':')
  return { role: role === 'human' ? 'human' : 'agent', name: rest.join(':') || actor }
}

export type VendorKey = 'claude' | 'gemini' | 'antigravity' | 'other'

/**
 * セッションの vendor（MCP clientInfo 由来の参考値）を、バッジの色の群に寄せる。
 * 製品名は版ごとに揺れる（claude-code / claude-desktop、gemini-cli / gemini-code-assist）ので前方一致で見る。
 */
export function vendorKey(vendor: string | null | undefined): VendorKey {
  const value = (vendor ?? '').toLowerCase()
  if (value.startsWith('claude')) return 'claude'
  if (value.startsWith('gemini')) return 'gemini'
  if (value.startsWith('antigravity')) return 'antigravity'
  return 'other'
}

const VENDOR_NAMES: Record<VendorKey, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
  other: 'その他',
}

export function vendorName(vendor: string | null | undefined): string {
  const key = vendorKey(vendor)
  return key === 'other' ? vendor || VENDOR_NAMES.other : VENDOR_NAMES[key]
}

const rtf = new Intl.RelativeTimeFormat('ja', { numeric: 'auto' })

/** 「3 分前」。1 分未満は「たった今」（秒を出すと数字が踊って落ち着かない）。 */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const diff = Date.parse(iso) - now
  const abs = Math.abs(diff)
  if (abs < 60_000) return 'たった今'
  if (abs < 3_600_000) return rtf.format(Math.round(diff / 60_000), 'minute')
  if (abs < 86_400_000) return rtf.format(Math.round(diff / 3_600_000), 'hour')
  if (abs < 30 * 86_400_000) return rtf.format(Math.round(diff / 86_400_000), 'day')
  return formatDate(iso)
}

const dateFmt = new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' })
const dateTimeFmt = new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

export const formatDate = (iso: string): string => dateFmt.format(new Date(iso))
export const formatDateTime = (iso: string): string => dateTimeFmt.format(new Date(iso))

// --- デザイン（decisions §42）。画面では「デザイン」の 1 語（テーマ・スキンとは呼ばない） ---

/** 本文の書体（DESIGN_BODY_FONTS）。 */
export const DESIGN_BODY_FONT_LABELS = { default: '標準', mincho: '明朝', gothic: 'ゴシック' } as const
/** 見出しの書体（DESIGN_HEADING_FONTS）。 */
export const DESIGN_HEADING_FONT_LABELS = { body: '本文と同じ', mincho: '明朝', gothic: 'ゴシック' } as const
/** 表のセルの余白（DESIGN_TABLE_PADDINGS）。 */
export const DESIGN_PADDING_LABELS = { compact: '狭い', normal: '標準', roomy: '広い' } as const
/** 全体の既定（予約名 default）の呼び名。 */
export const DEFAULT_DESIGN_LABEL = '全体の既定'
