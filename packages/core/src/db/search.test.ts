import { formatSearchLine, isSynapstorError, LIMITS, parseActor, type SynapstorError } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { SynapstorCore } from '../service/core.js'
import { ManualClock } from '../util/clock.js'
import { estimateTokens } from '../util/tokens.js'
import { openSqliteRepositories } from './sqlite-repositories.js'

const human = parseActor('human:synaps')
const agent = parseActor('agent:claude-code')

function setup() {
  const clock = new ManualClock()
  const core = new SynapstorCore({ repos: openSqliteRepositories(':memory:'), clock, rateLimit: false })
  return { core, clock }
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

describe('search_index の絞り込み', () => {
  function seed() {
    const ctx = setup()
    const { core, clock } = ctx
    const make = (path: string, kind: string, tldr: string, tags: string[], status: 'draft' | 'active' = 'active', body = '本文') => {
      clock.advance(1000)
      return core.createNode(human, { path, kind, tldr, tags, status, body }).node
    }
    const auth = make('/architecture/auth', 'spec', 'OAuth と PKCE による認証フロー', ['domain:auth', 'lang:ts'])
    const token = make('/architecture/token', 'spec', 'トークンの暗号化保存', ['domain:auth', 'domain:crypto'], 'draft')
    const db = make('/architecture/db', 'adr', 'SQLite を採用する理由', ['domain:storage'])
    const memo = make('/memory/auth-notes', 'memory', '認証まわりの覚え書き', ['domain:auth'], 'active', 'PKCE の code_verifier は 43 文字以上')
    const deprecated = make('/old/auth', 'spec', '古い認証方式', ['domain:auth'])
    core.proposeMutation(human, { ref: deprecated.id, base_rev: 1, reason: '置き換え', status: 'deprecated' })
    return { ...ctx, auth, token, db, memo, deprecated }
  }

  it('kind・tags（AND）・status の既定・path_prefix', () => {
    const { core, auth, token, db, memo, deprecated } = seed()
    const ids = (input: Parameters<SynapstorCore['searchIndex']>[1]) => core.searchIndex(agent, input).items.map((i) => i.id).sort()

    expect(ids({ kind: 'spec' })).toEqual([auth.id, token.id].sort())
    expect(ids({ tags: ['domain:auth'] })).toEqual([auth.id, token.id, memo.id].sort())
    expect(ids({ tags: ['domain:auth', 'domain:crypto'] })).toEqual([token.id])
    expect(ids({ path_prefix: '/architecture' })).toEqual([auth.id, token.id, db.id].sort())
    expect(ids({ path_prefix: '/architecture/' })).toEqual([auth.id, token.id, db.id].sort())
    // 前方一致は段の単位（/arch は /architecture に当たらない）
    expect(ids({ path_prefix: '/arch' })).toEqual([])
    expect(ids({ status: ['deprecated'] })).toEqual([deprecated.id])
    expect(ids({ status: ['active'], tags: ['domain:auth'] })).toEqual([auth.id, memo.id].sort())
  })

  it('updated_since と missing_tag（名前空間 or タグ）で絞る', () => {
    const { core, auth, token, db, memo } = seed()
    const ids = (input: Parameters<SynapstorCore['searchIndex']>[1]) => core.searchIndex(agent, input).items.map((i) => i.id).sort()
    // seed は 1 件ごとに 1 秒進める。memo は 4 件目
    expect(ids({ updated_since: memo.updated_at })).toEqual([memo.id])
    expect(ids({ updated_since: '2000-01-01' }).length).toBe(4)
    expect(ids({ updated_since: '2100-01-01' })).toEqual([])
    expect(catchError(() => core.searchIndex(agent, { updated_since: 'yesterday-ish' })).code).toBe('VALIDATION_FAILED')
    // 名前空間（domain: が 1 つも無い）と、タグ 1 つ
    expect(ids({ missing_tag: 'lang:' })).toEqual([token.id, db.id, memo.id].sort())
    expect(ids({ missing_tag: 'domain:' })).toEqual([])
    expect(ids({ missing_tag: 'domain:auth' })).toEqual([db.id])
    // 他の絞り込みと重ねられ、ページ送りのカーソルにも効く
    expect(ids({ missing_tag: 'lang:', tags: ['domain:auth'] })).toEqual([token.id, memo.id].sort())
    const page1 = core.searchIndex(agent, { missing_tag: 'lang:', limit: 1 })
    expect(page1.next_cursor).not.toBeNull()
    expect(catchError(() => core.searchIndex(agent, { limit: 1, cursor: page1.next_cursor! })).code).toBe('VALIDATION_FAILED')
    expect(auth.id).toBeTruthy()
  })

  it('複数の語を AND で結んで 0 件なら、同じ絞り込みでの語ごとの件数を返す（OR には広げない）', () => {
    const { core } = seed()
    const none = core.searchIndex(agent, { query: '認証 リベース', path_prefix: '/architecture' })
    expect(none.items).toEqual([])
    // 「認証」は /architecture では auth の 1 件（/memory/auth-notes は絞り込みの外）
    expect(none.term_hits).toEqual([
      { term: '認証', hits: 1 },
      { term: 'リベース', hits: 0 },
    ])
    // ヒットがあるとき・語が 1 つのときは数えない
    expect(core.searchIndex(agent, { query: '認証 PKCE' }).term_hits).toBeUndefined()
    expect(core.searchIndex(agent, { query: 'リベース' }).term_hits).toBeUndefined()
  })

  it('3 文字以上は FTS（tldr を本文より上に）、2 文字以下は LIKE', () => {
    const { core, auth, memo } = seed()
    const hits = core.searchIndex(agent, { query: 'PKCE' }).items.map((i) => i.id)
    // auth は tldr に、memo は本文にだけ PKCE がある
    expect(hits).toEqual([auth.id, memo.id])
    expect(core.searchIndex(agent, { query: '認証フロー' }).items.map((i) => i.id)).toEqual([auth.id])
    // 2 文字（trigram の索引に乗らない）
    expect(core.searchIndex(agent, { query: '認証' }).items.map((i) => i.id).sort()).toEqual([auth.id, memo.id].sort())
    // 短い語と長い語の組み合わせ（両方を満たす）
    expect(core.searchIndex(agent, { query: '覚え PKCE' }).items.map((i) => i.id)).toEqual([memo.id])
    // FTS の構文を含んでも語句として扱う
    expect(core.searchIndex(agent, { query: 'OR "AND' }).items).toEqual([])
  })

  it('カーソルで重複なくページを辿れ、別の検索のカーソルは VALIDATION_FAILED', () => {
    const { core, clock } = setup()
    for (let i = 0; i < 25; i++) {
      clock.advance(1000)
      core.createNode(agent, { path: `/memory/n${String(i).padStart(2, '0')}`, kind: 'memory', tldr: `覚え書き ${i} 番目`, body: 'x' })
    }
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const page = core.searchIndex(agent, { query: '覚え書き', limit: 10, cursor })
      if (pages === 0) expect(page.total_est).toBe(25)
      seen.push(...page.items.map((i) => i.id))
      cursor = page.next_cursor ?? undefined
      pages++
    } while (cursor)
    expect(pages).toBe(3)
    expect(new Set(seen).size).toBe(25)

    const first = core.searchIndex(agent, { kind: 'memory', limit: 10 })
    expect(first.items[0]?.path).toBe('/memory/n24') // 語なしは新しい順
    const error = catchError(() => core.searchIndex(agent, { kind: 'spec', limit: 10, cursor: first.next_cursor! }))
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.extra.issues?.[0]?.path).toBe('cursor')
    expect(catchError(() => core.searchIndex(agent, { cursor: 'garbage!' })).code).toBe('VALIDATION_FAILED')
  })
})

