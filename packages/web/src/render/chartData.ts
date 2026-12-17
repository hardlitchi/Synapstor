import { CHART_LIMITS, parseFileUrl } from '@synapstor/markdown-core'

/**
 * ```chart の添付の CSV を読む（decisions §60）。画面と書き出しが同じものを使う。
 *
 * 宛先は parseFileUrl が通した `/files/<ULID>/…` だけ（同じ origin の添付。外の URL は読まない: 開いた人の IP が漏れる）。
 * 文字コードは UTF-8 で読めなければ Shift_JIS を試す（日本語の Excel が「CSV」で保存すると Shift_JIS になるため）。
 * 同じ CSV を指すグラフが本文に並んでも 1 回だけ読むよう、読み込み中の Promise を控える（画面を開いている間だけ）。
 */

const cache = new Map<string, Promise<string>>()

export function loadChartCsv(url: string): Promise<string> {
  const file = parseFileUrl(url)
  if (!file) return Promise.reject(new Error('添付の URL ではありません'))
  const key = file.id
  let pending = cache.get(key)
  if (!pending) {
    pending = fetchCsv(`/files/${file.id}`)
    cache.set(key, pending)
    // 失敗は控えない（一時的な通信の失敗を開き直しで直せるように）
    pending.catch(() => cache.delete(key))
  }
  return pending
}

async function fetchCsv(href: string): Promise<string> {
  const response = await fetch(href, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(response.status === 404 ? '添付が見つかりません' : `HTTP ${response.status}`)
  const length = Number(response.headers.get('content-length') ?? '0')
  if (length > CHART_LIMITS.fileMaxBytes) throw new Error(tooLarge())
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength > CHART_LIMITS.fileMaxBytes) throw new Error(tooLarge())
  return decodeCsv(bytes)
}

function tooLarge(): string {
  return `${CHART_LIMITS.fileMaxBytes / 1024 / 1024}MB を超える CSV はグラフにしません`
}

export function decodeCsv(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    try {
      return new TextDecoder('shift_jis', { fatal: true }).decode(bytes)
    } catch {
      return new TextDecoder('utf-8').decode(bytes)
    }
  }
}
