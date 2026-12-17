import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSynapstorCore } from '@synapstor/core'
import { afterEach, describe, expect, it } from 'vitest'
import { closeCore, startServer } from './index.js'
import { requireClientCert } from './tls.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** docs/guide/docker.md と同じ手順で、私設 CA・サーバー証明書・クライアント証明書を作る。 */
function makePki(): string {
  const dir = mkdtempSync(join(tmpdir(), 'synapstor-tls-'))
  dirs.push(dir)
  const ssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
  ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=test-ca', '-keyout', 'ca.key', '-out', 'ca.crt')
  writeFileSync(join(dir, 'server.ext'), 'subjectAltName=DNS:synapstor.internal,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n')
  ssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=synapstor.internal', '-keyout', 'server.key', '-out', 'server.csr')
  ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-extfile', 'server.ext', '-out', 'server.crt')
  writeFileSync(join(dir, 'client.ext'), 'extendedKeyUsage=clientAuth\n')
  ssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=proxy', '-keyout', 'client.key', '-out', 'client.csr')
  ssl('x509', '-req', '-in', 'client.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-extfile', 'client.ext', '-out', 'client.crt')
  return dir
}

function get(url: string, options: { ca?: Buffer; cert?: Buffer; key?: Buffer }): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { ...options, servername: 'synapstor.internal' }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

describe('serve の TLS / mTLS', () => {
  it.skipIf(!hasOpenssl())('私設 CA の証明書で https 待ち受けし、クライアント証明書で通る', async () => {
    const pki = makePki()
    const core = openSynapstorCore(':memory:', { rateLimit: false })
    const lines: string[] = []
    const running = await startServer({
      humanName: 'synaps',
      core,
      port: 0,
      webDistDir: null,
      log: (line) => lines.push(line),
      tls: { certPath: join(pki, 'server.crt'), keyPath: join(pki, 'server.key'), clientCaPath: join(pki, 'ca.crt') },
    })
    try {
      expect(running.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
      expect(lines.join('\n')).toContain('クライアント証明書を必須')
      const ca = readFileSync(join(pki, 'ca.crt'))
      const status = await get(`${running.url}/healthz`, { ca, cert: readFileSync(join(pki, 'client.crt')), key: readFileSync(join(pki, 'client.key')) })
      expect(status).toBe(200)
      // サーバー証明書は私設 CA を知らなければ検証に失敗する（プロキシ側の proxy_ssl_verify on と同じ）
      await expect(get(`${running.url}/healthz`, {})).rejects.toThrow()
    } finally {
      await running.stop()
      closeCore(core)
    }
  })
})

describe('requireClientCert', () => {
  const ok = () => new Response('ok')
  const clientCert = { subject: { CN: 'proxy-kb.example.com' }, ext_key_usage: ['1.3.6.1.5.5.7.3.2'] }
  type FakeSocket = { authorized?: boolean; remoteAddress?: string; getPeerCertificate?: () => object }
  const call = (socket: FakeSocket, path = '/api/nodes', allowedCns?: string[]) =>
    requireClientCert<[unknown]>(ok, allowedCns)(new Request(`https://kb.example.com${path}`), { incoming: { socket } } as never)
  const verified = (cert: object = clientCert): FakeSocket => ({ authorized: true, remoteAddress: '203.0.113.7', getPeerCertificate: () => cert })

  it('検証済みの証明書があれば通す', async () => {
    expect((await call(verified())).status).toBe(200)
  })

  it('証明書の無い外からの要求は /healthz も含めて断る', async () => {
    expect((await call({ authorized: false, remoteAddress: '203.0.113.7' })).status).toBe(403)
    expect((await call({ authorized: false, remoteAddress: '172.18.0.1' }, '/healthz')).status).toBe(403)
  })

  it('ループバック（同じコンテナの healthcheck・CLI）は証明書なしで通す', async () => {
    expect((await call({ authorized: false, remoteAddress: '127.0.0.1' }, '/healthz')).status).toBe(200)
    expect((await call({ authorized: false, remoteAddress: '::ffff:127.0.0.1' })).status).toBe(200)
  })

  it('同じ CA でも、serverAuth だけの証明書（上流のサーバー証明書）はクライアントとして通さない', async () => {
    expect((await call(verified({ subject: { CN: 'synapstor.internal' }, ext_key_usage: ['1.3.6.1.5.5.7.3.1'] }))).status).toBe(403)
  })

  it('CN を指定すると、その名前の証明書だけを通す（人に配った証明書では入れない）', async () => {
    const allowed = ['proxy-kb.example.com']
    expect((await call(verified(), '/api/nodes', allowed)).status).toBe(200)
    expect((await call(verified({ subject: { CN: 'synaps-iphone' }, ext_key_usage: ['1.3.6.1.5.5.7.3.2'] }), '/api/nodes', allowed)).status).toBe(403)
    // ループバックは CN の指定があっても従来どおり
    expect((await call({ authorized: false, remoteAddress: '127.0.0.1' }, '/healthz', allowed)).status).toBe(200)
  })
})
