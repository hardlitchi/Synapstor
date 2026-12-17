// コンテナの healthcheck（Dockerfile と compose.yaml から呼ぶ）。slim イメージには curl が無いので node で見る。
//
// TLS（SYNAPSTOR_TLS_CERT）のときは https で叩く。相手は同じコンテナの 127.0.0.1 なので
// サーバー証明書は検証しない（証明書の名前はプロキシ向けで、127.0.0.1 とは合わないため）。
// mTLS でもクライアント証明書は出さない。serve はループバックからの要求を
// 証明書なしで通す（server/src/tls.ts の requireClientCert）。
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'

const port = Number(process.env.SYNAPSTOR_PORT || 7777)
const tls = Boolean(process.env.SYNAPSTOR_TLS_CERT)
const get = tls ? httpsGet : httpGet

const req = get({ host: '127.0.0.1', port, path: '/healthz', timeout: 4000, rejectUnauthorized: false }, (res) => {
  res.resume()
  process.exit(res.statusCode === 200 ? 0 : 1)
})
req.on('timeout', () => req.destroy(new Error('timeout')))
req.on('error', () => process.exit(1))
