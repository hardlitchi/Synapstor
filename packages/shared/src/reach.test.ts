import { describe, expect, it } from 'vitest'
import { classifyFetchError, classifyHttpFailure, loopbackMissingFromNoProxy, maskCredentials, noProxyCovers, proxyEnvReport } from './reach.js'

const withCode = (message: string, code: string) => Object.assign(new Error(message), { code })

describe('classifyFetchError', () => {
  it('undici の fetch failed を cause のコードで分ける', () => {
    expect(classifyFetchError(new TypeError('fetch failed', { cause: withCode('connect ECONNREFUSED', 'ECONNREFUSED') })).kind).toBe('refused')
    expect(classifyFetchError(new TypeError('fetch failed', { cause: withCode('getaddrinfo ENOTFOUND kb', 'ENOTFOUND') })).kind).toBe('dns')
    expect(classifyFetchError(new TypeError('fetch failed', { cause: withCode('self-signed certificate in certificate chain', 'SELF_SIGNED_CERT_IN_CHAIN') })).kind).toBe('tls')
    expect(classifyFetchError(new TypeError('fetch failed', { cause: withCode('other side closed', 'UND_ERR_SOCKET') })).kind).toBe('reset')
    expect(classifyFetchError(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })).kind).toBe('timeout')
    // localhost が ::1 と 127.0.0.1 の両方に断られたとき（AggregateError）
    const both = new TypeError('fetch failed', { cause: Object.assign(new AggregateError([withCode('connect ECONNREFUSED ::1:7777', 'ECONNREFUSED')]), { code: 'ECONNREFUSED' }) })
    expect(classifyFetchError(both).kind).toBe('refused')
  })
})

describe('classifyHttpFailure', () => {
  it('Synapstor の本文でなければ、途中の誰かが答えたとみなす', () => {
    expect(classifyHttpFailure(407, 'text/html', '<html></html>').kind).toBe('proxy-auth')
    expect(classifyHttpFailure(403, 'text/html', '<!doctype html><p>blocked').kind).toBe('not-synapstor')
    expect(classifyHttpFailure(502, 'text/plain', 'Bad Gateway').kind).toBe('not-synapstor')
    expect(classifyHttpFailure(401, null, '').kind).toBe('unauthenticated')
    const host = { error: { code: 'FORBIDDEN', message: 'x', hint: 'Add the host name to server.allowedHosts in synapstor.config.json (or pass --allow-host to `synapstor serve`).' } }
    expect(classifyHttpFailure(403, 'application/json', host).kind).toBe('host-forbidden')
    expect(classifyHttpFailure(403, 'application/json', { error: { code: 'FORBIDDEN', message: 'この操作は人だけができます', hint: 'Ask a human' } }).kind).toBe('forbidden')
  })
})

describe('プロキシの環境変数', () => {
  it('資格情報を伏せる', () => {
    expect(maskCredentials('http://alice:hunter2@proxy.corp:8080')).toBe('http://***:***@proxy.corp:8080')
    expect(maskCredentials('http://proxy.corp:8080/')).toBe('http://proxy.corp:8080/')
    expect(maskCredentials('alice:hunter2@proxy.corp:8080')).not.toContain('hunter2')
    expect(proxyEnvReport({ https_proxy: 'http://u:p@p:1' }).proxies).toEqual([{ name: 'https_proxy', value: 'http://***:***@p:1' }])
  })

  it('どの実装でも外れる書きかただけを「外れている」とみなす', () => {
    expect(noProxyCovers('localhost,127.0.0.1,::1', '127.0.0.1')).toBe(true)
    expect(noProxyCovers('localhost, 127.0.0.1:7777', '127.0.0.1')).toBe(true)
    expect(noProxyCovers('[::1]', '::1')).toBe(true)
    expect(noProxyCovers('*', '::1')).toBe(true)
    // localhost だけでは 127.0.0.1 を外さない実装がある。CIDR も解釈がまちまち
    expect(noProxyCovers('localhost', '127.0.0.1')).toBe(false)
    expect(noProxyCovers('127.0.0.0/8', '127.0.0.1')).toBe(false)
    expect(loopbackMissingFromNoProxy(proxyEnvReport({ HTTP_PROXY: 'http://p:1', no_proxy: 'localhost' }))).toEqual(['127.0.0.1', '::1'])
    expect(loopbackMissingFromNoProxy(proxyEnvReport({ NO_PROXY: '' }))).toEqual([])
  })
})
