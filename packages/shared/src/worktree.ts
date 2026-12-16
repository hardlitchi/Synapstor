import { z } from 'zod'
import { HOST_NAME_PATTERN } from './session.js'
import { TimestampSchema } from './ids.js'

/**
 * 作業コピー（端末上の clone / worktree、decisions §29）。
 *
 * リポジトリとセッションとタスクの紐づきの「正」は各端末の git にある（フォージには
 * どの端末のどのフォルダでどのブランチを触っているかが無い）。そこで端末のフック（synapstor hook）が
 * git から読んだ状態を report_status に添えて送り、サーバーはそれを版管理しない軽いテーブルに上書きする
 * （sessions と同じ理由: 数分おきに変わるものを全文スナップショットで積まない）。
 *
 * 送るのは数と名前だけで、絶対パス・ファイル名・差分・コミットメッセージは送らない。
 * 作業コピーの id は端末ごとの乱数（salt）と実パスのハッシュで、サーバーからパスは割り出せない。
 */

/** 端末が送る作業コピーの id（sha256 の先頭 32 桁の 16 進）。 */
export const WORKTREE_ID_PATTERN = /^[0-9a-f]{32}$/

/** HEAD のコミット（短縮でも完全でも。SHA-1 / SHA-256）。 */
export const GIT_HEAD_PATTERN = /^[0-9a-f]{7,64}$/

/**
 * ブランチ名・upstream 名に入れてよいか。git の ref 名の規則のうち、表示を壊すもの
 * （制御文字・空白・bidi の制御文字）だけを断る。ブランチ名は他人が付けられる文字列でもあるので
 * （fork の PR を checkout したときなど）、画面と MCP の出力に出す前にここで止める。
 */
const UNSAFE_REF_CHARS = /[\u0000- \u007f‎‏‪-‮⁦-⁩~^:?*[\\]/

export function isSafeRefName(value: string): boolean {
  return value.length > 0 && value.length <= 255 && !UNSAFE_REF_CHARS.test(value) && !value.includes('..')
}

/** フォルダ名（basename）に入れてよい文字。表示用のラベルなので、壊れる文字だけを落として受ける。 */
export function sanitizeWorktreeLabel(value: string | null | undefined): string | null {
  if (!value) return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩/\\]+/g, '').trim().slice(0, 100)
  return cleaned === '' ? null : cleaned
}

export const WorktreeSchema = z.object({
  /** サーバー側の id。端末が送った id と端末名から作る（同じ id を別の端末から上書きさせないため）。 */
  id: z.string().regex(WORKTREE_ID_PATTERN),
  host: z.string().regex(HOST_NAME_PATTERN).nullable(),
  /** normalizeRepoKey のキー（host/owner/repo）。remote の無いリポジトリは null。 */
  repo_key: z.string().max(300).nullable(),
  /** フォルダ名だけ。 */
  label: z.string().max(100),
  /** detached HEAD なら null。 */
  branch: z.string().max(255).nullable(),
  head: z.string().regex(GIT_HEAD_PATTERN).nullable(),
  upstream: z.string().max(255).nullable(),
  /** upstream より先にある（まだ push していない）コミットの数。upstream が無ければ null。 */
  ahead: z.number().int().min(0).nullable(),
  /** upstream より遅れているコミットの数（端末が最後に fetch した時点の）。 */
  behind: z.number().int().min(0).nullable(),
  /** 変更のあるファイルの数（追跡していないファイルは数えない）。読めなかったら null。 */
  dirty: z.number().int().min(0).nullable(),
  last_actor: z.string(),
  first_seen_at: TimestampSchema,
  last_seen_at: TimestampSchema,
  /** 人が「片付け済み」にした時刻。物理削除の代わり。また報告が来たら null に戻る。 */
  gone_at: TimestampSchema.nullable(),
})
export type Worktree = z.infer<typeof WorktreeSchema>

/** report_status に添えて送る git の状態（端末から。どれも任意）。 */
export interface WorktreeReport {
  worktree_id: string
  label: string | null
  branch: string | null
  head: string | null
  upstream: string | null
  ahead: number | null
  behind: number | null
  dirty: number | null
}

/** 手もとにだけ変更が残っているか（未コミットか、まだ push していないコミットがある）。 */
export function worktreeHasLocalChanges(worktree: Pick<Worktree, 'ahead' | 'dirty'>): boolean {
  return (worktree.dirty ?? 0) > 0 || (worktree.ahead ?? 0) > 0
}
