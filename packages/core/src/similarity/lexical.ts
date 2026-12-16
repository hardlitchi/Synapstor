import type { ExtractedText } from './text.js'

/**
 * 外へ出ない既定の測り方: 文字 n-gram の符号付き特徴ハッシュ（decisions §27、adr 0018）。
 *
 * モデルの取得も外向きの通信も要らず、同じ入力なら必ず同じベクトルになる。測っているのは字面の近さで、
 * 言い換えや日英の違いは拾えない（画面ではそう添える）。そのかわり、コピーして少し直したノード・同じ用語で
 * 同じ話題を書いたノードの重複検出には強い。
 *
 * - 日本語（漢字・かな）は文字 2-gram を主に、3-gram を少し足す（日本語は 2 文字の語が多く、3-gram だけだと疎すぎる）
 * - 英数字は単語 1-gram と、単語の中の文字 3-gram（語形の揺れ token/tokens を拾う）
 * - タグは分けずに 1 語（`#domain:auth`）。title と tldr は 3 倍、タグは 2 倍、本文は 1 倍
 * - 語の数は 1 + log(tf) で頭打ちにする（同じ語を何十回も書いたノードが、その語だけで決まらないように）
 * - 符号付きハッシュ（ハッシュの 1 bit で ±）にするのは、衝突した特徴が足し合わさって偏るのを打ち消すため
 *
 * 保存するのは TF だけで、IDF（どのノードにもある語を軽くする）は索引全体を見て掛ける（similarity/index.ts）。
 * IDF をベクトルに焼き込むと、ノードが 1 件増えるたびに全件を作り直すことになるため。
 */

export const LEXICAL_MODEL = 'ngram-hash-v1'
export const LEXICAL_DIMS = 1024

const WEIGHTS = { title: 3, tldr: 3, tags: 2, body: 1 } as const
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々]/u
const WORD = /[\p{L}\p{N}_]/u

/** 疎なベクトル（添字は昇順、重複なし）。 */
export interface SparseVector {
  index: Uint16Array
  value: Float32Array
}

export function lexicalFeatures(text: ExtractedText): SparseVector {
  const counts = new Map<string, number>()
  const add = (feature: string, weight: number) => counts.set(feature, (counts.get(feature) ?? 0) + weight)
  addText(text.title, WEIGHTS.title, add)
  addText(text.tldr, WEIGHTS.tldr, add)
  addText(text.body, WEIGHTS.body, add)
  for (const tag of text.tags) add(`#${tag.toLowerCase()}`, WEIGHTS.tags)

  const buckets = new Map<number, number>()
  for (const [feature, tf] of counts) {
    const hash = fnv1a(feature)
    const bucket = hash & (LEXICAL_DIMS - 1)
    const sign = (hash >>> 16) & 1 ? 1 : -1
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + sign * (1 + Math.log(tf)))
  }
  const entries = [...buckets].filter(([, value]) => value !== 0).sort((a, b) => a[0] - b[0])
  return {
    index: Uint16Array.from(entries.map(([bucket]) => bucket)),
    value: Float32Array.from(entries.map(([, value]) => value)),
  }
}

function addText(text: string, weight: number, add: (feature: string, weight: number) => void): void {
  const lower = text.toLowerCase()
  let run = ''
  let runIsCjk = false
  const flush = () => {
    if (run === '') return
    const chars = Array.from(run)
    if (runIsCjk) {
      if (chars.length === 1) add(`c:${chars[0]}`, weight * 0.5)
      for (let i = 0; i + 2 <= chars.length; i++) add(`b:${chars[i]}${chars[i + 1]}`, weight)
      for (let i = 0; i + 3 <= chars.length; i++) add(`t:${chars[i]}${chars[i + 1]}${chars[i + 2]}`, weight * 0.5)
    } else if (chars.length >= 2) {
      add(`w:${run}`, weight)
      if (chars.length > 3) {
        const padded = Array.from(`^${run}$`)
        for (let i = 0; i + 3 <= padded.length; i++) add(`g:${padded[i]}${padded[i + 1]}${padded[i + 2]}`, weight * 0.3)
      }
    }
    run = ''
  }
  for (const char of lower) {
    const cjk = CJK.test(char)
    const word = !cjk && WORD.test(char)
    if (cjk || word) {
      if (run !== '' && cjk !== runIsCjk) flush()
      runIsCjk = cjk
      run += char
    } else {
      flush()
    }
  }
  flush()
}

/** FNV-1a（32 bit）。速く、依存が要らず、環境によらず同じ値になる。 */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}
