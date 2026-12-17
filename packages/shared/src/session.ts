import { z } from 'zod'
import { ActorSchema } from './actor.js'
import { TimestampSchema, UlidSchema } from './ids.js'
import { LIMITS } from './limits.js'

/**
 * 作業セッション（状況ダッシュボード用、decisions §13）。
 *
 * ノードと違って版管理しない。数分おきに last_seen_at が変わるものを
 * 全文スナップショットで積むと revisions が無意味に膨らむため、軽いテーブルに分けた。
 * 「作業中 / 停止?」は last_seen_at からの経過で決める。報告・ツール呼び出し・フックのどれが進めてもよく、
 * どれか 1 つに頼らない（フックの無いクライアントでも、呼び忘れたエージェントでも表示が成り立つように）。
 */
/**
 * 端末名。`<client>.<host>` の形で actor にも入る（agent:claude-code.laptop）ので、点を含めない。
 * 40 文字に抑えるのは、actor の名前（64 文字まで）に製品名と合わせて収めるため。
 */
export const HOST_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/

/**
 * Claude Code on the web（claude.ai のクラウドのセッション）のセッション id（`session_01...`）。
 * 使い捨てのコンテナには Synapstor の CLI もフックの資格情報も無く、コネクタ（OAuth の 1 主体）から
 * 報告するしかない。同じ主体のセッションが並ぶので、これで行を見分け、画面からそのセッションを開けるようにする。
 * URL ではなく id だけを受けるのは、リンクをサーバーが固定の形から組み立てる（任意の宛先へのリンクを書かせない）ため。
 */
export const REMOTE_SESSION_ID_PATTERN = /^session_[0-9A-Za-z]{16,64}$/

/** remote_session_id から claude.ai のセッションの URL を組む。形の合わないものは null（リンクにしない）。 */
export function remoteSessionUrl(id: string | null | undefined): string | null {
  return id && REMOTE_SESSION_ID_PATTERN.test(id) ? `https://claude.ai/code/${id}` : null
}

/**
 * hostname の出力など、ばらばらな書きかたを端末名に揃える（`Synaps-MacBook.local` → `synaps-macbook`）。
 * エージェントが FQDN や大文字で送ってきても断らずに受けたいので、拒否ではなく正規化にしている。
 * 何も残らなければ null。
 */
export function normalizeHostName(value: string | null | undefined): string | null {
  if (!value) return null
  const first = value.trim().toLowerCase().split('.')[0] ?? ''
  const cleaned = first.replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 40).replace(/[-_]+$/, '')
  return HOST_NAME_PATTERN.test(cleaned) ? cleaned : null
}

/**
 * プロジェクトの手がかり（git の remote か名前）を、プロジェクトノードを引く形に揃える。
 * `git@github.com:Owner/Repo.git` も `https://user:token@github.com/owner/repo` も
 * `ssh://git@GitHub.com:22/owner/repo.git/` も `github.com/owner/repo` も、
 * key = `github.com/owner/repo`、slug = `repo` になる。
 *
 * 吸収するもの: ssh / https / git / scp 形式の違い、末尾の `.git` と `/`、ホスト名とパスの大文字小文字
 * （GitHub・GitLab はどちらも区別しない）、URL の利用者名・トークン、ポート番号。
 * ポートを落とすのは、同じリポジトリを ssh（:2222 など）と https（:443）で別のポートから
 * clone していても同じキーにしたいため。同じホストの別ポートで別の Git サーバーを動かす構成は想定しない。
 * 利用者名・トークンはここで落とす（ダッシュボードやタグに資格情報を残さないため。CLI でも送る前に同じ関数を通す）。
 *
 * key はリモートを特定できたときだけ。名前だけなら key は null で、slug から `/projects/<slug>` を引く。
 */
export function normalizeProjectSource(value: string | null | undefined): { key: string | null; slug: string } | null {
  const raw = value?.trim()
  if (!raw) return null
  let host: string | null = null
  let path = raw
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? safeUrl(raw) : null
  if (url) {
    host = url.hostname
    path = decodeURIComponentSafe(url.pathname)
  } else {
    // scp 形式（git@github.com:owner/repo.git）。Windows のドライブ文字（C:\...）は名前として扱う。
    // 利用者名があれば、ssh の別名（git@myserver:team/repo）のような点の無いホストも受ける
    const scp = /^(?:([^@/\s]+)@)?([a-z0-9][a-z0-9.-]*):(?!\\)(.+)$/i.exec(raw)
    if (scp && (scp[1] !== undefined || /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(scp[2]!) || scp[2]!.toLowerCase() === 'localhost')) {
      host = scp[2]!
      path = scp[3]!
    } else if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\/[^/]+\/./i.test(raw)) {
      // スキーム無しの `github.com/owner/repo`（正規化済みのキーをそのまま渡された場合も同じ形になる）
      const slash = raw.indexOf('/')
      host = raw.slice(0, slash)
      path = raw.slice(slash + 1)
    }
  }
  const segments = path
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s !== '' && s !== '.' && s !== '..')
  const last = segments.at(-1)?.replace(/\.git$/i, '')
  if (!last) return null
  const slug = projectSlug(last)
  if (!slug) return null
  if (!host || segments.length < 2) return { key: null, slug }
  const parts = [host.toLowerCase(), ...segments.slice(0, -1).map((s) => s.toLowerCase()), last.toLowerCase()]
  const key = parts.map((s) => s.replace(/[^\p{Ll}\p{Lo}\p{N}._-]+/gu, '-')).join('/')
  return { key, slug }
}

