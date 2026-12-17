// MCP の attach_file（decisions §40）。エージェントが小さな添付を上げる・同じ中身で名前を変えた添付を作る。
// 本文には書かない（書くのは create_node / propose_mutation で、ガバナンス・楽観ロック・版をそちらに一本化する）。
import { AttachFileInput, LIMITS, SynapstorError, type Principal, type UploadFileResponse } from '@synapstor/shared'

import type { FileStore } from '../../files/store.js'
import { parseInput, validationFailed } from '../errors.js'
import { assertPrincipal } from '../helpers.js'
import type { CoreKernel } from '../kernel.js'
import { findSecrets, maskSecret } from '../secrets.js'

/** base64 の厳密な形。空白を許すと「改行入りの巨大な文字列」の長さの見積もりがずれ、壊れた入力を黙って読み飛ばすので許さない。 */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export async function attachFile(k: CoreKernel, files: FileStore | null, principal: Principal, input: unknown): Promise<UploadFileResponse> {
  assertPrincipal(principal)
  const parsed = parseInput(AttachFileInput, input, 'attach_file')
  if (!files) {
    throw new SynapstorError('FORBIDDEN', 'このサーバーでは添付ファイルが無効です', 'Attachments are disabled on this server. Put the content in the node body instead.')
  }
  // 名前も本文の URL と説明に出て版に残る。中身と同じく秘密を断る
  assertNoSecrets('name', parsed.name)

  if (parsed.from_file_id !== undefined) {
    if (parsed.content !== undefined) {
      throw validationFailed('from_file_id と content は一緒に送れません', [{ path: 'content', message: 'omit content when renaming with from_file_id' }])
    }
    k.limiter?.take(principal.actor)
    return files.copyAs(principal, parsed.from_file_id, parsed.name, { agentLimits: true, reuseSame: true })
  }

  if (parsed.content === undefined || parsed.content === '') {
    throw validationFailed('content がありません', [{ path: 'content', message: 'send the file contents (or from_file_id to rename)' }])
  }
  const bytes = decode(parsed.content, parsed.encoding ?? 'text')
  if (bytes.length > LIMITS.fileToolUploadMaxBytes) {
    throw new SynapstorError(
      'FILE_TOO_LARGE',
      `attach_file で上げられるのは ${LIMITS.fileToolUploadMaxBytes / 1024 / 1024}MiB までです`,
      'Too large for a tool call. With a shell, run `synapstor attach <file>`; otherwise ask a human to upload it in the web UI.',
    )
  }
  // base64 で包んでも秘密のガードを素通りできないよう、エンコードに関係なく「テキストとして読めるなら」検査する
  const text = decodeText(bytes)
  if (text !== null) assertNoSecrets('content', text)

  k.limiter?.take(principal.actor)
  return files.save(principal, parsed.name, once(bytes), bytes.length, { agentLimits: true, reuseSame: true })
}

function decode(content: string, encoding: 'text' | 'base64'): Uint8Array {
  if (encoding === 'text') return new TextEncoder().encode(content)
  if (!BASE64.test(content)) {
    throw validationFailed('base64 として読めません', [{ path: 'content', message: 'not valid base64 (standard alphabet, padded, no whitespace)' }])
  }
  return Buffer.from(content, 'base64')
}

/** UTF-8 として読め、NUL を含まなければテキストとみなす（fetch_attachment と同じ判定）。 */
function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function assertNoSecrets(field: string, text: string): void {
  const found = findSecrets(text)
  if (found.length === 0) return
  throw validationFailed(
    '鍵やトークンらしい文字列が含まれています。添付は版と同じく残るので保存しません',
    found.map((f) => ({ path: field, message: `possible ${f.kind}: ${maskSecret(f.match)}` })),
    'Remove the secret and send again. Never store secrets in Synapstor.',
  )
}

async function* once(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes
}