/**
 * NFR-02: search_index 10 件で 1,500 トークン以下（decisions §12）。
 *
 * 見積もりは util/tokens.ts の estimateTokens（CJK 1 文字 = 1 トークン、それ以外 4 文字 = 1 トークン）。
 * 実際のトークナイザより多めに出る向きの見積もりなので、これで収まれば実機でも収まる。
 * tldr は実際にエージェントが書きそうな、英字の技術用語が混ざった長めの日本語にしている。
 */
const REALISTIC_TLDRS = [
  'OAuth 2.1 の認可コードフローで PKCE (S256) を必須にし、state は 1 回で消費する。アクセストークンは AES-256-GCM で暗号化して SQLite に保存し、リフレッシュトークンは 30 日でローテーションする。',
  'Web の Cookie は HttpOnly・SameSite=Strict。起動時に表示する 1 回限りのログイン URL でだけ発行し、セッション ID は SHA-256 で保存して timing-safe に比較する。スマホからは Tailscale 経由で接続する。',
  'search_index は FTS5 trigram で日本語を引き、2 文字以下は LIKE に落とす。bm25 の重みは tldr を最も高くし、結果は TSV 風の 1 行で返す。10 件で 1,500 トークンに収まることをテストで保証する。',
  'revisions は全文スナップショットの追記のみ。トリガで UPDATE と DELETE を止め、変えてよいのは提案の state 遷移だけにする。楽観ロックは整数の rev を base_rev と照合し、0 行更新なら REVISION_CONFLICT を返す。',
  'ミラーは DB から mirror/<path>.md への一方向。frontmatter のキー順を固定し、tmp に書いてから rename する。manifest の sha256 で差分だけを書き、archived になったノードのファイルは外す。双方向同期は Phase 2 で検討。',
  'MCP ツール名は [a-z0-9_] の 40 字以内、入力スキーマは共用体・$ref・additionalProperties を使わないフラットな形にする。Gemini CLI と Antigravity が拒否しないことを CI の互換検査で確かめる。',
  'エージェントが人の作った spec / adr や protected ノードを変えると、state=proposed の版として積まれる。人が Web の受信箱で承認・却下し、承認時に土台が head でなければ conflicted として扱う。',
  'report_status は session / project / app を対象に start・update・end を受ける。sessions は版管理しない軽量テーブルで、last_seen_at から 15 分経つとダッシュボードで「停止?」と表示する。',
  'markdown-core は vellum の useMarkdown.ts をコピーして Vue 依存を外したもの。脚注・自動リンク・3 列以上の表の往復を直し、GFM の例文で往復テストを固定する。コピー元の commit は VELLUM.md に残す。',
  'better-sqlite3 が読み込めない環境では Node.js 組み込みの node:sqlite に切り替える。WAL・foreign_keys=ON・busy_timeout を接続ごとに設定し、書き込みは BEGIN IMMEDIATE で始めて SQLITE_BUSY を避ける。',
]