/**
 * リポジトリの URL を、project / app ノードの repos に入れるキーにする。リモートとして読めなければ null。
 * report_status の project と repos の照合は、両方をこの関数に通してから比べる。
 */
export function normalizeRepoKey(value: string | null | undefined): string | null {
  return normalizeProjectSource(value)?.key ?? null
}

/** パスの 1 段に使える形にする（小文字・数字・かな漢字と . _ -、先頭は記号以外）。 */
function projectSlug(value: string): string | null {
  const cleaned = value
    .toLowerCase()
    .replace(/[^\p{Ll}\p{Lm}\p{Lo}\p{N}\p{M}._-]+/gu, '-')
    .replace(/^[^\p{Ll}\p{Lo}\p{N}]+/u, '')
    .slice(0, 60)
    .replace(/[-_.]+$/, '')
  return cleaned === '' ? null : cleaned
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * セッションの始めかた（0006_session_source.sql）。
 * report はエージェントが report_status で、auto はサーバーがツール呼び出しを見て、hook はクライアントのフックが始めた。
 */
export const SESSION_SOURCES = ['report', 'auto', 'hook'] as const
export const SessionSourceSchema = z.enum(SESSION_SOURCES)
export type SessionSource = z.infer<typeof SessionSourceSchema>

export const SESSION_STATES = ['active', 'ended'] as const
export const SessionStateSchema = z.enum(SESSION_STATES)
export type SessionState = z.infer<typeof SessionStateSchema>

export const SessionSchema = z.object({
  id: UlidSchema,
  actor: ActorSchema,
  /**
   * どのエージェント製品か（claude-code, gemini-cli, antigravity など）。
   * MCP の clientInfo からの参考値で、権限の判断には使わない（decisions §8）。
   */
  vendor: z.string().max(64).nullable(),
  /**
   * どの端末で動いている作業か（サーバー名・PC 名）。report_status の host か、接続トークンに
   * 結び付いた端末名から決まる。表示と絞り込みのためのラベルで、権限の判断には使わない。
   */
  host: z.string().regex(HOST_NAME_PATTERN).nullable(),
  /** 関係する project / app ノードの id。無所属の作業もあるので任意。 */
  project_ref: UlidSchema.nullable(),
  title: z.string().max(200),
  state: SessionStateSchema,
  source: SessionSourceSchema,
  started_at: TimestampSchema,
  last_seen_at: TimestampSchema,
  ended_at: TimestampSchema.nullable(),
  summary: z.string().max(LIMITS.statusMessageMaxChars).nullable(),
  /** 一時停止（レート制限等）が解除される予定時刻。null なら一時停止中ではない。 */
  paused_until: TimestampSchema.nullable().optional(),
  /** 一時停止の理由（rate_limit, token_quota 等）。 */
  pause_reason: z.string().max(64).nullable().optional(),
  /** どの作業コピーでの作業か（worktree.ts、decisions §29）。フックが git の状態を送ったときだけ入る。 */
  worktree_id: z.string().max(32).nullable().optional(),
  /** Claude Code on the web のセッション id（REMOTE_SESSION_ID_PATTERN）。報告に添えられたときだけ入る。 */
  remote_session_id: z.string().regex(REMOTE_SESSION_ID_PATTERN).nullable().optional(),
})
export type Session = z.infer<typeof SessionSchema>

export const SESSION_EVENT_KINDS = ['start', 'update', 'end'] as const
export const SessionEventKindSchema = z.enum(SESSION_EVENT_KINDS)
export type SessionEventKind = z.infer<typeof SessionEventKindSchema>

/** 追記専用（DB のトリガで更新・削除を禁じる）。 */
export const SessionEventSchema = z.object({
  id: UlidSchema,
  session_id: UlidSchema,
  at: TimestampSchema,
  kind: SessionEventKindSchema,
  message: z.string().max(LIMITS.statusMessageMaxChars),
})
export type SessionEvent = z.infer<typeof SessionEventSchema>

/** 画面に出す生死の判定。ended 以外は paused_until、last_seen_at と LIMITS.sessionStallMs で決める。 */
export type SessionLiveness = 'working' | 'paused' | 'stalled' | 'ended'

export function sessionLiveness(session: Pick<Session, 'state' | 'last_seen_at'> & { paused_until?: string | null }, now: Date): SessionLiveness {
  if (session.state === 'ended') return 'ended'
  if (session.paused_until && Date.parse(session.paused_until) > now.getTime()) return 'paused'
  const elapsed = now.getTime() - Date.parse(session.last_seen_at)
  return elapsed > LIMITS.sessionStallMs ? 'stalled' : 'working'
}
