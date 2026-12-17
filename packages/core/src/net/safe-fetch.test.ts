// リンクカードの外への GET（decisions §48）の契約: LAN・IP 直書き・ポート・格下げを断り、リダイレクトのたびに確かめ直し、
// 時間と大きさで切る。試験用のサーバーはループバックなので testAllowLoopback を使う（設定からは渡せない）。
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { checkTarget, safeFetch, SafeFetchError } from './safe-fetch.js'

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof SafeFetchError) return error.code
    throw error
  }
  return 'ok'
}

describe('宛先の検査', () => {
  it('LAN の名前・IP 直書き・認証情報・許さないポートとスキームを断る', () => {
    for (const url of [
      'http://127.0.0.1/',
      'http://192.168.1.1/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://2130706433/', // 10 進の 127.0.0.1（URL が 127.0.0.1 に直す）
      'http://0x7f.1/',
      'http://localhost/',
      'http://router/',
      'http://nas.local/',
      'http://printer.lan/',
      'http://x.home.arpa/',
      'http://a.internal/',
      'https://example.com:8443/',
      'http://example.com:22/',
      'https://user:pass@example.com/',
      'ftp://example.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ]) {
      expect(codeOf(() => checkTarget(url)), url).toBe('blocked')
    }
    expect(codeOf(() => checkTarget('not a url'))).toBe('bad_url')
  })

  it('設定で足した名前とそのサブドメインを断る', () => {
    expect(codeOf(() => checkTarget('https://kb.example.org/x', { denyHosts: ['example.org'] }))).toBe('blocked')
    expect(codeOf(() => checkTarget('https://example.org/x', { denyHosts: ['example.org'] }))).toBe('blocked')
    expect(codeOf(() => checkTarget('https://notexample.org/x', { denyHosts: ['example.org'] }))).toBe('ok')
  })

  it('公開の名前・80/443 は通す', () => {
    expect(codeOf(() => checkTarget('https://qiita.com/a/items/1'))).toBe('ok')
    expect(codeOf(() => checkTarget('http://example.com:80/'))).toBe('ok')
  })
})

describe('取得', () => {
  let server: Server | null = null
  afterEach(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise((resolve) => server!.close(resolve))
    }
    server = null
  })
  async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
    server = createServer(handler)
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const opts = { testAllowLoopback: true }

  it('本文を返し、上限で切る', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('a'.repeat(5000))
    })
    const result = await safeFetch(`${base}/`, { ...opts, maxBytes: 1000 })
    expect(result.status).toBe(200)
    expect(result.body.length).toBe(1000)
  })

  it('</head> で読むのをやめる', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.write('<head><title>t</title></head>')
      // 本文は送り続ける（読み切らずに終わること）
      const timer = setInterval(() => res.write('x'.repeat(1000)), 5)
      res.on('close', () => clearInterval(timer))
    })
    const result = await safeFetch(`${base}/`, { ...opts, stopAt: /<\/head>/ })
    expect(result.body.toString()).toContain('</head>')
  })

  it('リダイレクト先を確かめ直す（メタデータ・LAN の名前へは行かない）', async () => {
    const base = await listen((req, res) => {
      const to = req.url === '/meta' ? 'http://169.254.169.254/latest' : req.url === '/lan' ? 'http://nas.local/' : '/ok'
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/html' })
        return res.end('fine')
      }
      res.writeHead(302, { location: to })
      res.end()
    })
    await expect(safeFetch(`${base}/meta`, opts)).rejects.toMatchObject({ code: 'blocked' })
    await expect(safeFetch(`${base}/lan`, opts)).rejects.toMatchObject({ code: 'blocked' })
    const ok = await safeFetch(`${base}/rel`, opts)
    expect(ok.body.toString()).toBe('fine')
    expect(ok.url).toBe(`${base}/ok`)
  })

  it('リダイレクトは 3 回まで', async () => {
    const base = await listen((req, res) => {
      const n = Number(req.url?.slice(1) ?? 0)
      res.writeHead(302, { location: `/${n + 1}` })
      res.end()
    })
    await expect(safeFetch(`${base}/0`, opts)).rejects.toMatchObject({ code: 'redirect' })
  })

  it('1 バイトずつ垂らされても全体の時間で切る', async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      const timer = setInterval(() => res.write('a'), 20)
      res.on('close', () => clearInterval(timer))
    })
    const started = Date.now()
    await expect(safeFetch(`${base}/`, { ...opts, timeoutMs: 300 })).rejects.toMatchObject({ code: 'timeout' })
    expect(Date.now() - started).toBeLessThan(2000)
  })
})
