import { isSynapstorError, parseActor, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'

import { openSqliteRepositories } from '../db/sqlite-repositories.js'
import { SynapstorCore } from '../service/core.js'
import { ManualClock } from '../util/clock.js'
import { lexicalFeatures } from './lexical.js'
import { checkEmbeddingUrl, isPrivateHost, OpenAICompatibleProvider, type EmbeddingProvider } from './provider.js'
import { extractText } from './text.js'
import { applyIdf, SparseVectorSet } from './vectors.js'

/**
 * 内容の近さ（decisions §27、adr 0018）の契約。
 * - 外へ出ない字面の測り方で、ほぼ同じノードが「とても近い」・重複の候補になり、無関係なものはならない
 * - 地図は同じ入力なら同じ座標（毎回動く地図は場所として覚えられない）
 * - ベクトルは派生データ: 保管したノードは消え、まとめる・別物として扱うは人だけ
 * - 埋め込み API は送り先を確かめ、公開のホストには明示の同意が要る
 */

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

const CORPUS: Array<{ path: string; tldr: string; body: string; tags?: string[] }> = [
  {
    path: '/projects/a/knowledge/token-storage',
    tldr: 'アクセストークンはSHA-256でハッシュ化して保存し、比較はtiming-safeで行う',
    body: '# トークンの保存\n\n接続トークンは平文で保存しない。SHA-256 のハッシュだけを DB に置き、照合は timing-safe な比較で行う。漏れても再利用できないようにするため。\n\n```ts\nconst hash = sha256(token)\n```\n',
    tags: ['domain:auth'],
  },
  {
    path: '/projects/a/knowledge/token-hashing',
    tldr: 'アクセストークンはSHA-256でハッシュ化して保存し、timing-safeに比較する',
    body: '# トークンのハッシュ化\n\n接続トークンは平文で保存しない。SHA-256 のハッシュだけを DB に保存し、照合は timing-safe な比較で行う。漏れても使えないようにするため。\n',
    tags: ['domain:auth'],
  },
  { path: '/projects/a/knowledge/mermaid-phone', tldr: 'スマホで mermaid の図を指で拡大する', body: 'ピンチで拡大し、二本指で動かす。図が画面からはみ出すときは全体表示に戻す。' },
  { path: '/projects/a/knowledge/vrm-outline', tldr: 'MToon のアウトライン色は髪より暗くする', body: 'アウトラインの幅とマスク、shade 色の決め方。髪の房ごとに幅を変える。' },
  { path: '/projects/a/knowledge/docker-compose', tldr: 'compose.yaml と .env で起動する', body: 'ルートの compose.yaml を使う。.env が無くてもシェルの環境変数で動く。' },
  { path: '/projects/a/knowledge/passkey', tldr: 'Web のログインはパスキーだけ', body: 'パスワードも TOTP も使わない。最初のパスキーはログイン URL から登録する。' },
  { path: '/projects/a/knowledge/sqlite-wal', tldr: 'SQLite は WAL で読み取りを止めない', body: 'journal_mode = WAL にする。書き込み中も Web の閲覧が止まらない。busy_timeout は 5 秒。' },
  { path: '/projects/a/knowledge/english-note', tldr: 'Graph layout uses a force model without d3', body: 'The layout is a naive Fruchterman-Reingold. Deterministic initial positions keep the picture stable.' },
  { path: '/projects/a/knowledge/backup', tldr: 'バックアップはボリュームごと取る', body: 'DB と添付は同じボリュームに置き、同じ単位でバックアップする。' },
  { path: '/projects/a/knowledge/mtls', tldr: 'VPS から自宅へは mTLS でつなぐ', body: '自前の CA が署名したクライアント証明書だけを受ける。ポートフォワードは VPS の IP に限る。' },
]

function setup(options: { provider?: EmbeddingProvider } = {}) {
  const clock = new ManualClock()
  const repos = openSqliteRepositories(':memory:')
  const core = new SynapstorCore({ repos, clock, rateLimit: false, ...(options.provider ? { similarity: { provider: options.provider } } : {}) })
  const ids = new Map<string, string>()
  for (const item of CORPUS) {
    const outcome = core.createNode(human, { path: item.path, kind: 'memory', status: 'active', tldr: item.tldr, body: item.body, tags: item.tags ?? [] })
    ids.set(item.path, outcome.node.id)
  }
  return { core, repos, clock, ids }
}

function catchError(fn: () => unknown): SynapstorError {
  try {
    fn()
  } catch (error) {
    if (isSynapstorError(error)) return error
    throw error
  }
  throw new Error('SynapstorError が投げられませんでした')
}

describe('本文の取り出し', () => {
  it('コード・URL を外し、mermaid はラベルだけ残す', () => {
    const text = extractText(
      {
        title: null,
        path: '/x/y',
        tldr: 't',
        tags: [],
        body: '本文 https://example.com/a\n\n```ts\nconst secretLooking = 1\n```\n\n```mermaid\nflowchart LR\n  A[認証] --> B(トークン)\n```\n',
      },
      1000,
    )
    expect(text.title).toBe('y')
    expect(text.body).toContain('本文')
    expect(text.body).not.toContain('example.com')
    expect(text.body).not.toContain('secretLooking')
    expect(text.body).toContain('認証')
    expect(text.body).toContain('トークン')
    expect(text.body).not.toContain('flowchart')
  })
})

describe('字面の近さ（lexical）', () => {
  it('同じ入力なら同じベクトル、ほぼ同じ文は近く、無関係な文は遠い', () => {
    const vec = (tldr: string) => lexicalFeatures({ title: '', tldr, tags: [], body: '' })
    const a = vec('アクセストークンはハッシュ化して保存する')
    expect(vec('アクセストークンはハッシュ化して保存する')).toEqual(a)
    const set = new SparseVectorSet(applyIdf([a, vec('アクセストークンをハッシュ化して保存した'), vec('MToon のアウトライン色を決める')], 1024), 1024)
    const query = new Float32Array(1024)
    set.denseOf(0, query)
    expect(set.dot(query, 0)).toBeCloseTo(1, 5)
    expect(set.dot(query, 1)).toBeGreaterThan(0.6)
    expect(set.dot(query, 2)).toBeLessThan(0.2)
  })
})

describe('近いノード・重複の候補・地図', () => {
  it('ほぼ同じ 2 本が互いのいちばん近いノードで、重複の候補になる', () => {
    const { core, ids } = setup()
    const similar = core.similarNodes(human, { node: '/projects/a/knowledge/token-storage' })
    expect(similar.measure).toBe('lexical')
    expect(similar.items[0]!.node.id).toBe(ids.get('/projects/a/knowledge/token-hashing'))
    expect(similar.items[0]!.level).toBe('very_close')
    expect(similar.items[0]!.duplicate).toBe(true)
    expect(similar.items[0]!.linked).toBe(false)
    // 無関係なものは「とても近い」にならない
    expect(similar.items.slice(1).every((item) => item.level !== 'very_close')).toBe(true)

    const pairs = core.similarPairs(human)
    expect(pairs.items[0]).toMatchObject({ level: 'very_close', dismissed: false })
    expect(new Set([pairs.items[0]!.a.id, pairs.items[0]!.b.id])).toEqual(
      new Set([ids.get('/projects/a/knowledge/token-storage'), ids.get('/projects/a/knowledge/token-hashing')]),
    )
    // ベクトルそのものは返さない（本文の逆推定のおそれ）
    expect(JSON.stringify(pairs)).not.toMatch(/vector/)
  })

  it('引退したノードとの組は既定で重複の候補から外れ、地図には残る（decisions §28）', () => {
    const { core, ids } = setup()
    const id = ids.get('/projects/a/knowledge/token-hashing')!
    const node = core.fetchNode(human, { ref: id, outline_only: true }).node
    core.proposeMutation(human, { ref: id, base_rev: node.rev, reason: '統合済み', status: 'deprecated', tags: ['domain:auth', 'lifecycle:obsolete'] })
    const pairs = core.similarPairs(human)
    expect(pairs.items.some((pair) => pair.a.id === id || pair.b.id === id)).toBe(false)
    expect(pairs.retired).toBeGreaterThan(0)
    const all = core.similarPairs(human, { include_retired: 'true' })
    expect(all.items.some((pair) => pair.a.id === id || pair.b.id === id)).toBe(true)
    expect(core.similarMap(human, { dims: '2' }).points.some((p) => p.node.id === id && p.node.status === 'deprecated')).toBe(true)
  })

  it('地図は同じ入力なら同じ座標で、近い 2 本は近くに置かれる', () => {
    const first = setup().core.similarMap(human, { dims: '2' })
    const second = setup().core.similarMap(human, { dims: '2' })
    expect(first.points.map((p) => [p.x, p.y])).toEqual(second.points.map((p) => [p.x, p.y]))
    expect(first.points).toHaveLength(CORPUS.length)
    expect(first.points.every((p) => p.z === 0 && Math.abs(p.x) < 3 && Math.abs(p.y) < 3)).toBe(true)
    const at = (path: string) => first.points.find((p) => p.node.path === path)!
    const a = at('/projects/a/knowledge/token-storage')
    const b = at('/projects/a/knowledge/token-hashing')
    const distance = Math.hypot(a.x - b.x, a.y - b.y)
    const others = first.points.filter((p) => p !== a && p !== b).map((p) => Math.hypot(a.x - p.x, a.y - p.y))
    expect(distance).toBeLessThan(Math.min(...others))
    expect(first.clusters.length).toBeGreaterThanOrEqual(2)
    expect(first.links.some((link) => [link.a, link.b].includes(a.node.id) && [link.a, link.b].includes(b.node.id))).toBe(true)

    const three = setup().core.similarMap(human, { dims: '3' })
    expect(three.points.some((p) => p.z !== 0)).toBe(true)
  })

  it('エージェントがほぼ同じノードを作ると warning が付く（書き込みは通る）。人の書き込みには付けない', () => {
    const { core } = setup()
    const outcome = core.createNode(agent, {
      path: '/projects/a/knowledge/token-copy',
      kind: 'memory',
      tldr: 'アクセストークンはSHA-256でハッシュ化して保存し、比較はtiming-safeで行う',
      body: '接続トークンは平文で保存しない。SHA-256 のハッシュだけを DB に置き、照合は timing-safe な比較で行う。',
    })
    expect(outcome.outcome).toBe('applied')
    const near = outcome.warnings.filter((w) => w.message.startsWith('near-duplicate'))
    expect(near.length).toBeGreaterThanOrEqual(1)
    expect(near.length).toBeLessThanOrEqual(2)
    expect(near[0]!.message).toContain('/projects/a/knowledge/token-')

    const unrelated = core.createNode(agent, { path: '/projects/a/knowledge/cooking', kind: 'memory', tldr: 'カレーの隠し味はチョコレート', body: '煮込みの最後に入れる。' })
    expect(unrelated.warnings.filter((w) => w.message.startsWith('near-duplicate'))).toHaveLength(0)

    const byHuman = core.createNode(human, { path: '/projects/a/knowledge/token-copy2', kind: 'memory', tldr: 'アクセストークンはSHA-256でハッシュ化して保存し、比較はtiming-safeで行う', body: 'x' })
    expect(byHuman.warnings).toHaveLength(0)
  })

  it('保管したノードは近いノード・地図から消える', () => {
    const { core } = setup()
    core.archiveNode(human, { ref: '/projects/a/knowledge/token-hashing', base_rev: 1, reason: 'test' })
    const similar = core.similarNodes(human, { node: '/projects/a/knowledge/token-storage' })
    expect(similar.items.some((item) => item.node.path === '/projects/a/knowledge/token-hashing')).toBe(false)
    expect(core.similarMap(human).points.some((p) => p.node.path === '/projects/a/knowledge/token-hashing')).toBe(false)
    expect(catchError(() => core.similarNodes(human, { node: '/projects/a/knowledge/token-hashing' })).code).toBe('NOT_FOUND')
  })

  it('別物として扱った組は既定の一覧から外れ、取り消せる。エージェントはできない', () => {
    const { core, ids } = setup()
    const a = ids.get('/projects/a/knowledge/token-storage')!
    const b = ids.get('/projects/a/knowledge/token-hashing')!
    expect(catchError(() => core.dismissSimilarPair(agent, { a, b })).code).toBe('FORBIDDEN')
    core.dismissSimilarPair(human, { a: b, b: a })
    const after = core.similarPairs(human)
    expect(after.items.some((pair) => [pair.a.id, pair.b.id].includes(a) && [pair.a.id, pair.b.id].includes(b))).toBe(false)
    expect(after.dismissed).toBe(1)
    expect(core.similarPairs(human, { include_dismissed: 'true' }).items.find((pair) => pair.dismissed)).toBeTruthy()
    core.dismissSimilarPair(human, { a, b, undo: true })
    expect(core.similarPairs(human).dismissed).toBe(0)
  })

  it('まとめる: 残す側に相手の本文を足して supersedes を付け、相手を保管する（1 操作、人だけ）', () => {
    const { core, ids } = setup()
    const keep = ids.get('/projects/a/knowledge/token-storage')!
    const drop = ids.get('/projects/a/knowledge/token-hashing')!
    expect(catchError(() => core.mergeNodes(agent, { keep, keep_base_rev: 1, drop, drop_base_rev: 1 })).code).toBe('FORBIDDEN')
    // 古い rev なら何も書かない（片方だけ書けた状態を作らない）
    expect(catchError(() => core.mergeNodes(human, { keep, keep_base_rev: 1, drop, drop_base_rev: 9 })).code).toBe('REVISION_CONFLICT')
    expect(core.getNode(human, keep).node.rev).toBe(1)

    const merged = core.mergeNodes(human, { keep, keep_base_rev: 1, drop, drop_base_rev: 1 })
    expect(merged.keep.outcome).toBe('applied')
    expect(merged.drop.node.status).toBe('archived')
    const kept = core.getNode(human, keep)
    expect(kept.node.relations.supersedes).toContain(drop)
    expect(kept.body).toContain('からまとめた内容')
    expect(kept.body).toContain('/projects/a/knowledge/token-hashing')
    expect(core.similarPairs(human).items.some((pair) => [pair.a.id, pair.b.id].includes(drop))).toBe(false)
  })
})

describe('search_index mode=vector / hybrid', () => {
  it('similar_to で近いノードを、query で字面の近いノードを返す', async () => {
    const { core } = setup()
    const byNode = await core.searchByContent(agent, { mode: 'vector', similar_to: '/projects/a/knowledge/token-storage', limit: 3 })
    expect(byNode.items[0]!.path).toBe('/projects/a/knowledge/token-hashing')
    expect(byNode.scores.get(byNode.items[0]!.id)).toBeGreaterThan(0.6)
    expect(byNode.measure).toBe('lexical')
    expect(byNode.next_cursor).toBeNull()

    const byText = await core.searchByContent(agent, { mode: 'hybrid', query: 'パスキーでログイン', limit: 3 })
    expect(byText.items[0]!.path).toBe('/projects/a/knowledge/passkey')

    const both = await core.searchByContent(agent, { mode: 'vector', query: 'x', similar_to: '/projects/a/knowledge/passkey' }).catch((error: unknown) => error)
    expect(isSynapstorError(both) && both.code).toBe('VALIDATION_FAILED')
  })

  it('path_prefix / kind の絞り込みは走査中に掛け、全体の上位に入らない該当ノードも返す', async () => {
    const { core } = setup()
    // 問い合わせ側: 長い前半（A）と短い後半（B）
    const partA = 'ジョブの再試行は指数バックオフで行い、上限回数を超えたら失敗として記録する。再試行の間隔は最大で 10 分にする。'
    const partB = '夜間のバッチは港の灯台の点検表を読む。'
    core.createNode(human, { path: '/projects/q/retry', kind: 'memory', status: 'active', tldr: '再試行と夜間バッチ', body: `${partA}\n${partB}\n` })
    // 全体の上位（max(limit*4, 50) 件）を埋める、A を持つノード
    for (let i = 0; i < 60; i++) {
      core.createNode(human, { path: `/projects/noise/copy-${i}`, kind: 'memory', status: 'active', tldr: `再試行の写し ${i}`, body: `${partA}\n写し ${i}\n` })
    }
    // B だけを、無関係な長い文に埋もれさせて持つノード（全体の上位 50 件の外）
    const filler = Array.from({ length: 40 }, (_, i) => `無関係な段落 ${i}: 画面の色と余白、書体の大きさ、行間と字間の決め方を順に述べる。`).join('\n')
    core.createNode(human, { path: '/projects/target/half', kind: 'spec', status: 'active', tldr: '画面の決め方', body: `${filler}\n${partB}\n` })
    const byPrefix = await core.searchByContent(agent, { mode: 'vector', similar_to: '/projects/q/retry', path_prefix: '/projects/target', limit: 3 })
    expect(byPrefix.items.map((item) => item.path)).toEqual(['/projects/target/half'])
    const byKind = await core.searchByContent(agent, { mode: 'vector', similar_to: '/projects/q/retry', kind: 'spec', limit: 3 })
    expect(byKind.items.map((item) => item.path)).toEqual(['/projects/target/half'])
    const hybrid = await core.searchByContent(agent, { mode: 'hybrid', query: '灯台の点検表', path_prefix: '/projects/target', limit: 3 })
    expect(hybrid.items.map((item) => item.path)).toEqual(['/projects/target/half'])
  })

  it('意味の測り方が設定されていなければ、hint 付きで断る', () => {
    const { core } = setup()
    const error = catchError(() => core.similarNodes(human, { node: '/projects/a/knowledge/passkey', measure: 'semantic' }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.hint).toContain('SYNAPSTOR_EMBED_URL')
  })
})

describe('埋め込み API（semantic）', () => {
  /** 決め打ちの偽物: 文字コードの和で 4 次元のベクトルを作る。呼ばれた回数と送られた文字列を数える。 */
  function fakeProvider(options: { local?: boolean } = {}) {
    const calls: string[][] = []
    const provider: EmbeddingProvider = {
      model: 'fake-embed',
      host: 'ollama',
      local: options.local ?? true,
      async embed(texts) {
        calls.push([...texts])
        return texts.map((text) => {
          const v = new Float32Array(4)
          for (const char of text) v[char.charCodeAt(0) % 4]! += 1
          const norm = Math.hypot(...v) || 1
          return v.map((x) => x / norm)
        })
      },
    }
    return { provider, calls }
  }

  it('足りない分だけ計算して保存し、変わらなければ呼び直さない', async () => {
    const { provider, calls } = fakeProvider()
    const { core, repos } = setup({ provider })
    expect(core.similarityStatus(human).default_measure).toBe('lexical')
    let result = await core.similarity.syncSemantic(4)
    expect(result).toMatchObject({ embedded: 4, remaining: CORPUS.length - 4 })
    while (result.remaining > 0) result = await core.similarity.syncSemantic(4)
    expect(repos.embeddings.loadVectors('fake-embed')).toHaveLength(CORPUS.length)
    const before = calls.length
    expect((await core.similarity.syncSemantic()).embedded).toBe(0)
    expect(calls.length).toBe(before)

    const status = core.similarityStatus(human)
    expect(status.default_measure).toBe('semantic')
    expect(status.measures.find((m) => m.measure === 'semantic')).toMatchObject({ ready: true, covered: CORPUS.length, host: 'ollama' })
    expect(core.similarNodes(human, { node: '/projects/a/knowledge/passkey' }).measure).toBe('semantic')

    // 保管すると行も消える（ベクトルは本文と同じ機密度なので残さない）
    core.archiveNode(human, { ref: '/projects/a/knowledge/passkey', base_rev: 1, reason: 'test' })
    await core.similarity.syncSemantic()
    expect(repos.embeddings.loadVectors('fake-embed')).toHaveLength(CORPUS.length - 1)
  })

  it('公開のホストへ送るときは active で protected でないノードだけ、sec:private は送らない', async () => {
    const { provider, calls } = fakeProvider({ local: false })
    const { core } = setup({ provider })
    core.createNode(agent, { path: '/projects/a/knowledge/draft-note', kind: 'memory', tldr: '下書きのメモ', body: '下書き' })
    core.createNode(human, { path: '/projects/a/knowledge/private', kind: 'memory', status: 'active', tldr: '秘密の話', body: '内緒', tags: ['sec:private'] })
    let result = await core.similarity.syncSemantic(100)
    while (result.remaining > 0) result = await core.similarity.syncSemantic(100)
    const sent = calls.flat().join('\n')
    expect(sent).not.toContain('下書きのメモ')
    expect(sent).not.toContain('秘密の話')
    expect(sent).toContain('Web のログインはパスキーだけ')
  })

  it('送り先の URL を確かめる', () => {
    expect(() => checkEmbeddingUrl('http://ollama:11434/v1/embeddings', false)).not.toThrow()
    expect(() => checkEmbeddingUrl('http://192.168.1.10:11434/v1/embeddings', false)).not.toThrow()
    expect(() => checkEmbeddingUrl('http://api.example.com/v1/embeddings', true)).toThrow(/https/)
    expect(() => checkEmbeddingUrl('https://api.example.com/v1/embeddings', false)).toThrow(/SYNAPSTOR_EMBED_ALLOW_REMOTE/)
    expect(() => checkEmbeddingUrl('https://api.example.com/v1/embeddings', true)).not.toThrow()
    expect(() => checkEmbeddingUrl('https://user:pw@api.example.com/v1/embeddings', true)).toThrow()
    expect(() => checkEmbeddingUrl('file:///etc/passwd', true)).toThrow()
    expect(isPrivateHost('localhost')).toBe(true)
    expect(isPrivateHost('[::1]')).toBe(true)
    expect(isPrivateHost('8.8.8.8')).toBe(false)
    expect(isPrivateHost('nas.local')).toBe(true)
  })

  it('OpenAI 互換の応答を読み、正規化する。キーはエラー文に出さない', async () => {
    const requests: Array<{ body: string; auth: string | null; redirect: string | undefined }> = []
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      requests.push({ body: String(init?.body), auth: new Headers(init?.headers).get('authorization'), redirect: init?.redirect })
      return new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [3, 4] }] }), { status: 200 })
    }) as typeof fetch
    const provider = new OpenAICompatibleProvider({ url: 'http://ollama:11434/v1/embeddings', model: 'bge-m3', apiKey: 'sk-test-secret', documentPrefix: 'passage: ', fetch: fetchImpl })
    const vectors = await provider.embed(['a', 'b'], 'document')
    expect(Array.from(vectors[0]!)).toEqual([0.6000000238418579, 0.800000011920929])
    expect(Array.from(vectors[1]!)).toEqual([0, 1])
    expect(JSON.parse(requests[0]!.body)).toEqual({ model: 'bge-m3', input: ['passage: a', 'passage: b'] })
    expect(requests[0]!.auth).toBe('Bearer sk-test-secret')
    expect(requests[0]!.redirect).toBe('error')

    const failing = new OpenAICompatibleProvider({
      url: 'http://ollama:11434/v1/embeddings',
      model: 'bge-m3',
      apiKey: 'sk-test-secret',
      fetch: (async () => new Response('nope', { status: 401 })) as typeof fetch,
    })
    const error = (await failing.embed(['a'], 'document').then(() => null, (e: unknown) => e)) as Error
    expect(error.message).toContain('401')
    expect(error.message).not.toContain('sk-test-secret')

    // content-length を付けずに大きな応答を流されても、上限で読むのをやめる
    const chunk = new Uint8Array(1024 * 1024)
    let sent = 0
    const huge = new OpenAICompatibleProvider({
      url: 'http://ollama:11434/v1/embeddings',
      model: 'bge-m3',
      fetch: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              sent++
              if (sent > 64) controller.close()
              else controller.enqueue(chunk)
            },
          }),
          { status: 200 },
        )) as typeof fetch,
    })
    const tooBig = (await huge.embed(['a'], 'document').then(() => null, (e: unknown) => e)) as Error
    expect(tooBig.message).toContain('大きすぎ')
    expect(sent).toBeLessThan(40)
  })
})