describe('NFR-02 トークン予算', () => {
  it('長い日本語の tldr とタグ 6 個の 10 件が 1,500 トークン以下', () => {
    const { core } = setup()
    const tags = ['domain:auth', 'layer:backend', 'lang:typescript', 'status:review', 'priority:high', 'team:platform']
    REALISTIC_TLDRS.forEach((tldr, i) => {
      // tldr の上限（200 字）いっぱいまで伸ばす。150 字で切られる前の長さを最悪側に寄せるため
      const long = Array.from(`${tldr}${'補足の説明が続く。'.repeat(20)}`).slice(0, LIMITS.tldrMaxChars).join('')
      core.createNode(agent, {
        path: `/architecture/decisions/topic-${String(i).padStart(2, '0')}-design-notes`,
        kind: 'spec',
        tldr: long,
        tags,
        body: '本文',
      })
    })
    const result = core.searchIndex(agent, { limit: 10 })
    expect(result.items).toHaveLength(10)
    const text = result.items.map(formatSearchLine).join('\n')
    const tokens = estimateTokens(text)
    console.info(`[NFR-02] search_index 10 件: ${Array.from(text).length} 字, 見積もり ${tokens} トークン`)
    expect(tokens).toBeLessThanOrEqual(1500)
  })

  it('見積もりの規則: CJK は 1 字 1 トークン、それ以外は 4 字 1 トークン（切り上げ）', () => {
    expect(estimateTokens('認証フロー')).toBe(5)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('abcde')).toBe(2)
    expect(estimateTokens('「認証」abc')).toBe(5)
  })
})

