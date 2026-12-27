import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, statfsSync, type ReadStream } from 'node:fs'
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  LIMITS,
  PurgeFileRequest,
  SynapstorError,
  fileMarkdown,
  fileUrl,
  isUlid,
  type FilePurgeBlocker,
  type FilePurgePlan,
  type FileRecord,
  type Principal,
  type PurgeFileResponse,
  type UploadFileResponse,
} from '@synapstor/shared'

import type { Repositories } from '../repositories.js'
import type { Clock } from '../util/clock.js'
import type { IdGenerator } from '../util/ulid.js'
import { SNIFF_BYTES, imageSize, sniff } from './sniff.js'
import { StripError, stripMetadata } from './strip.js'
import { fileMaxBytes, toolMaxBytes } from './upload-limits.js'

/**
 * =============================================================================
 * 添付ファイルの実体の置き場（decisions §22）
 * =============================================================================
 * `<dir>/<sha256 の先頭 2 字>/<sha256>` に内容アドレスで置き、一度書いたら変えない。
 * 同じ中身は 1 つにまとまるので、何度上げても容量は増えない。
 *
 * 受け取りはストリームで tmp に書き、終わってから判定・メタデータの除去・sha256 の計算をして
 * rename で置く。メモリに全量を載せない（compose は 512MB に絞っている）。tmp は同じボリュームの
 * `<dir>/.tmp` に置く（/tmp は tmpfs で 64MB しかなく、別のボリュームからは rename できないため）。
 *
 * 保存先のパスは DB の sha256（64 桁の 16 進）からだけ作る。上げたときの名前や URL の名前は
 * 一切パスに使わない（パス走査を起こしようがないように）。
 */

export interface FileStoreOptions {
  dir: string
  maxBytes?: number
  quotaBytes?: number
  minFreeBytes?: number
  /** 画像・動画・音声・PDF 以外（ダウンロードだけのもの）を受けるか。既定 true。 */
  allowDownloads?: boolean
  /** 同時に受けるアップロードの数。重い書き込みで serve 全体が詰まらないように。 */
  maxConcurrent?: number
}

/** 呼び口ごとの上げの決まり。MCP の attach_file は両方を立てる。人の Web・CLI は立てない（今までどおり）。 */
export interface UploadPolicy {
  /** エージェントの容量・同時数の上限を掛ける。 */
  agentLimits?: boolean
  /** 同じ作者・中身・名前の生きた添付があれば、新しい行を作らずそれを返す。 */
  reuseSame?: boolean
}

export interface FileStoreDeps {
  repos: Repositories
  clock: Clock
  newId: IdGenerator
}

const SHA256 = /^[0-9a-f]{64}$/
/** これより古い tmp は、落ちたアップロードの残り。起動時に消す。 */
const TMP_STALE_MS = 60 * 60 * 1000

export class FileStore {
  readonly dir: string
  /** 環境変数・設定ファイルで決めた 1 ファイルの上限。Web で決めていないときに使う。 */
  readonly defaultMaxBytes: number
  readonly quotaBytes: number
  readonly minFreeBytes: number
  readonly allowDownloads: boolean
  private readonly maxConcurrent: number
  private active = 0
  /** エージェント（MCP）からの上げは 1 本だけ。2 本の枠をエージェントで埋めて人の上げを待たせないように。 */
  private agentActive = 0

  constructor(
    private readonly deps: FileStoreDeps,
    options: FileStoreOptions,
  ) {
    this.dir = options.dir
    this.defaultMaxBytes = options.maxBytes ?? LIMITS.fileMaxBytesDefault
    this.quotaBytes = options.quotaBytes ?? LIMITS.filesQuotaBytesDefault
    this.minFreeBytes = options.minFreeBytes ?? LIMITS.filesMinFreeBytesDefault
    this.allowDownloads = options.allowDownloads ?? true
    this.maxConcurrent = options.maxConcurrent ?? 2
  }

  /** いま効いている 1 ファイルの上限（Web の設定が先、decisions §62）。 */
  get maxBytes(): number {
    return fileMaxBytes(this.deps.repos, this.defaultMaxBytes)
  }

  /** いま効いている MCP の attach_file の上限（復号後）。 */
  get toolMaxBytes(): number {
    return toolMaxBytes(this.deps.repos, this.defaultMaxBytes)
  }

  private get tmpDir(): string {
    return join(this.dir, '.tmp')
  }

