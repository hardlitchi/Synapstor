// MCP の attach_file（decisions §40）。エージェントが小さな添付を上げる・同じ中身で名前を変えた添付を作る。
// 本文には書かない（書くのは create_node / propose_mutation で、ガバナンス・楽観ロック・版をそちらに一本化する）。
import { AttachFileInput, SynapstorError, base64Chars, type Principal, type UploadFileResponse } from '@synapstor/shared'

import { cleanName, type FileStore } from '../../files/store.js'
import { parseInput, validationFailed } from '../errors.js'
import { assertPrincipal } from '../helpers.js'
import type { CoreKernel } from '../kernel.js'
import { findSecrets, maskSecret } from '../secrets.js'

const NOT_BASE64 = /[^A-Za-z0-9+/]/

/**
 * base64 の厳密な形か。空白を許すと「改行入りの巨大な文字列」の長さの見積もりがずれ、壊れた入力を黙って読み飛ばすので許さない。
 * 1 本の正規表現（4 文字の組の繰り返し）で書かないのは、数 MB で正規表現のスタックが溢れて例外になるため（decisions §62）。
 */
function isBase64(content: string): boolean {
  if (content.length % 4 !== 0) return false
  const body = content.endsWith('==') ? content.slice(0, -2) : content.endsWith('=') ? content.slice(0, -1) : content
  return !NOT_BASE64.test(body)
}

/** 秘密の検査を 1 回に掛ける長さと、切れ目をまたぐ秘密を見落とさないための重なり。 */
const SECRET_SCAN_CHARS = 1024 * 1024
const SECRET_SCAN_OVERLAP = 16 * 1024

export async function attachFile(k: CoreKernel, files: FileStore | null, principal: Principal, input: unknown): Promise<UploadFileResponse> {
  assertPrincipal(principal)
  const parsed = parseInput(AttachFileInput, input, 'attach_file')
  if (!files) throw disabled()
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
  const encoding = parsed.encoding ?? 'text'
  const maxBytes = files.toolMaxBytes
  // 文字数だけで超えていると分かるものは、復号・検査の前に断る
  if (parsed.content.length > (encoding === 'base64' ? base64Chars(maxBytes) : maxBytes)) throw tooLargeForTool(maxBytes)
  const bytes = decode(parsed.content, encoding)
  if (bytes.length > maxBytes) throw tooLargeForTool(maxBytes)
  // base64 で包んでも秘密のガードを素通りできないよう、エンコードに関係なく「テキストとして読めるなら」検査する
  const text = decodeText(bytes)
  if (text !== null) assertNoSecrets('content', text)

  k.limiter?.take(principal.actor)
  return files.save(principal, parsed.name, once(bytes), bytes.length, { agentLimits: true, reuseSame: true })
}

/**
 * 名前だけの attach_file（decisions §63）。中身は MCP の引数でなく、serve が出す札で別に受ける。
 * 名前の検査と回数の制限はここで済ませ、送り終えてから名前で断ることがないようにする。
 */
export function prepareUpload(k: CoreKernel, files: FileStore | null, principal: Principal, input: unknown): { name: string; max_bytes: number } {
  assertPrincipal(principal)
  const parsed = parseInput(AttachFileInput, input, 'attach_file')
  if (!files) throw disabled()
  assertNoSecrets('name', parsed.name)
  const name = cleanName(parsed.name)
  k.limiter?.take(principal.actor)
  return { name, max_bytes: files.maxBytes }
}

/** 札で送られてきた中身を受ける。上限は 1 ファイルの上限（ディスクに流すので toolMaxBytes は掛けない）、容量と同時数は attach_file と同じ。 */
export function receiveUpload(files: FileStore, principal: Principal, name: string, body: AsyncIterable<Uint8Array>, declaredLength?: number): Promise<UploadFileResponse> {
  assertPrincipal(principal)
  return files.save(principal, name, rejectSecrets(body), declaredLength, { agentLimits: true, reuseSame: true })
}

/**
 * 流しながら秘密を検査する。attach_file の content と同じく「テキストとして読めるなら」見る（NUL か UTF-8 でない並びが出たらやめる）。
 * 全量を溜めないのは、1 ファイルの上限が GB まで上げられるため。見つけたら投げ、save が書きかけを捨てる。
 */
async function* rejectSecrets(body: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  let decoder: TextDecoder | null = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let first = true
  const scan = (part: string) => {
    reportSecrets('content', scanPart(part, first))
    first = false
  }
  for await (const chunk of body) {
    if (decoder) {
      try {
        if (chunk.includes(0)) throw new TypeError('binary')
        pending += decoder.decode(chunk, { stream: true })
      } catch {
        decoder = null
        pending = ''
      }
      while (pending.length >= SECRET_SCAN_CHARS) {
        scan(pending.slice(0, SECRET_SCAN_CHARS))
        pending = pending.slice(SECRET_SCAN_CHARS - SECRET_SCAN_OVERLAP)
      }
    }
    yield chunk
  }
  if (decoder) scan(pending)
}

function disabled(): SynapstorError {
  return new SynapstorError('FORBIDDEN', 'このサーバーでは添付ファイルが無効です', 'Attachments are disabled on this server. Put the content in the node body instead.')
}

function tooLargeForTool(maxBytes: number): SynapstorError {
  const mib = Math.floor((maxBytes / 1024 / 1024) * 10) / 10
  return new SynapstorError(
    'FILE_TOO_LARGE',
    `attach_file で上げられるのは ${mib}MiB までです`,
    `attach_file accepts at most ${mib} MiB on this server. With a shell, call attach_file with only name to get an upload command; otherwise ask a human to upload it in the web UI (a team owner can raise the limit in the web settings).`,
  )
}

function decode(content: string, encoding: 'text' | 'base64'): Uint8Array {
  if (encoding === 'text') return new TextEncoder().encode(content)
  if (!isBase64(content)) {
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

/**
 * 大きなテキストは区切って検査する。1 本のまま掛けると、同じ文字種が何 MB も続く中身で正規表現のスタックが溢れるため。
 * 区切りの先頭にちょうど当たったものは数えない: 語の途中で切れて単語の始まりに見えただけのことがあり、
 * 本物なら前の区切り（重なりの中）で見つかっている。
 */
function scanSecrets(text: string): ReturnType<typeof findSecrets> {
  if (text.length <= SECRET_SCAN_CHARS) return findSecrets(text)
  for (let start = 0; start < text.length; start += SECRET_SCAN_CHARS - SECRET_SCAN_OVERLAP) {
    const part = text.slice(start, start + SECRET_SCAN_CHARS)
    const found = scanPart(part, start === 0)
    if (found.length > 0) return found
  }
  return []
}

function scanPart(part: string, first: boolean): ReturnType<typeof findSecrets> {
  return findSecrets(part).filter((f) => first || !part.startsWith(f.match))
}

function assertNoSecrets(field: string, text: string): void {
  reportSecrets(field, scanSecrets(text))
}

function reportSecrets(field: string, found: ReturnType<typeof findSecrets>): void {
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
