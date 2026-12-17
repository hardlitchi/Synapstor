import {
  isSafeRefName,
  normalizeRepoKey,
  sanitizeWorktreeLabel,
  type Actor,
  type ReportStatusInput,
} from '@synapstor/shared'
import type { z } from 'zod'
import type { WorktreeUpsert } from '../repositories.js'
import { sha256Hex } from '../util/text.js'

type ParsedReport = z.output<typeof ReportStatusInput>

/**
 * サーバー側の作業コピーの id。端末が送った id に端末名を混ぜてから縮める。
 * 端末の id は端末ごとの salt から作るのでふつうは衝突しないが、別の端末（別の作業者）が同じ id を
 * 送って他人の作業コピーの行を上書きできないようにするため（host はトークンか引数から決まる）。
 */
export function serverWorktreeId(host: string | null, clientId: string): string {
  return sha256Hex(`${host ?? ''}\0${clientId}`).slice(0, 32)
}

/**
 * report_status の git_* から、作業コピーの上書きの中身を組む。worktree_id が無ければ null（何も書かない）。
 * ブランチ名・upstream は他人が付けられる文字列でもあるので、表示を壊すものは入れずに null にする
 * （報告そのものは断らない。作業の記録のほうが大事なため）。
 */
export function worktreeUpsertFrom(parsed: ParsedReport, host: string | null, actor: Actor, at: string): WorktreeUpsert | null {
  if (!parsed.worktree_id) return null
  const ref = (value: string | undefined) => (value !== undefined && isSafeRefName(value) ? value : null)
  // repo_key は start の project= からだけ取る（update には付いてこない。付いてこなくても今の値を残す）
  const repoKey = parsed.action === 'start' && parsed.project ? normalizeRepoKey(parsed.project) : null
  return {
    id: serverWorktreeId(host, parsed.worktree_id),
    host,
    repoKey,
    label: sanitizeWorktreeLabel(parsed.worktree_label) ?? null,
    partial: parsed.git_head === undefined,
    branch: ref(parsed.git_branch),
    head: parsed.git_head ?? null,
    upstream: ref(parsed.git_upstream),
    ahead: parsed.git_ahead ?? null,
    behind: parsed.git_behind ?? null,
    dirty: parsed.git_dirty ?? null,
    actor,
    at,
  }
}