  /** 実体のパス。sha256 の形を確かめてから組む。 */
  pathFor(sha256: string): string {
    if (!SHA256.test(sha256)) throw new Error(`invalid sha256: ${sha256}`)
    return join(this.dir, sha256.slice(0, 2), sha256)
  }

  /**
   * 落ちたアップロードの tmp を片付ける（serve の起動時）。取り込み（/api/import）は tmp の下に import-<id>/ の
   * ディレクトリを作るので、ディレクトリも中身ごと消す（tmp はノードの行ではないので、物理削除の規約の外）。
   */
  sweepTmp(now = Date.now()): number {
    if (!existsSync(this.tmpDir)) return 0
    let removed = 0
    for (const name of readdirSync(this.tmpDir)) {
      const path = join(this.tmpDir, name)
      try {
        if (now - statSync(path).mtimeMs > TMP_STALE_MS) {
          rmSync(path, { force: true, recursive: true })
          removed++
        }
      } catch {
        // 別の処理が先に消した
      }
    }
    return removed
  }

  /**
   * 受け取って保存する。作者は呼び出し側が認証から決めた principal（引数の名前などから決めない）。
   * 失敗したら tmp は必ず消す。
   */
  async save(principal: Principal, rawName: string, body: AsyncIterable<Uint8Array>, declaredLength?: number, policy: UploadPolicy = {}): Promise<UploadFileResponse> {
    if (principal.role !== 'human' && principal.role !== 'agent') throw forbidden()
    const name = cleanName(rawName)
    // 受けている途中で設定が変わっても、始めたときの上限で通す
    const maxBytes = this.maxBytes
    if (declaredLength !== undefined && declaredLength > maxBytes) throw tooLarge(maxBytes)
    // 受ける前は「もう溢れていないか」だけを見る。同じ中身なら容量は増えないので、大きさで断るのは中身を見てから
    this.checkCapacity(0)
    if (policy.agentLimits) this.checkAgentCapacity(principal, 0)
    if (this.active >= this.maxConcurrent || (policy.agentLimits && this.agentActive >= 1)) {
      throw new SynapstorError('RATE_LIMITED', 'ほかのアップロードが終わるまで待ってください', 'Another upload is in progress. Retry in a few seconds.', { retry_after_s: 5 })
    }
    this.active++
    if (policy.agentLimits) this.agentActive++
    mkdirSync(this.tmpDir, { recursive: true })
    const tmp = join(this.tmpDir, `${this.deps.newId()}.part`)
    try {
      const size = await this.receive(body, tmp, maxBytes)
      return await this.commit(principal, name, tmp, size, policy)
    } finally {
      this.active--
      if (policy.agentLimits) this.agentActive--
      await rm(tmp, { force: true }).catch(() => undefined)
    }
  }

  /**
   * 今ある添付と同じ中身で、名前だけ違う添付を作る（MCP の attach_file from_file_id、decisions §40 のリネーム）。
   * 実体は sha256 で共有するので容量は増えない。元の行は変えない（行は不変、§22）。
   * ダウンロードの名前（Content-Disposition）は行の name から出すので、本文の URL の名前を書き換えるだけでは変わらない。
   */
  copyAs(principal: Principal, id: string, rawName: string, policy: UploadPolicy = {}): UploadFileResponse {
    if (principal.role !== 'human' && principal.role !== 'agent') throw forbidden()
    const source = this.find(id)
    if (!source) throw notFound(id)
    const name = cleanName(rawName)
    const reused = policy.reuseSame ? this.sameUpload(principal, source.file.sha256, name) : null
    if (reused) return reused
    if (policy.agentLimits) this.checkAgentCapacity(principal, source.file.size)
    const { file } = source
    const record: FileRecord = {
      ...file,
      id: this.deps.newId(),
      name,
      created_by: principal.actor,
      created_at: this.deps.clock.now().toISOString(),
      status: 'active',
    }
    this.deps.repos.files.insert(record)
    return { file: record, url: fileUrl(record.id, record.name), markdown: fileMarkdown(record) }
  }

