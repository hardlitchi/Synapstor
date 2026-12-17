/**
 * 見本用の ULID。本物と同じ 26 文字の Crockford base32 で、時刻の部分も本物と同じ並びにする
 * （一覧を id で並べたときに時刻順になる、という性質を見本でも崩さないため）。
 * 乱数の部分は連番から作り、読み込むたびに id が変わらないようにしている
 * （URL に id が入るので、再読み込みで別の文書に飛ばないように）。
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

let seq = 0

export function mockUlid(timeMs: number): string {
  let time = ''
  let t = Math.floor(timeMs)
  for (let i = 0; i < 10; i += 1) {
    time = ALPHABET[t % 32] + time
    t = Math.floor(t / 32)
  }
  seq += 1
  let rand = ''
  let n = seq * 2654435761
  for (let i = 0; i < 16; i += 1) {
    rand += ALPHABET[n % 32]
    n = Math.floor(n / 32) + seq * (i + 7)
  }
  return time + rand
}
