import {
  classifyFetchError,
  isLoopbackHost,
  loopbackMissingFromNoProxy,
  proxyEnvReport,
  type EnvLike,
  type ReachFailure,
} from '@synapstor/shared'
import type { Log } from './commands.js'
import { readHookStore } from './hooks.js'
import { explainReachFailure, readHttpFailure } from './reach.js'

/**
 * `synapstor doctor`: エージェントが Synapstor につながらないときの切り分け。
 *
 * やることは「見えているものを並べる」だけに絞っている（デビルズアドボケイトの指摘、2026-11-02）:
 *   - トークンは送らない。/mcp にはトークン無しで送り、Synapstor の 401 が返れば「入口まで届いた」と分かる。
 *     トークンを載せると、途中の TLS 検査プロキシにトークンを渡すことになるため
 *   - プロキシの URL の user:pass は伏せる（スクリーンショットや issue に貼られるため）
 *   - 直しかたに、検証を外す・許可リストを広げる・http を許す設定は出さない
 *   - クライアント別の直しかたは持たない。各クライアントのプロキシの扱いはベンダーごとに違い、変わり続けるので、
 *     ここでは「この端末の環境変数と、Node から見た到達性」までを示し、残りは docs の表に任せる
 * 結果は synapstor（Node）から見たもの。エージェントは自分の HTTP 実装とプロキシ設定で通信するので、
 * doctor が通ってもエージェントだけ失敗することはある。そのときに疑う点（NO_PROXY・起動したシェル）を最後に出す。
 */

export interface DoctorEnv {
  fetch: typeof fetch
  env: EnvLike
  home: string
}

export interface DoctorResult {
  url: string
  ok: boolean
  /** 種類ごとの結果（テスト用）。 */
  health: ReachFailure | 'ok'
  mcp: ReachFailure | 'ok'
  proxyMissing: string[]
}

const TIMEOUT_MS = 5000