  /**
   * 同じ作者・同じ中身・同じ名前の生きた添付。エージェントの再送（応答が届かず送り直す）で消せない行が増えないよう、
   * これを返して新しい行を作らない。人の Web の上げには使わない（人は同じものを意図して上げ直すことがある）。
   */
  private sameUpload(principal: Principal, sha256: string, name: string): UploadFileResponse | null {
    const row = this.deps.repos.files.findBySha(sha256).find((f) => f.status === 'active' && f.created_by === principal.actor && f.name === name)
    return row ? { file: row, url: fileUrl(row.id, row.name), markdown: fileMarkdown(row), reused: true } : null
  }

  /** 本文を tmp に流す。上限を超えたらその場で切る（最後まで受けてから断ると、ディスクを無駄に使うため）。 */
  private async receive(body: AsyncIterable<Uint8Array>, tmp: string, maxBytes: number): Promise<number> {
    const handle = await open(tmp, 'wx', 0o600)
    let size = 0
    try {
      for await (const chunk of body) {
        size += chunk.length
        if (size > maxBytes) throw tooLarge(maxBytes)
        await handle.write(chunk)
      }
    } finally {
      await handle.close()
    }
    if (size === 0) throw new SynapstorError('VALIDATION_FAILED', 'ファイルが空です', 'Send the file contents as the request body.')
    return size
  }

  private async commit(principal: Principal, name: string, tmp: string, receivedSize: number, policy: UploadPolicy = {}): Promise<UploadFileResponse> {
    const head = await readHead(tmp, SNIFF_BYTES)
    const sniffed = sniff(head)
    if (!sniffed.ok) throw new SynapstorError('UNSUPPORTED_FILE_TYPE', sniffed.message, sniffed.hint)
    if (sniffed.kind === 'download' && !this.allowDownloads) {
      throw new SynapstorError(
        'UNSUPPORTED_FILE_TYPE',
        '画像・動画・音声・PDF 以外のファイルは受け付けていません',
        'Only images (png, jpeg, gif, webp, avif), video (mp4, webm, mov), audio (mp3, m4a, ogg, wav, flac) and PDF are accepted. Put other files in a repository and link to them.',
      )
    }

    let width: number | null = null
    let height: number | null = null
    let size = receivedSize
    let sha256: string
    if (sniffed.strip) {
      // 画像は全量をメモリに読むので、1 ファイルの上限を上げても別に抑える（compose は 512MB。decisions §62）
      if (receivedSize > LIMITS.imageMaxBytes) {
        const mb = LIMITS.imageMaxBytes / 1024 / 1024
        throw new SynapstorError('FILE_TOO_LARGE', `画像は ${mb}MB までです`, `Images must be at most ${mb} MB regardless of the per-file limit. Resize or compress it.`)
      }
      // 剥がせる画像は全量を読む（JPEG の寸法は Exif のサムネイルの後ろにあることが多く、先頭だけでは読めない）
      let bytes: Uint8Array = await readFile(tmp)
      try {
        bytes = stripMetadata(sniffed.strip, bytes)
      } catch (error) {
        if (error instanceof StripError) {
          throw new SynapstorError('UNSUPPORTED_FILE_TYPE', '画像が壊れているため受け付けられません', 'The image could not be parsed. Re-export it (e.g. save as PNG or JPEG again) and retry.')
        }
        throw error
      }
      ;({ width, height } = this.checkDimensions(sniffed.mime, bytes))
      await writeFile(tmp, bytes)
      size = bytes.length
      sha256 = createHash('sha256').update(bytes).digest('hex')
    } else {
      if (sniffed.kind === 'image') ({ width, height } = this.checkDimensions(sniffed.mime, head))
      sha256 = await hashFile(tmp)
    }

    if (policy.reuseSame) {
      const reused = this.sameUpload(principal, sha256, name)
      if (reused) return reused
    }
    if (policy.agentLimits) this.checkAgentCapacity(principal, size)
    const target = this.pathFor(sha256)
    if (!existsSync(target)) {
      this.checkCapacity(size)
      mkdirSync(join(this.dir, sha256.slice(0, 2)), { recursive: true })
      // 別のアップロードが同時に同じ中身を置いても、中身が同じなので後勝ちで構わない
      await rename(tmp, target)
    }

    const record: FileRecord = {
      id: this.deps.newId(),
      sha256,
      size,
      mime: sniffed.mime,
      kind: sniffed.kind,
      name,
      width,
      height,
      metadata_kept: sniffed.metadataKept,
      created_by: principal.actor,
      created_at: this.deps.clock.now().toISOString(),
      status: 'active',
    }
    this.deps.repos.files.insert(record)
    return { file: record, url: fileUrl(record.id, record.name), markdown: fileMarkdown(record) }
  }

