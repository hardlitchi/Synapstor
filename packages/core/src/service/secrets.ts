/**
 * 書き込みに紛れた秘密（鍵・トークン）を見つける（2026-11-20 利用者の判断）。
 *
 * revisions は追記のみで、書いてしまった本文は archive でも消えない（decisions §6）。消す手段を作ると
 * 追記のみの原則に例外ができるので、代わりに入口で止める。
 *
 * 誤検知で正しい書き込みを断ると、エージェントは言い換えて送り直すしかなく、手間のわりに得るものが無い。
 * そこで「形だけで秘密と言い切れるもの」に絞る: 発行元が決まった接頭辞と長さを持つトークンと、
 * 中身の続く秘密鍵の PEM。パスワードらしい語や長いだけの乱数（ハッシュ・ULID・コミット SHA と区別できない）は見ない。
 * 長さの下限は、文書の例示（`ghp_xxxx`、`syn_...`）に当たらず、本物には必ず当たる長さにしている。
 */

export interface SecretFinding {
  /** 何の秘密に見えるか（エージェントに返すので英語）。 */
  kind: string
  /** 一致した文字列。返すときは伏せる（maskSecret）。 */
  match: string
}

const PATTERNS: ReadonlyArray<{ kind: string; re: RegExp }> = [
  // 見出しだけ（入力欄の placeholder や手順の説明）は通す。中身の base64 が続くときだけ
  // ヘッダ行の値は \r を除外して \r?\n とのバックトラック（ReDoS）を防ぐ
  { kind: 'private key (PEM)', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[ \t]*\r?\n(?:[A-Za-z-]+: [^\r\n]*\r?\n)*\s*[A-Za-z0-9+/=]{40,}/g },
  { kind: 'AWS access key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { kind: 'GitHub fine-grained token', re: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g },
  { kind: 'GitLab token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{20,}/g },
  { kind: 'Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{32,}/g },
  { kind: 'OpenAI API key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}/g },
  { kind: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'Stripe secret key', re: /\b[sr]k_live_[0-9A-Za-z]{24,}\b/g },
  // Synapstor 自身の接続トークン・OAuth のトークン（randomSecret(32) の base64url は 43 文字）
  { kind: 'Synapstor token', re: /\bsyn_(?:at_|rt_)?[A-Za-z0-9_-]{40,}/g },
]

export function findSecrets(text: string): SecretFinding[] {
  if (!text) return []
  const found: SecretFinding[] = []
  for (const { kind, re } of PATTERNS) {
    for (const match of text.matchAll(re)) {
      // sk-ant- は OpenAI の形にも当たる。同じ文字列は先に当たった名前だけで返す
      if (found.some((f) => f.match.includes(match[0]) || match[0].includes(f.match))) continue
      found.push({ kind, match: match[0] })
    }
  }
  return found
}

/**
 * 書き込みの前後で「新しく入った」秘密だけを返す。この検査を入れる前から本文にあったものまで断ると、
 * そのノードはタグ 1 つ変えられなくなる（既にある秘密は書き込みを止めても消えない）。
 */
export function newSecrets(next: string, previous: string | undefined): SecretFinding[] {
  const before = new Set(findSecrets(previous ?? '').map((f) => f.match))
  return findSecrets(next).filter((f) => !before.has(f.match))
}

/** エラーに載せる形。先頭の 4 文字だけ見せる（どの文字列か分かれば足り、全体を返すとログに残る）。 */
export function maskSecret(value: string): string {
  return `${Array.from(value).slice(0, 4).join('')}…(${Array.from(value).length} chars)`
}
