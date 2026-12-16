import { randomBytes } from 'node:crypto'
import type { Clock } from './clock.js'

/**
 * ULID の採番（単調増加つき）。
 *
 * 依存を足さずに自前で持つのは、必要なのが 30 行ほどで、しかも「同じミリ秒に 2 つ採番したら
 * 乱数部を +1 する」単調性が欲しいから。revisions や change_log を id 順に読めば
 * 書いた順になる、という前提（shared/ids.ts）を同一ミリ秒の連続書き込みでも崩さないため。
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TIME_LEN = 10
const RANDOM_LEN = 16

export type IdGenerator = () => string

export function createUlidGenerator(clock: Clock): IdGenerator {
  let lastTime = -1
  let lastRandom: number[] = []

  return () => {
    let time = clock.now().getTime()
    if (time <= lastTime) {
      // 時計が戻った・同じミリ秒: 時刻は前のまま、乱数部を 1 増やして順序を保つ
      time = lastTime
      lastRandom = increment(lastRandom)
    } else {
      lastTime = time
      lastRandom = freshRandom()
    }
    return encodeTime(time) + lastRandom.map((digit) => ALPHABET[digit]).join('')
  }
}

function encodeTime(time: number): string {
  let out = ''
  let rest = time
  for (let i = 0; i < TIME_LEN; i++) {
    out = ALPHABET[rest % 32] + out
    rest = Math.floor(rest / 32)
  }
  return out
}

function freshRandom(): number[] {
  const bytes = randomBytes(RANDOM_LEN)
  // 先頭桁を 0–15 に抑え、+1 を繰り返しても 80 bit を溢れにくくする
  return Array.from(bytes, (byte, i) => (i === 0 ? byte % 16 : byte % 32))
}

function increment(digits: number[]): number[] {
  const next = [...digits]
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i]! < 31) {
      next[i]! += 1
      return next
    }
    next[i] = 0
  }
  // 80 bit を使い切ることは現実には起きないが、起きたら重複より失敗を選ぶ
  throw new Error('ULID の乱数部が同一ミリ秒内で溢れました')
}