  private checkDimensions(mime: string, bytes: Uint8Array): { width: number | null; height: number | null } {
    const dims = imageSize(mime, bytes)
    if (!dims) return { width: null, height: null }
    if (dims.width > LIMITS.imageMaxSide || dims.height > LIMITS.imageMaxSide || dims.width * dims.height > LIMITS.imageMaxPixels) {
      throw new SynapstorError(
        'UNSUPPORTED_FILE_TYPE',
        `画像が大きすぎます（${dims.width} × ${dims.height}）`,
        `Images must be at most ${LIMITS.imageMaxSide}px on each side and ${LIMITS.imageMaxPixels / 1_000_000} megapixels. Resize and retry.`,
      )
    }
    return dims
  }

  /**
   * 合計の上限と、ボリュームの空きの下限。DB と同じボリュームなので、添付で埋まると SQLite の書き込み
   * （WAL）まで止まり、ナレッジ全体が書けなくなる。
   */
  private checkCapacity(incoming: number): void {
    if (this.deps.repos.files.storedBytes() + incoming > this.quotaBytes) {
      throw new SynapstorError(
        'STORAGE_FULL',
        '添付ファイルの合計が上限に達しています',
        'The total size of attachments reached the limit (SYNAPSTOR_FILES_QUOTA_MB). Ask the operator to raise it or purge unused files (`synapstor files unreferenced`, `synapstor files purge <id>`).',
      )
    }
    const free = freeBytes(existsSync(this.dir) ? this.dir : join(this.dir, '..'))
    if (free !== null && free - incoming < this.minFreeBytes) {
      throw new SynapstorError(
        'STORAGE_FULL',
        'サーバーのディスクの空きが足りません',
        'The data volume is almost full (SYNAPSTOR_FILES_MIN_FREE_MB). Ask the operator to free up disk space.',
      )
    }
  }

  /**
   * エージェントの上げの上限（MCP の attach_file、decisions §40）。1 つのエージェントが全体を埋めると、人の Web の上げまで
   * 止まる（合計の上限は全員で共有）。そこでエージェント 1 人の合計を全体の filesAgentShare までにし、全体が filesAgentCeiling を
   * 超えたらエージェントからは断る。どちらも行の大きさで数える（同じ中身の重複も数える。行は消せないので、数で膨らむのも止める）。
   */
  private checkAgentCapacity(principal: Principal, incoming: number): void {
    if (principal.role !== 'agent') return
    if (this.deps.repos.files.bytesBy(principal.actor) + incoming > this.quotaBytes * LIMITS.filesAgentShare) {
      throw new SynapstorError(
        'STORAGE_FULL',
        'このエージェントが上げた添付の合計が上限に達しています',
        `Your attachments reached ${Math.round(LIMITS.filesAgentShare * 100)}% of the total quota. Reuse existing attachments, or ask a human to upload or purge unused ones.`,
      )
    }
    if (this.deps.repos.files.storedBytes() + incoming > this.quotaBytes * LIMITS.filesAgentCeiling) {
      throw new SynapstorError(
        'STORAGE_FULL',
        '添付の合計が上限に近いため、エージェントからは上げられません',
        'Attachments are near the total quota; the rest is kept for humans. Ask a human to upload it or purge unused files.',
      )
    }
  }

  // --- 読む ---------------------------------------------------------------------------

  /** 配信してよい行と実体。purged・実体の無いものは null。 */
  find(id: string): { file: FileRecord; path: string } | null {
    if (!isUlid(id)) return null
    const file = this.deps.repos.files.findById(id)
    if (!file || file.status === 'purged') return null
    const path = this.pathFor(file.sha256)
    return existsSync(path) ? { file, path } : null
  }

  stream(path: string, range?: { start: number; end: number }): ReadStream {
    return range ? createReadStream(path, { start: range.start, end: range.end }) : createReadStream(path)
  }

  // --- 状態 ---------------------------------------------------------------------------

  /** 保管（一覧から外す）。本文から指されていれば引き続き見える。人か、上げた本人だけ。 */
  archive(principal: Principal, id: string): FileRecord {
    const file = isUlid(id) ? this.deps.repos.files.findById(id) : null
    if (!file || file.status === 'purged') throw notFound(id)
    if (principal.role !== 'human' && principal.actor !== file.created_by) {
      throw new SynapstorError('FORBIDDEN', '他の人が上げたファイルは保管できません', 'Only humans or the uploader can archive a file.')
    }
    this.deps.repos.files.setStatus(id, 'archived', this.deps.clock.now().toISOString())
    return this.deps.repos.files.findById(id)!
  }

