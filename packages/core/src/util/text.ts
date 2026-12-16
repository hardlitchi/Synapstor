import { createHash } from 'node:crypto'

/** 編集距離（Levenshtein）。NOT_FOUND の did_you_mean 用で、数千件のパスに対して回す程度の規模。 */
export function editDistance(a: string, b: string): number {
  const s = Array.from(a)
  const t = Array.from(b)
  if (s.length === 0) return t.length
  if (t.length === 0) return s.length
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i)
  for (let i = 1; i <= s.length; i++) {
    const current = [i]
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1
      current[j] = Math.min(prev[j]! + 1, current[j - 1]! + 1, prev[j - 1]! + cost)
    }
    prev = current
  }
  return prev[t.length]!
}

/**
 * 候補を近い順に並べる。
 * 打ち間違いだけでなく「段を 1 つ忘れた」（/auth と /architecture/auth）も拾いたいので、
 * 末尾の段が一致するものは距離を割り引く。遠すぎる候補は出さない（出すと誤誘導になる）。
 */
export function closestMatches(target: string, candidates: Iterable<string>, limit: number): string[] {
  const needle = target.toLowerCase()
  const lastSegment = needle.split('/').filter(Boolean).pop() ?? needle
  const threshold = Math.max(3, Math.ceil(Array.from(needle).length * 0.5))
  const scored: Array<{ value: string; score: number }> = []
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase()
    let score = editDistance(needle, lower)
    const candidateLast = lower.split('/').filter(Boolean).pop() ?? lower
    if (candidateLast === lastSegment) score = Math.min(score, 1)
    else if (lastSegment.length >= 3 && lower.includes(lastSegment)) score = Math.min(score, 2)
    if (score <= threshold) scored.push({ value: candidate, score })
  }
  scored.sort((x, y) => x.score - y.score || x.value.localeCompare(y.value))
  return scored.slice(0, limit).map((entry) => entry.value)
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * キー順を固定した JSON。冪等キーの要求ハッシュやカーソルのクエリハッシュで、
 * 同じ中身のオブジェクトがキーの順番違いで別物扱いされないようにするため。
 */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

/** UTF-8 のバイト数。本文の上限（LIMITS.bodyMaxBytes）はバイトで見る。 */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** 文字数で切り、切ったら印を付ける（REVISION_CONFLICT の diff を 2,000 字に収めるため）。 */
export function truncateWithMarker(text: string, max: number, marker = '\n… (truncated)'): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  const room = Math.max(0, max - Array.from(marker).length)
  return chars.slice(0, room).join('') + marker
}