export async function runDoctor(url: string, env: DoctorEnv, log: Log): Promise<DoctorResult> {
  const base = new URL(url)
  const origin = base.origin
  const loopback = isLoopbackHost(base.hostname)
  let ok = true
  log(`つなぎ先: ${origin}`)

  // 1. プロキシと証明書の環境変数
  log('')
  log('■ この端末の環境変数')
  const report = proxyEnvReport(env.env)
  if (report.proxies.length === 0) {
    log('  プロキシの設定はありません（HTTP_PROXY / HTTPS_PROXY / ALL_PROXY）。')
  } else {
    for (const p of report.proxies) log(`  ${p.name}=${p.value}`)
    log(`  NO_PROXY=${report.noProxy ?? '（なし）'}`)
  }
  log(`  NODE_USE_ENV_PROXY: ${report.nodeUsesEnvProxy ? '有効（synapstor 自身の通信もプロキシを通る）' : '無効（synapstor 自身の通信はプロキシを通らない）'}`)
  if (report.extraCaCerts) log(`  NODE_EXTRA_CA_CERTS=${report.extraCaCerts}`)
  const proxyMissing = loopback ? loopbackMissingFromNoProxy(report) : []
  if (proxyMissing.length > 0) {
    ok = false
    log(`  ⚠ NO_PROXY に ${proxyMissing.join(', ')} がありません。エージェントが ${origin} への通信をプロキシへ送り、407・403・タイムアウトになることがあります。`)
    log('    直しかた: シェルの起動ファイルなどで NO_PROXY=localhost,127.0.0.1,::1 を足し（no_proxy も使っているなら同じ値に）、エージェントをそのシェルから起動し直す。')
  }
  if (base.hostname === 'localhost') {
    log('  ⚠ URL が localhost です。::1（IPv6）に解決するクライアントは、127.0.0.1 で待つ serve に届きません。http://127.0.0.1:<port> を使ってください。')
  }

  // 2. serve が生きているか（/healthz）
  log('')
  log('■ serve の応答')
  const health = await probe(env.fetch, new URL('/healthz', origin), { method: 'GET' })
  if (health === 'ok') {
    log(`  ✓ ${origin}/healthz に届きました。`)
  } else {
    ok = false
    for (const line of explainReachFailure(health, origin, env.env).filter((l) => !l.includes('synapstor doctor'))) log(`  ✗ ${line}`)
  }

  // 3. MCP の入口（トークン無しで送り、Synapstor の 401 が返るか）
  let mcp: ReachFailure | 'ok' = health
  if (health === 'ok') {
    mcp = await probe(env.fetch, new URL('/mcp', origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }, true)
    if (mcp === 'ok') {
      log(`  ✓ ${origin}/mcp は Synapstor の MCP です（トークン無しで送り、401 が返りました）。`)
    } else {
      ok = false
      for (const line of explainReachFailure(mcp, origin, env.env).filter((l) => !l.includes('synapstor doctor'))) log(`  ✗ ${line}`)
    }
  }

  // 4. connect が登録したフック
  const store = readHookStore(env.home)
  if (store) {
    log('')
    log('■ synapstor connect の記録（~/.synapstor/connect.json）')
    log(`  MCP の URL: ${store.mcp_url}`)
    if (new URL(store.mcp_url).origin !== origin) log(`  （上で調べた ${origin} とは別です。そちらを調べるときは synapstor doctor --url ${new URL(store.mcp_url).origin}）`)
    const disabled = Object.entries(store.clients).filter(([, v]) => v?.disabled).map(([k]) => k)
    if (disabled.length > 0) {
      ok = false
      log(`  ⚠ トークンを断られたため、フックが止まっています: ${disabled.join(', ')}。画面でコードを出し直して synapstor connect をやり直すと戻ります。`)
    } else {
      log(`  フック: ${Object.keys(store.clients).join(', ') || '（なし）'}`)
    }
  }

  log('')
  if (ok) {
    log('問題は見つかりませんでした。')
    log('それでもエージェントだけがつながらないときは、エージェントを起動したシェルの HTTPS_PROXY / NO_PROXY が上と同じか、')
    log('エージェント自身のプロキシ設定（設定画面・設定ファイル）を確かめてください（docs/guide/getting-started.md「つながらないとき」）。')
  } else {
    log('上の ⚠ / ✗ を直してから、エージェントを起動し直してください（docs/guide/getting-started.md「つながらないとき」）。')
  }
  return { url: origin, ok, health, mcp, proxyMissing }
}

/**
 * 1 回送って結果を分ける。expectUnauthenticated のときは、Synapstor の 401（UNAUTHENTICATED の本文）を成功とみなす。
 * 401 でも本文が Synapstor の形でなければ、途中の誰かが答えている。
 */
async function probe(doFetch: typeof fetch, url: URL, init: RequestInit, expectUnauthenticated = false): Promise<ReachFailure | 'ok'> {
  let response: Response
  try {
    response = await doFetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch (error) {
    return classifyFetchError(error)
  }
  if (!expectUnauthenticated) {
    if (response.ok) {
      const text = await response.text().catch(() => '')
      // /healthz は "ok" だけを返す。違う中身ならプロキシのページなど
      return text.trim() === 'ok' ? 'ok' : { kind: 'not-synapstor', detail: `HTTP ${response.status}` }
    }
    if (response.status === 503 && (await response.clone().text().catch(() => '')).trim() === 'unhealthy') {
      return { kind: 'other', detail: 'HTTP 503: serve は動いていますが DB を開けません。serve のログを見てください' }
    }
    return (await readHttpFailure(response)).failure
  }
  const { failure } = await readHttpFailure(response)
  if (failure.kind === 'unauthenticated' && failure.code === 'UNAUTHENTICATED') return 'ok'
  if (response.ok) return { kind: 'not-synapstor', detail: `HTTP ${response.status}（トークン無しで通りました）` }
  if (failure.kind === 'unauthenticated') return { kind: 'not-synapstor', detail: `${failure.detail}（Synapstor の形ではない 401）` }
  return failure
}
