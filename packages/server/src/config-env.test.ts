import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ConfigError, resolveConfig } from './config.js'
import { applyEnvOverrides, CONFIG_ENV_NAMES } from './config-env.js'

const base = () => resolveConfig({ humanName: 'synaps', server: { allowedHosts: ['100.64.0.1'] } }, '/data', '/data/synapstor.config.json')

describe('applyEnvOverrides', () => {
  it('環境変数が無ければ設定ファイルの値のまま', () => {
    const config = base()
    expect(applyEnvOverrides(config, {})).toEqual(config)
  })

  it('空文字は未設定として扱う（compose の env_file の `KEY=`）', () => {
    const config = base()
    const env = Object.fromEntries(CONFIG_ENV_NAMES.map((name) => [name, '']))
    expect(applyEnvOverrides(config, env)).toEqual(config)
  })

  it('SYNAPSTOR_RULES_REF は生の値のまま渡す（形の検査と警告は serve の起動で行い、書き損じでは落とさない）', () => {
    expect(applyEnvOverrides(base(), { SYNAPSTOR_RULES_REF: '/ops/agent-protocol' }).rulesRef).toBe('/ops/agent-protocol')
    expect(applyEnvOverrides(base(), { SYNAPSTOR_RULES_REF: 'not a path' }).rulesRef).toBe('not a path')
    expect(applyEnvOverrides(base(), {}).rulesRef).toBeUndefined()
  })

  it('フォージ: 設定はファイルからだけ読み、誤りは起動で止め、エラー文にトークンを出さない', () => {
    const dir = mkdtempSync(join(tmpdir(), 'synapstor-forges-'))
    try {
      const file = join(dir, 'forges.json')
      writeFileSync(file, JSON.stringify([{ type: 'github', url: 'https://github.com', token: 'ghp_secret_value' }]))
      const ok = applyEnvOverrides(base(), { SYNAPSTOR_FORGES_FILE: file })
      expect(ok.forges).toMatchObject({ pollMinutes: 10, configs: [{ id: 'github', host: 'github.com' }] })
      expect(applyEnvOverrides(base(), { SYNAPSTOR_FORGES_FILE: file, SYNAPSTOR_FORGE_POLL_MINUTES: '30' }).forges?.pollMinutes).toBe(30)
      expect(() => applyEnvOverrides(base(), { SYNAPSTOR_FORGES_FILE: file, SYNAPSTOR_FORGE_POLL_MINUTES: '1' })).toThrow(/2〜1440/)
      expect(() => applyEnvOverrides(base(), { SYNAPSTOR_FORGE_POLL_MINUTES: '10' })).toThrow(/SYNAPSTOR_FORGES_FILE/)
      expect(() => applyEnvOverrides(base(), { SYNAPSTOR_FORGES_FILE: '[{"token":"x"}]' })).toThrow(/ファイルのパス/)
      expect(() => applyEnvOverrides(base(), { SYNAPSTOR_FORGES_FILE: join(dir, 'missing.json') })).toThrow(/読めません/)
      writeFileSync(file, '{"token": "ghp_secret_value", broken')
      expect(() => applyEnvOverrides(base(), { SYNAPSTOR_FORGES_FILE: file })).toThrow(/JSON として読めません/)
      writeFileSync(file, JSON.stringify([{ type: 'github', url: 'http://github.com', token: 'ghp_secret_value' }]))
      try {
        applyEnvOverrides(base(), { SYNAPSTOR_FORGES_FILE: file })
        expect.unreachable()
      } catch (error) {
        expect(String(error)).toMatch(/https/)
        expect(String(error)).not.toContain('ghp_secret_value')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('埋め込み API: モデル名が要り、公開のホストへは https と明示の同意が要る。接頭辞には区切りの空白を足す', () => {
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_EMBED_URL: 'http://ollama:11434/v1/embeddings' })).toThrow(/SYNAPSTOR_EMBED_MODEL/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_EMBED_URL: 'https://api.example.com/v1/embeddings', SYNAPSTOR_EMBED_MODEL: 'm' })).toThrow(ConfigError)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_EMBED_URL: 'http://api.example.com/v1/embeddings', SYNAPSTOR_EMBED_MODEL: 'm', SYNAPSTOR_EMBED_ALLOW_REMOTE: 'on' })).toThrow(/https/)
    const remote = applyEnvOverrides(base(), { SYNAPSTOR_EMBED_URL: 'https://api.example.com/v1/embeddings', SYNAPSTOR_EMBED_MODEL: 'm', SYNAPSTOR_EMBED_ALLOW_REMOTE: 'on' })
    expect(remote.embedding).toMatchObject({ allowRemote: true, excludeTags: ['sec:private'], maxChars: 4000 })
    const local = applyEnvOverrides(base(), {
      SYNAPSTOR_EMBED_URL: 'http://ollama:11434/v1/embeddings',
      SYNAPSTOR_EMBED_MODEL: 'multilingual-e5',
      SYNAPSTOR_EMBED_DOC_PREFIX: 'passage:',
      SYNAPSTOR_EMBED_QUERY_PREFIX: 'query:',
      SYNAPSTOR_EMBED_EXCLUDE_PATHS: '/private, /secret',
    })
    expect(local.embedding).toMatchObject({ documentPrefix: 'passage: ', queryPrefix: 'query: ', excludePaths: ['/private', '/secret'], allowRemote: false })
    expect(applyEnvOverrides(base(), {}).embedding).toBeUndefined()
  })

  it('名前・待ち受け・ポート・ミラー・project の自動作成を上書きする', () => {
    const out = applyEnvOverrides(base(), {
      SYNAPSTOR_HUMAN_NAME: 'hanako',
      SYNAPSTOR_HOST: '0.0.0.0',
      SYNAPSTOR_PORT: '8080',
      SYNAPSTOR_MIRROR: 'off',
      SYNAPSTOR_LOG_LEVEL: 'debug',
      SYNAPSTOR_PROJECT_AUTO_CREATE: 'on',
    })
    expect(out.humanName).toBe('hanako')
    expect(out.host).toBe('0.0.0.0')
    expect(out.port).toBe(8080)
    expect(out.mirror.enabled).toBe(false)
    expect(out.mirror.dir).toBe('/data/mirror')
    expect(out.logLevel).toBe('debug')
    expect(out.projects.autoCreate).toBe(true)
    expect(base().projects.autoCreate).toBe(false)
  })

  it('許可ホストは設定ファイルの分に足し、公開 URL のホスト名も自動で足す', () => {
    const out = applyEnvOverrides(base(), {
      SYNAPSTOR_ALLOWED_HOSTS: ' kb.internal , 10.0.0.2:7777 ',
      SYNAPSTOR_PUBLIC_URL: 'https://kb.example.com/',
    })
    expect(out.publicUrl).toBe('https://kb.example.com')
    expect(out.allowedHosts).toEqual(['100.64.0.1', 'kb.internal', '10.0.0.2:7777', 'kb.example.com'])
  })

  it('公開 URL は https を求める（ループバックだけ http を許す）', () => {
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'http://kb.example.com' })).toThrow(/https/)
    expect(applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'http://localhost:7777' }).publicUrl).toBe('http://localhost:7777')
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'https://kb.example.com/synapstor' })).toThrow(/パス/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'kb.example.com' })).toThrow(ConfigError)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'https://u:p@kb.example.com' })).toThrow(/認証情報/)
  })

  it('OAuth の項目を oauth.* に写す', () => {
    const out = applyEnvOverrides(base(), {
      SYNAPSTOR_PUBLIC_URL: 'https://kb.example.com',
      SYNAPSTOR_OAUTH_ENABLED: 'on',
      SYNAPSTOR_OAUTH_REDIRECT_HOSTS: 'claude.ai, Claude.com',
      SYNAPSTOR_OAUTH_ALLOW_LOOPBACK: 'off',
      SYNAPSTOR_OAUTH_ACCESS_TOKEN_TTL_SEC: '1800',
      SYNAPSTOR_OAUTH_REFRESH_TOKEN_TTL_SEC: '2592000',
    })
    expect(out.oauth).toMatchObject({
      enabled: true,
      trustedRedirectHosts: ['claude.ai', 'claude.com'],
      allowLoopbackRedirects: false,
      accessTokenTtlSec: 1800,
      refreshTokenTtlSec: 2592000,
    })
  })

  it('有効かを書かなければ、公開 URL があるときに OAuth が有効になる', () => {
    expect(base().oauth.enabled).toBe(false)
    expect(applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'https://kb.example.com' }).oauth.enabled).toBe(true)
    expect(applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'https://kb.example.com', SYNAPSTOR_OAUTH_ENABLED: 'off' }).oauth.enabled).toBe(false)
    const fileOff = resolveConfig({ humanName: 'synaps', oauth: { enabled: false } }, '/data')
    expect(applyEnvOverrides(fileOff, { SYNAPSTOR_PUBLIC_URL: 'https://kb.example.com' }).oauth.enabled).toBe(false)
  })

  it('OAuth を有効にするなら公開 URL が要る', () => {
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_OAUTH_ENABLED: 'true' })).toThrow(/SYNAPSTOR_PUBLIC_URL/)
  })

  it('設定ファイル側の oauth の値は、環境変数で触らない項目を残す', () => {
    const config = resolveConfig(
      { humanName: 'synaps', oauth: { enabled: true, trustedRedirectHosts: ['a.example'], accessTokenTtlSec: 600, refreshTokenTtlSec: 6000 }, publicUrl: 'https://kb.example.com' },
      '/data',
    )
    const out = applyEnvOverrides(config, { SYNAPSTOR_OAUTH_ACCESS_TOKEN_TTL_SEC: '900' })
    expect(out.oauth).toMatchObject({ enabled: true, trustedRedirectHosts: ['a.example'], accessTokenTtlSec: 900, refreshTokenTtlSec: 6000 })
  })

  it('リバースプロキシの IP を trustProxy に写す（範囲指定は受けない）', () => {
    expect(applyEnvOverrides(base(), { SYNAPSTOR_TRUST_PROXY: '10.0.0.5, 203.0.113.10,fd00::1' }).trustProxy).toEqual(['10.0.0.5', '203.0.113.10', 'fd00::1'])
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_TRUST_PROXY: 'proxy.local' })).toThrow(/SYNAPSTOR_TRUST_PROXY/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_TRUST_PROXY: '172.18.0.0/16' })).toThrow(/範囲/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_TRUST_PROXY: '300.0.0.1' })).toThrow(ConfigError)
  })

  it('クライアント証明書の CN はカンマ区切りで受け、CA が無ければ止める', () => {
    const self = fileURLToPath(import.meta.url)
    const env = { SYNAPSTOR_TLS_CERT: self, SYNAPSTOR_TLS_KEY: self, SYNAPSTOR_TLS_CLIENT_CA: self, SYNAPSTOR_TLS_CLIENT_CN: 'proxy-a, proxy-b' }
    expect(applyEnvOverrides(base(), env).tls?.clientCns).toEqual(['proxy-a', 'proxy-b'])
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_TLS_CERT: self, SYNAPSTOR_TLS_KEY: self, SYNAPSTOR_TLS_CLIENT_CN: 'proxy-a' })).toThrow(/SYNAPSTOR_TLS_CLIENT_CA/)
  })

  it('http の公開 URL は、ループバックか SYNAPSTOR_ALLOW_INSECURE_HTTP=on のときだけ受け付ける', () => {
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'http://192.168.1.10:7777' })).toThrow(/https/)
    const out = applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'http://192.168.1.10:7777', SYNAPSTOR_ALLOW_INSECURE_HTTP: 'on' })
    expect(out.publicUrl).toBe('http://192.168.1.10:7777')
    expect(out.allowInsecureHttp).toBe(true)
    expect(applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'http://localhost:7777' }).publicUrl).toBe('http://localhost:7777')
    // リバースプロキシがあるなら外に出しているので、関所の無い http の公開 URL とは組ませない
    expect(() =>
      applyEnvOverrides(base(), { SYNAPSTOR_PUBLIC_URL: 'http://192.168.1.10:7777', SYNAPSTOR_ALLOW_INSECURE_HTTP: 'on', SYNAPSTOR_TRUST_PROXY: '192.168.1.1' }),
    ).toThrow(/SYNAPSTOR_TRUST_PROXY/)
  })

  it('TLS はファイルのパスを受け、証明書と鍵がそろわなければ止める', () => {
    const self = fileURLToPath(import.meta.url)
    expect(applyEnvOverrides(base(), { SYNAPSTOR_TLS_CERT: self, SYNAPSTOR_TLS_KEY: self, SYNAPSTOR_TLS_CLIENT_CA: self }).tls).toEqual({
      certPath: self,
      keyPath: self,
      clientCaPath: self,
    })
    expect(applyEnvOverrides(base(), { SYNAPSTOR_TLS_CERT: self, SYNAPSTOR_TLS_KEY: self }).tls).toEqual({ certPath: self, keyPath: self })
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_TLS_CERT: self })).toThrow(/両方/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_TLS_CLIENT_CA: self })).toThrow(/両方/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_TLS_CERT: '/nope/server.crt', SYNAPSTOR_TLS_KEY: self })).toThrow(/読めません/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_TLS_CERT: '-----BEGIN CERTIFICATE-----', SYNAPSTOR_TLS_KEY: self })).toThrow(/パス/)
  })

  it('誤った値は日本語の ConfigError で止める', () => {
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_PORT: 'abc' })).toThrow(/SYNAPSTOR_PORT/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_PORT: '70000' })).toThrow(/1〜65535/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_HUMAN_NAME: 'Taro Yamada' })).toThrow(/SYNAPSTOR_HUMAN_NAME/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_MIRROR: 'maybe' })).toThrow(/on か off/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_LOG_LEVEL: 'trace' })).toThrow(/info か debug/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_ALLOWED_HOSTS: 'https://kb.example.com' })).toThrow(/ホスト名だけ/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_OAUTH_REDIRECT_HOSTS: 'https://claude.ai/cb' })).toThrow(/ホスト名だけ/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_ALLOW_INSECURE_HTTP: 'maybe' })).toThrow(/on か off/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_OAUTH_ACCESS_TOKEN_TTL_SEC: '10' })).toThrow(/60 以上/)
  })

  it('SYNAPSTOR_SESSION_MAX_AGE_DAYS は 0（上限なし）か正の整数の日数。書き損じは止める', () => {
    expect(applyEnvOverrides(base(), {}).sessionMaxAgeDays).toBeUndefined()
    expect(applyEnvOverrides(base(), { SYNAPSTOR_SESSION_MAX_AGE_DAYS: '0' }).sessionMaxAgeDays).toBe(0)
    expect(applyEnvOverrides(base(), { SYNAPSTOR_SESSION_MAX_AGE_DAYS: ' 7 ' }).sessionMaxAgeDays).toBe(7)
    for (const bad of ['-1', '1.5', '30d', 'off', '99999']) {
      expect(() => applyEnvOverrides(base(), { SYNAPSTOR_SESSION_MAX_AGE_DAYS: bad })).toThrow(/SYNAPSTOR_SESSION_MAX_AGE_DAYS/)
    }
  })

  it('docs/guide/docker.md の表に SYNAPSTOR_SESSION_MAX_AGE_DAYS がある', () => {
    const doc = readFileSync(new URL('../../../docs/guide/docker.md', import.meta.url), 'utf8')
    expect(doc).toMatch(/^\| `SYNAPSTOR_SESSION_MAX_AGE_DAYS` \|/m)
  })

  it('SYNAPSTOR_EXPOSE は all（既定）か connector。書き損じは広い方に倒さず止める', () => {
    expect(base().expose).toBe('all')
    expect(applyEnvOverrides(base(), { SYNAPSTOR_EXPOSE: 'connector' }).expose).toBe('connector')
    expect(applyEnvOverrides(base(), { SYNAPSTOR_EXPOSE: 'all' }).expose).toBe('all')
    expect(applyEnvOverrides(base(), { SYNAPSTOR_EXPOSE: '' }).expose).toBe('all')
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_EXPOSE: 'none' })).toThrow(/all か connector/)
    expect(() => applyEnvOverrides(base(), { SYNAPSTOR_EXPOSE: 'Connector ' })).toThrow(/all か connector/)
    expect(resolveConfig({ humanName: 'synaps', expose: 'connector' }, '/data').expose).toBe('connector')
    expect(() => resolveConfig({ humanName: 'synaps', expose: 'web' as never }, '/data')).toThrow(/all か connector/)
  })

  it('docs/guide/docker.md の表に SYNAPSTOR_EXPOSE がある', () => {
    const doc = readFileSync(new URL('../../../docs/guide/docker.md', import.meta.url), 'utf8')
    expect(doc).toMatch(/^\| `SYNAPSTOR_EXPOSE` \|/m)
  })

  it('.env.example が読む環境変数をすべて載せている', () => {
    const example = readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8')
    for (const name of CONFIG_ENV_NAMES) expect(example).toMatch(new RegExp(`^#?\\s*${name}=`, 'm'))
  })

  it('compose.yaml が読む環境変数をすべてコンテナへ渡している（.env が無くてもシェルの値で動く）', () => {
    const compose = readFileSync(new URL('../../../compose.yaml', import.meta.url), 'utf8')
    expect(compose).toMatch(/- path: \.env\n\s+required: false/)
    for (const name of CONFIG_ENV_NAMES) expect(compose).toMatch(new RegExp(`^\\s+${name}:`, 'm'))
  })
})
