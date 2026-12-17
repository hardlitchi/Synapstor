import {
  classifyFetchError,
  classifyHttpFailure,
  isLoopbackHost,
  loopbackMissingFromNoProxy,
  proxyEnvReport,
  type EnvLike,
  type ReachFailure,
} from '@synapstor/shared'
import { CliError } from './project.js'

/**
 * serve へ届かなかったときの、人に見せる説明（日本語）。種類の見分けは @synapstor/shared の reach.ts。
 *
 * 直しかたに「--insecure-http を付ける」「allowedHosts を足す」「証明書の検証を外す」は書かない。
 * 言われるままに広げると、本番の閉じかた（mTLS・Host の許可リスト）を利用者自身が崩してしまうため。
 * 許可リストの話は「どの名前で来たか」を確かめるところまでにして、足すかどうかは利用者に判断させる。
 */
export function explainReachFailure(failure: ReachFailure, target: string, env: EnvLike = process.env): string[] {
  const url = safeUrl(target)
  const loopback = url ? isLoopbackHost(url.hostname) : false
  const lines: string[] = []
  switch (failure.kind) {
    case 'refused':
      lines.push(`${target} で待っている serve がありません（${failure.detail}）。`)
      lines.push(loopback ? '`synapstor serve` が動いているか、ポートが合っているかを確かめてください。' : 'URL のポートと、サーバーで serve が動いているかを確かめてください。')
      if (url?.hostname === 'localhost') lines.push('localhost が ::1（IPv6）に解決され、127.0.0.1 で待つ serve に届かないことがあります。URL を http://127.0.0.1:<port> にしてください。')
      break
    case 'dns':
      lines.push(`${url?.hostname ?? target} の名前を引けません（${failure.detail}）。URL の打ち間違いか、DNS・VPN を確かめてください。`)
      break
    case 'timeout':
      lines.push(`${target} から応答がありません（${failure.detail}）。ファイアウォールか、届かないプロキシに落とされている可能性があります。`)
      break
    case 'tls':
      lines.push(`${target} の証明書を検証できません（${failure.detail}）。`)
      lines.push('自前の CA や社内の TLS 検査を使っているなら、その CA の証明書を NODE_EXTRA_CA_CERTS=<pem のパス> で渡してください（検証を外す設定は使わないでください）。')
      break
    case 'reset':
      lines.push(`${target} に切られました（${failure.detail}）。http と https を取り違えていないか（TLS で待つ serve は https://）を確かめてください。`)
      break
    case 'proxy-auth':
      lines.push(`途中のプロキシが認証を求めました（HTTP 407）。${loopback ? 'ループバックへの通信までプロキシへ送っています。' : ''}`)
      break
    case 'not-synapstor':
      lines.push(`Synapstor ではないものが答えました（${failure.detail}）。途中のプロキシか、同じポートの別のサーバーです。`)
      break
    case 'host-forbidden':
      lines.push(`serve が「${url?.host ?? target}」という名前での接続を断りました（Host の許可リスト）。`)
      lines.push('serve を起動したときの名前（127.0.0.1 など）か、公開 URL でつないでください。名前を足すのは、その名前で外から届くことを確かめてからにしてください。')
      break
    case 'unauthenticated':
      lines.push(`serve がトークンを断りました（${failure.detail}${failure.message ? `: ${failure.message}` : ''}）。`)
      break
    case 'forbidden':
      lines.push(`serve が断りました（${failure.detail}${failure.message ? `: ${failure.message}` : ''}）。`)
      if (failure.hint) lines.push(failure.hint)
      break
    case 'other':
      lines.push(`${target} につながりませんでした（${failure.detail}${failure.message ? `: ${failure.message}` : ''}）。`)
      if (loopback && failure.status === undefined) lines.push('`synapstor serve` が動いているか、URL とポートを確かめてください。')
      break
  }
  lines.push(...proxyAdvice(failure, url, env))
  lines.push('くわしく調べるには `synapstor doctor` を実行してください。')
  return lines
}

/** プロキシが絡みうるときだけ、NO_PROXY の足りない名前を示す。値は資格情報を伏せたものだけを出す。 */
function proxyAdvice(failure: ReachFailure, url: URL | null, env: EnvLike): string[] {
  if (!['proxy-auth', 'not-synapstor', 'timeout', 'tls', 'reset', 'other'].includes(failure.kind)) return []
  const report = proxyEnvReport(env)
  if (report.proxies.length === 0) return []
  const out = [`プロキシの設定があります（${report.proxies.map((p) => p.name).join(', ')}）。`]
  if (url && isLoopbackHost(url.hostname)) {
    const missing = loopbackMissingFromNoProxy(report)
    if (missing.length > 0) out.push(`NO_PROXY に ${missing.join(', ')} がありません。NO_PROXY=localhost,127.0.0.1,::1 を足して、エージェントも同じシェルから起動し直してください。`)
  }
  return out
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/** fetch が投げたものを、説明つきの CliError にする。 */
export function reachError(error: unknown, target: string, lead?: string): CliError {
  return new CliError([...(lead ? [lead] : []), ...explainReachFailure(classifyFetchError(error), target)].join('\n'))
}

/** 失敗の応答を読んで分ける。本文は JSON でなくてもよい（プロキシの HTML など）。 */
export async function readHttpFailure(response: Response): Promise<{ failure: ReachFailure; data: unknown }> {
  const text = await response.text().catch(() => '')
  let data: unknown = text
  try {
    data = JSON.parse(text)
  } catch {
    // JSON でない本文はそのまま（HTML かどうかの判定に使う）
  }
  return { failure: classifyHttpFailure(response.status, response.headers.get('content-type'), data), data }
}