  /**
   * 実体ごと消す（ホストの CLI からだけ。decisions §6 の例外）。行は purged で残す。
   * 同じ中身を別の id が使っていれば実体は残す（消すと、そちらの本文の画像まで壊れる）。
   * そのため同じ sha256 の行をまとめて purged にする選択（all）も持つ。
   */
  purge(id: string, options: { sameContent?: boolean } = {}): { purged: FileRecord[]; removedContent: boolean } {
    const file = isUlid(id) ? this.deps.repos.files.findById(id) : null
    if (!file) throw notFound(id)
    const now = this.deps.clock.now().toISOString()
    const targets = options.sameContent
      ? this.deps.repos.transaction((r) => {
          const rows = r.files.findBySha(file.sha256)
          for (const row of rows) r.files.setStatus(row.id, 'purged', now)
          return rows
        })
      : (this.deps.repos.files.setStatus(id, 'purged', now), [file])
    let removedContent = false
    if (this.deps.repos.files.countLiveBySha(file.sha256) === 0) {
      rmSync(this.pathFor(file.sha256), { force: true })
      removedContent = true
    }
    return { purged: targets.map((t) => this.deps.repos.files.findById(t.id)!), removedContent }
  }

  /** どのノードの head からも指されていない添付（保管済みも含む）。オーナーが Web で選んで消すための一覧。 */
  listUnused(limit = 200): FileRecord[] {
    return this.deps.repos.files.listUnreferenced(limit, { includeArchived: true })
  }

  /** Web からの完全な削除（purgeFileByOwner）。 */
  purgeByOwner(principal: Principal, isOwner: boolean, id: string, request: unknown): PurgeFileResponse {
    return purgeFileByOwner(this.deps, this, principal, isOwner, id, request)
  }

  /** 実体を消す。生きた行が無いことは呼び手が確かめる。 */
  removeContent(sha256: string): void {
    rmSync(this.pathFor(sha256), { force: true })
  }
}

/**
 * どこからも使われていない添付を Web から完全に消す（POST /api/files/:id/purge、decisions §38）。
 *
 * §22 ではホストの CLI だけの操作だった。利用者の判断（2026-11-27）で、チームのオーナーにだけ Web からも開いた。
 * 例外を広げすぎないよう、ノードの「完全に消す」（§35）と同じく、次のどれかがあれば断る（警告で通さない）:
 * - 生きたノード・保管済みのノードの head の本文がまだ指している（保管済みは node_files が空でも、戻すと見えるため）
 * - 承認待ちの提案の本文が指している（承認・自動マージで、消した添付への参照が head に戻るため）
 * 前の版の本文が指しているだけなら消せる（版は追記のみで書き換えられない。開くと「見つかりません」になる、と見せる）。
 * 同じ中身の別の行が生きていれば実体は残し、この行だけ purged にする（そちらの本文の画像まで壊さない）。
 * 秘密の除去の手段ではない（バックアップ・端末のキャッシュ・書き出した zip には残る）。
 *
 * isOwner はチームのオーナーかどうか（core の users が決める。ここは利用者の表を知らない）。
 */