describe('NFR-01 search_index の速さ', () => {
  it('1,000 ノードで 50ms 未満', () => {
    const { core } = setup()
    const words = ['認証', 'トークン', '検索', 'ミラー', '版管理', 'セッション', 'プラグイン', 'ダッシュボード', 'ガバナンス', '同期']
    core.repos.transaction(() => {
      for (let i = 0; i < 1000; i++) {
        const w = words[i % words.length]!
        core.createNode(agent, {
          path: `/bench/${w}/n${i}`,
          kind: i % 3 === 0 ? 'spec' : 'memory',
          tldr: `${w}についての設計メモ ${i}。${words[(i * 7) % words.length]}との関係も書く。`,
          tags: [`domain:${i % 10}`, `team:${i % 4}`],
          body: `# ${w}\n\n${`${w}の詳細な説明。`.repeat(30)}\n\n## 関連\n\n${words[(i * 3) % words.length]}を参照。\n`,
        })
      }
    })
    const queries = [
      { query: '設計メモ' },
      { query: 'ダッシュボード', kind: 'spec' },
      { query: '認証', tags: ['domain:0'] },
      { tags: ['domain:3', 'team:1'] },
      { path_prefix: '/bench/検索', limit: 25 },
    ]
    for (const q of queries) core.searchIndex(agent, q) // prepare と初回のキャッシュを温める
    const timings: number[] = []
    for (let round = 0; round < 5; round++) {
      for (const q of queries) {
        const start = performance.now()
        const result = core.searchIndex(agent, q)
        timings.push(performance.now() - start)
        expect(result.items.length).toBeGreaterThan(0)
      }
    }
    timings.sort((a, b) => a - b)
    const median = timings[Math.floor(timings.length / 2)]!
    const p95 = timings[Math.floor(timings.length * 0.95)]!
    console.info(`[NFR-01] 1,000 ノード: median ${median.toFixed(2)}ms, p95 ${p95.toFixed(2)}ms`)
    // 遅い CI でだけ落ちるのを避けたいときは SYNAPSTOR_PERF_WARN_ONLY=1 で警告に留める
    if (process.env.SYNAPSTOR_PERF_WARN_ONLY && p95 >= 50) {
      console.warn(`[NFR-01] p95 ${p95.toFixed(2)}ms が 50ms を超えました（警告のみ）`)
      return
    }
    expect(p95).toBeLessThan(50)
  }, 60_000)
})

