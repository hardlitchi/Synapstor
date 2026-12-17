/**
 * フォージ（GitHub・GitLab・Forgejo）の写し（decisions §29 の第 2 段）。
 *
 * サーバーが、運用者が設定ファイルに書いたフォージだけを読み取り専用のトークンでポーリングし、
 * repos に入っているリポジトリの PR / MR と、その head の CI の結果を写す。書き込みはしない。
 * Webhook は受けない（リバースプロキシの mTLS の外に新しい入口を足さないため）。
 *
 * フォージから来る文字列（題名・ブランチ名・作者名）は他人が書けるので非信頼として扱う。
 * ノードの本文には入れず、軽いテーブルに分けて持ち、画面ではテキストとして描くだけにする。
 * リンクは API の html_url を使わず、設定のベース URL と番号から組み立てる。
 */

export const FORGE_TYPES = ['github', 'gitlab', 'forgejo'] as const
export type ForgeType = (typeof FORGE_TYPES)[number]

export const PULL_STATES = ['open', 'merged', 'closed'] as const
export type PullState = (typeof PULL_STATES)[number]

/** CI の結果をまとめた 3 つ。CI が無い・読めないときは null。 */
export const CI_STATES = ['success', 'failure', 'pending'] as const
export type CiState = (typeof CI_STATES)[number]

/** フォージから写した PR / MR 1 つ。 */
export interface ForgePull {
  repo_key: string
  number: number
  state: PullState
  draft: boolean
  title: string
  source_branch: string | null
  target_branch: string | null
  head_sha: string | null
  author: string | null
  ci: CiState | null
  updated_at: string
  fetched_at: string
}

/** 画面に返す形。url は設定のベース URL と番号から作る。 */
export interface PullView extends ForgePull {
  url: string | null
}

/** リポジトリ 1 つ分の取り込みの様子。 */
export interface ForgeRepoStatus {
  repo_key: string
  /** 設定のフォージの id（設定ファイルに書いた名前）。 */
  forge_id: string
  /** 最後に取り込めた時刻。 */
  fetched_at: string | null
  /** 最後の取り込みの失敗（画面に出す短い日本語。応答の本文やトークンは入れない）。成功したら null。 */
  error: string | null
  checked_at: string
}

/** 画面に出すフォージの名前（設定の type から。題名などの文字列からは推測しない）。 */
export const FORGE_TYPE_LABELS: Record<ForgeType, string> = { github: 'GitHub', gitlab: 'GitLab', forgejo: 'Forgejo' }

/**
 * フォージから来た 1 行の文字列を、表示してよい形にする。制御文字・bidi の制御文字を落とし、長さを切る。
 * 何も残らなければ null。
 */
export function sanitizeForgeText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩﻿]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
  return cleaned === '' ? null : cleaned
}