export function purgeFileByOwner(
  deps: FileStoreDeps,
  store: FileStore,
  principal: Principal,
  isOwner: boolean,
  id: string,
  request: unknown,
): PurgeFileResponse {
  if (principal.role !== 'human' || !isOwner) {
    throw new SynapstorError('FORBIDDEN', '添付を完全に消せるのはチームのオーナーだけです', 'Ask a team owner to purge it in the web UI. Agents cannot purge files.')
  }
  const parsed = PurgeFileRequest.safeParse(request ?? {})
  if (!parsed.success) {
    throw new SynapstorError('VALIDATION_FAILED', '入力が正しくありません', 'Send { dry_run?, confirm_name?, reason? }.', {
      issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.') || '(root)', message: issue.message })),
    })
  }
  const input = parsed.data
  const file = isUlid(id) ? deps.repos.files.findById(id) : null
  if (!file || file.status === 'purged') throw notFound(id)

  const plan = (): FilePurgePlan => {
    const refs = deps.repos.files.referencesInBodies(file.id, 20)
    const blockers: FilePurgeBlocker[] = [
      ...refs.heads.map((head) => ({
        kind: 'node' as const,
        node_id: head.node_id,
        path: head.path,
        message: head.status === 'archived' ? `保管済みの ${head.path} の本文が指しています（戻すと見えるため）` : `${head.path} の本文が指しています`,
      })),
      ...refs.proposals.map((proposal) => ({
        kind: 'proposal' as const,
        node_id: proposal.node_id,
        path: proposal.path,
        message: `${proposal.path} への承認待ちの変更提案が指しています`,
      })),
    ]
    const same = deps.repos.files.findBySha(file.sha256).filter((row) => row.id !== file.id && row.status !== 'purged').length
    return { file: deps.repos.files.findById(file.id)!, blockers, same_content: same, old_revisions: refs.oldRevisions }
  }

  if (input.dry_run) return { dry_run: true, plan: plan() }
  if (input.confirm_name !== file.name) {
    throw new SynapstorError('VALIDATION_FAILED', '確認のファイル名が違います', `Type the file name exactly: ${file.name}`, {
      issues: [{ path: 'confirm_name', message: 'must equal the file name' }],
    })
  }
  const reason = input.reason?.trim() ?? ''
  if (!reason) {
    throw new SynapstorError('VALIDATION_FAILED', '理由を書いてください', 'Give a reason; it is kept in the purge log.', { issues: [{ path: 'reason', message: 'required' }] })
  }
  // 確かめてから消すまでを 1 つのトランザクションにする（その間に誰かが本文に貼り直しても、消した後に気付けないため）
  const { result, removeContent } = deps.repos.transaction((repos) => {
    const current = plan()
    if (current.blockers.length > 0) {
      throw new SynapstorError(
        'VALIDATION_FAILED',
        `${file.name} はまだ使われているので消せません: ${current.blockers.map((b) => b.message).join('、')}`,
        'Remove the references from the node bodies (and decide pending proposals) first, then try again.',
        { issues: current.blockers.map((b) => ({ path: b.kind, message: b.message })) },
      )
    }
    const now = deps.clock.now().toISOString()
    repos.files.setStatus(file.id, 'purged', now)
    const removed = repos.files.countLiveBySha(file.sha256) === 0
    const record = repos.files.logPurge({
      file_id: file.id,
      name: file.name,
      sha256: file.sha256,
      size: file.size,
      kind: file.kind,
      created_by: file.created_by,
      removed_content: removed,
      purged_by: principal.actor,
      reason,
      purged_at: now,
    })
    return { result: { dry_run: false, plan: { ...current, file: repos.files.findById(file.id)! }, record }, removeContent: removed }
  })
  // 実体は DB を確定させてから消す（先に消してトランザクションが巻き戻ると、行は生きているのに中身が無くなるため）
  if (removeContent) store.removeContent(file.sha256)
  return result
}

export function cleanName(raw: string): string {
  const cleaned = String(raw ?? '')
    // 制御文字と双方向の制御（U+202E で拡張子を偽装する）を落とす。区切りは名前の一部にしない
    .replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '')
    .replace(/[/\\]/g, '_')
    .trim()
  return (cleaned || 'file').slice(0, LIMITS.fileNameMaxChars)
}

async function readHead(path: string, bytes: number): Promise<Uint8Array> {
  const handle = await open(path, 'r')
  try {
    const buffer = new Uint8Array(bytes)
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

function freeBytes(path: string): number | null {
  try {
    const stats = statfsSync(path)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}

function tooLarge(maxBytes: number): SynapstorError {
  return new SynapstorError(
    'FILE_TOO_LARGE',
    `ファイルが大きすぎます（上限 ${Math.floor(maxBytes / 1024 / 1024)}MB）`,
    `Files must be at most ${Math.floor(maxBytes / 1024 / 1024)} MB (a team owner can change this in the web settings). Compress or split it.`,
  )
}

function notFound(id: string): SynapstorError {
  return new SynapstorError('NOT_FOUND', `ファイル「${id}」が見つかりません`, 'Check the file id (the part after /files/ in the URL).', { did_you_mean: [] })
}

function forbidden(): SynapstorError {
  return new SynapstorError('FORBIDDEN', 'ファイルを上げる権限がありません', 'Use a human session or an agent token with write access.')
}
