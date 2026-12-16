// リンクカードの画像・動画の置き場（中身の sha256 を名前にしたファイル）。images.ts と videos.ts が共用する。
// DB の外に置くのは、作り直せる控えで、ミラー・backup に運ぶ必要がなく、使われなくなったら消してよいから（添付の files とは別）。
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SHA256_NAME = /^[0-9a-f]{64}$/

export class ShaFileStore {
  private total: number | null = null

  constructor(
    readonly dir: string,
    private readonly totalMaxBytes: number,
  ) {}

  /** 置く。名前（sha256）を返す。合計の上限を超えるなら置かずに null。 */
  put(bytes: Uint8Array): string | null {
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const path = join(this.dir, sha256)
    try {
      statSync(path)
      return sha256 // 同じ中身は 1 つだけ置く
    } catch {
      // まだ無い
    }
    if (this.totalBytes() + bytes.length > this.totalMaxBytes) return null
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, bytes, { mode: 0o600 })
    renameSync(tmp, path)
    this.total = this.totalBytes() + bytes.length
    return sha256
  }

  /** ファイルのパス。名前は sha256 の形だけを受ける（パスを組ませない）。無ければ null。 */
  pathOf(sha256: string): { path: string; size: number } | null {
    if (!SHA256_NAME.test(sha256)) return null
    const path = join(this.dir, sha256)
    try {
      const st = statSync(path)
      return st.isFile() ? { path, size: st.size } : null
    } catch {
      return null
    }
  }

  read(sha256: string): Buffer | null {
    const found = this.pathOf(sha256)
    if (!found) return null
    try {
      return readFileSync(found.path)
    } catch {
      return null
    }
  }

  /** どの控えからも指されていないファイルを消す。消した数。 */
  prune(referenced: ReadonlySet<string>): number {
    let removed = 0
    let total = 0
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch {
      this.total = 0
      return 0
    }
    for (const name of names) {
      const path = join(this.dir, name)
      // 書きかけ（.tmp）は 1 時間より古ければ消す。sha256 の形でない名前は触らない（人が置いたものかもしれない）
      if (name.endsWith('.tmp')) {
        try {
          if (Date.now() - statSync(path).mtimeMs > 3600_000) unlinkSync(path)
        } catch {
          // 消えていれば十分
        }
        continue
      }
      if (!SHA256_NAME.test(name)) continue
      try {
        if (!referenced.has(name)) {
          unlinkSync(path)
          removed++
        } else {
          total += statSync(path).size
        }
      } catch {
        // 同時に消えた
      }
    }
    this.total = total
    return removed
  }

  private totalBytes(): number {
    if (this.total !== null) return this.total
    let total = 0
    try {
      for (const name of readdirSync(this.dir)) {
        if (SHA256_NAME.test(name)) total += statSync(join(this.dir, name)).size
      }
    } catch {
      // まだ置き場が無い
    }
    this.total = total
    return total
  }
}