describe('木の段（GET /api/tree）と lookup', () => {
  function seed() {
    const ctx = setup()
    const make = (path: string, status: 'draft' | 'active' = 'active') => {
      ctx.clock.advance(1000)
      return ctx.core.createNode(human, { path, kind: 'memory', tldr: path, status, body: '本文' }).node
    }
    return { ...ctx, make }
  }

  it('100 件を超えても全部の段を返し、子孫の数を数える', () => {
    const { core, make } = seed()
    for (let i = 0; i < 150; i++) make(`/bulk/n${String(i).padStart(3, '0')}`)
    make('/bulk')
    make('/solo', 'draft')

    const top = core.listTree(human, {})
    expect(top.parent).toBe('')
    expect(top.total).toBe(152)
    expect(top.children.map((child) => [child.name, child.descendants, child.node?.path ?? null])).toEqual([
      ['bulk', 150, '/bulk'],
      ['solo', 0, '/solo'],
    ])

    const bulk = core.listTree(human, { parent: '/bulk/' })
    expect(bulk.parent).toBe('/bulk')
    expect(bulk.children).toHaveLength(150)
    expect(bulk.children[0]?.path).toBe('/bulk/n000')
  })

  it('ノードの無い段も出し、保管済みは数えない。前方一致は段の境目で切る', () => {
    const { core, make } = seed()
    make('/a/b/c')
    make('/a/b/d')
    const gone = make('/a/x')
    make('/ab')
    core.archiveNode(human, { ref: gone.id, base_rev: gone.rev, reason: '不要' })

    const a = core.listTree(human, { parent: '/a' })
    expect(a.children.map((child) => [child.name, child.descendants, child.node])).toEqual([['b', 2, null]])
    expect(core.listTree(human, {}).total).toBe(3)
  })

  it('かな漢字の段でも名前を切り出せる', () => {
    const { core, make } = seed()
    make('/設計/認証/トークン')
    const child = core.listTree(human, { parent: '/設計' }).children[0]
    expect(child).toMatchObject({ name: '認証', path: '/設計/認証', descendants: 1, node: null })
  })

  it('status で絞ると、段の子・子孫の数・総数が絞った値になり、合うものの無い段は出ない', () => {
    const { core, make } = seed()
    make('/p/live')
    const old = make('/p/old')
    make('/p/draft', 'draft')
    const onlyOld = make('/only-old/x')
    make('/only-live/y')
    const parent = make('/p')
    const retire = (node: { id: string; rev: number }) => {
      core.proposeMutation(human, { ref: node.id, base_rev: node.rev, reason: '終わった', status: 'deprecated', tags: ['lifecycle:done'] })
    }
    retire(old)
    retire(onlyOld)
    retire(parent)

    // 既定（未指定）は draft + active + deprecated 全部で、これまでと同じ
    const all = core.listTree(human, {})
    expect(all.total).toBe(6)
    expect(all.children.map((child) => [child.name, child.descendants])).toEqual([['only-live', 1], ['only-old', 1], ['p', 3]])
    expect(core.listTree(human, { status: 'draft,active,deprecated' })).toEqual(all)

    // 引退を隠す: 引退だけの段は消え、p の下の件数は 2。p 自身（引退）は node: null の段として残る
    const hidden = core.listTree(human, { status: 'draft,active' })
    expect(hidden.total).toBe(3)
    expect(hidden.children.map((child) => [child.name, child.descendants, child.node?.path ?? null])).toEqual([['only-live', 1, null], ['p', 2, null]])
    expect(core.listTree(human, { parent: '/p', status: 'draft,active' }).children.map((child) => child.name)).toEqual(['draft', 'live'])

    // 引退だけ・下書きだけ・両方
    const only = core.listTree(human, { status: 'deprecated' })
    expect(only.total).toBe(3)
    expect(only.children.map((child) => [child.name, child.descendants, child.node?.path ?? null])).toEqual([['only-old', 1, null], ['p', 1, '/p']])
    expect(core.listTree(human, { status: 'draft' }).children.map((child) => [child.name, child.descendants])).toEqual([['p', 1]])
    expect(core.listTree(human, { status: 'draft,deprecated' }).total).toBe(4)
  })

  it('status は空・archived・知らない値を拒む', () => {
    const { core } = seed()
    for (const status of ['', 'archived', 'draft,archived', 'nope']) {
      expect(catchError(() => core.listTree(human, { status })).code).toBe('VALIDATION_FAILED')
    }
  })

  it('不正な parent は VALIDATION_FAILED', () => {
    const { core } = seed()
    expect(catchError(() => core.listTree(human, { parent: '/Bad' })).code).toBe('VALIDATION_FAILED')
  })

  it('lookup はパスと id の両方で引き、保管済みと無いものは返さない', () => {
    const { core, make } = seed()
    const one = make('/one')
    const two = make('/two')
    const gone = make('/gone')
    core.archiveNode(human, { ref: gone.id, base_rev: gone.rev, reason: '不要' })

    const found = core.lookupNodes(agent, { paths: '/one,/missing,/gone', ids: two.id })
    expect(found.items.map((item) => item.id).sort()).toEqual([one.id, two.id].sort())
    expect(core.lookupNodes(agent, {}).items).toEqual([])
  })
})
