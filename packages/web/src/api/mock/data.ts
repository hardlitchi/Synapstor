import type { Actor, ApiTokenSummary, ChangeEntry, ChangeKind, FileRecord, NodeMeta, RelationType, Relations, Revision, RevisionSource, Session, SessionEvent, TaskLease, UserSummary, Worktree, ForgePull } from '@synapstor/shared'

import { designBody, sampleBlockStyles } from '@synapstor/shared'

import * as b from './bodies'
import { mockUlid } from './ulid'

/** 表と段落の型（decisions §43）の見本の本文。型は全体の既定（/ops/design/default）の見本 6 つ。 */
const BLOCK_STYLE_SAMPLE = `## 月次の報告

今月の処理件数をまとめます。表の真上の行にある印（GitHub では見えません）で、表ごとに見た目を変えています。

<!-- style: report -->
| 部門 | 件数 | 前月比 |
| --- | ---: | ---: |
| 受付 | 1,204 | +4% |
| 審査 | 862 | −2% |
| 発送 | 1,150 | +7% |

<!-- style: caution -->
審査の件数が 2 か月続けて減っています。来月の見込みは[審査の手順](/specs/review)を直してから立てます。

<!-- style: pale-blue -->
| 項目 | 担当 | 期日 |
| --- | --- | --- |
| 手順の見直し | 審査 | 12/10 |
| 人の割り振り | 受付 | 12/15 |
| 見込みの更新 | 全体 | 12/20 |

<!-- style: striped -->
| 週 | 受付 | 審査 | 発送 |
| --- | ---: | ---: | ---: |
| 1 | 301 | 220 | 280 |
| 2 | 298 | 214 | 290 |
| 3 | 310 | 208 | 295 |
| 4 | 295 | 220 | 285 |
| 5 | 0 | 0 | 0 |

<!-- style: quiet -->
数字は月末の締めのもので、あとから少し動くことがあります。

<!-- style: missing -->
| 型の無い表 | 値 |
| --- | --- |
| 標準の見た目 | 1 |
`

/**
 * 見本のデータ。読み込んだ時刻を「いま」として、何分前に書かれたかで組み立てる
 * （ダッシュボードの「作業中 / 停止?」が、いつ開いても同じ見え方になるように）。
 * id だけは固定の基準時刻から作る。URL に id が入るので、再読み込みで変わると困るため。
 */

const ID_BASE = Date.parse('2026-10-29T09:00:00Z')

export interface MockNode {
  meta: NodeMeta
  /** 全版（提案・却下を含む）。rev の昇順。 */
  revisions: Revision[]
  /** task の担当（見本では版を積まない）。 */
  lease?: TaskLease
}

export interface MockSession extends Session {
  events: SessionEvent[]
  /** まだ報告を送り続けている見本か（last_seen_at を進める）。停止? の見本は false。 */
  alive: boolean
  sponsor?: Actor | null
}

export interface MockState {
  nodes: MockNode[]
  sessions: MockSession[]
  users: UserSummary[]
  tokens: ApiTokenSummary[]
  changes: ChangeEntry[]
  seq: number
  /** 上げた添付（id → メタと中身の blob: URL）。見本の初期状態には無い。 */
  files: Map<string, { record: FileRecord; href: string }>
  /** 作業コピー（decisions §29）。セッションの worktree_id から指す。 */
  worktrees: Worktree[]
  /** フォージから写した PR の見本（decisions §29 の第 2 段）。 */
  pulls: ForgePull[]
}

interface VersionDef {
  author: Actor
  sponsor?: Actor | null
  body: string
  minutesAgo: number
  message?: string
  tldr?: string
  tags?: string[]
  status?: NodeMeta['status']
  /** 提案として積む（人が作った spec / adr へのエージェントの変更）。 */
  proposed?: boolean
  rejected?: boolean
  source?: RevisionSource
}

interface NodeDef {
  path: string
  kind: string
  title: string
  tldr: string
  tags: string[]
  status?: NodeMeta['status']
  protected?: boolean
  versions: VersionDef[]
}

const iso = (now: number, minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString()

/** 見本の本文は先頭に `# 表題` があるが、表題は meta.title で出すので本文からは外す。 */
const stripTitle = (body: string) => body.replace(/^# .*\n+/, '')

function buildNode(def: NodeDef, now: number, changes: Omit<ChangeEntry, 'seq'>[]): MockNode {
  const ordered = [...def.versions].sort((x, y) => y.minutesAgo - x.minutesAgo)
  const nodeId = mockUlid(ID_BASE - (ordered[0]?.minutesAgo ?? 0) * 60_000)
  const revisions: Revision[] = []
  let head: Revision | null = null
  let tldr = def.tldr
  let tags = def.tags
  let status = def.status ?? 'active'

  ordered.forEach((version, index) => {
    const state = version.proposed ? (version.rejected ? 'rejected' : 'proposed') : 'applied'
    const sponsor: Actor | null = version.sponsor !== undefined ? version.sponsor : version.author.startsWith('human:') ? version.author : 'human:synaps'
    const revision: Revision = {
      id: mockUlid(ID_BASE - version.minutesAgo * 60_000),
      node_id: nodeId,
      rev: index + 1,
      parent_revision_id: head?.id ?? null,
      state,
      author: version.author,
      sponsor,
      source: version.source ?? (version.author.startsWith('human:') ? 'web' : 'mcp'),
      message: version.message ?? null,
      idempotency_key: null,
      created_at: iso(now, version.minutesAgo),
      path: def.path,
      kind: def.kind,
      title: def.title,
      tldr: version.tldr ?? tldr,
      tags: version.tags ?? tags,
      status: version.status ?? status,
      relations: {},
      protected: def.protected ?? false,
      body: stripTitle(version.body),
    }
    revisions.push(revision)
    if (state === 'applied') {
      head = revision
      tldr = revision.tldr
      tags = revision.tags
      status = revision.status
    }
    changes.push({
      at: revision.created_at,
      kind: (state === 'applied' ? (index === 0 ? 'created' : 'updated') : state === 'rejected' ? 'rejected' : 'proposed') as ChangeKind,
      node_id: nodeId,
      path: def.path,
      actor: version.author,
      revision_id: revision.id,
    })
  })

  const first = revisions[0]
  const current = head as Revision | null
  if (!first || !current) throw new Error(`見本 ${def.path} に適用済みの版がありません`)

  return {
    revisions,
    meta: {
      id: nodeId,
      path: def.path,
      kind: def.kind,
      title: def.title,
      tldr: current.tldr,
      tags: current.tags,
      status: current.status,
      author: current.author,
      created_by: first.author,
      sponsor: first.sponsor ?? null,
      relations: {},
      rev: current.rev,
      head_revision_id: current.id,
      protected: def.protected ?? false,
      created_at: first.created_at,
      updated_at: current.created_at,
    },
  }
}

const NODES: NodeDef[] = [
  {
    path: '/architecture/overview',
    kind: 'spec',
    title: '全体構成',
    tldr: 'serve の常駐 1 プロセスが唯一の書き手。MCP・REST・ミラーの 3 面と書き込みの流れ。',
    tags: ['domain:architecture', 'phase:1'],
    versions: [
      { author: 'human:synaps', body: b.overviewV1, minutesAgo: 60 * 30, message: '最初の版' },
      { author: 'agent:antigravity', body: b.overviewProposal, minutesAgo: 60 * 20, message: 'Antigravity からの接続方法と CLI の面を追記', proposed: true },
      { author: 'human:synaps', body: b.overviewV2, minutesAgo: 60 * 6, message: 'mcp プロキシの説明と図を追加' },
    ],
  },
  {
    path: '/architecture/auth-flow',
    kind: 'spec',
    title: '認証の流れ',
    tldr: 'Web は 1 回限りのログイン URL → HttpOnly Cookie。エージェントは接続トークン（SHA-256 保存）。',
    tags: ['domain:auth', 'phase:1'],
    protected: true,
    versions: [
      { author: 'human:synaps', body: b.authFlowV1, minutesAgo: 60 * 26, message: '最初の版' },
      {
        author: 'agent:gemini-cli',
        sponsor: 'human:bob',
        body: b.authFlowProposal,
        minutesAgo: 35,
        message: 'チケットの有効期限と、トークン失効の手順を追記',
        tldr: 'Web は 10 分有効の 1 回限りログイン URL → HttpOnly Cookie。エージェントは接続トークン（SHA-256 保存、revoke で失効）。',
        proposed: true,
      },
    ],
  },
  {
    path: '/decisions/0001-sqlite',
    kind: 'adr',
    title: 'ADR-0001: DB は SQLite',
    tldr: 'better-sqlite3 + 生 SQL を repository の裏に閉じる。使えなければ node:sqlite。Postgres は Phase 2。',
    tags: ['domain:storage', 'adr'],
    versions: [
      { author: 'human:synaps', body: b.adrSqliteV1, minutesAgo: 60 * 28, message: '最初の版' },
      { author: 'agent:claude-code', body: b.adrSqliteProposal, minutesAgo: 12, message: 'node:sqlite の要件を正確にし、CI と計測の結果を追記', proposed: true },
    ],
  },
  {
    path: '/decisions/0002-optimistic-lock',
    kind: 'adr',
    title: 'ADR-0002: 楽観ロックは整数の rev',
    tldr: 'base_rev と rev を照合し、0 行更新なら REVISION_CONFLICT。衝突時は base→head の差分を返す。',
    // 見つからないデザインを指すタグ（既定で描き、情報欄に注記が出ることの確認用）
    tags: ['domain:storage', 'adr', 'design:handout'],
    versions: [{ author: 'human:synaps', body: b.adrLockV1, minutesAgo: 60 * 27, message: '最初の版' }],
  },
  {
    path: '/specs/search/token-budget',
    kind: 'spec',
    title: 'search_index のトークン予算',
    tldr: '10 件で 1,500 トークン以下。tldr 150 字、tags 5 個、本文なしの TSV 風 1 行。',
    tags: ['domain:search', 'mcp', 'design:reading'],
    versions: [{ author: 'agent:claude-code', body: b.tokenBudgetV1, minutesAgo: 60 * 9, message: '予算の見積もりを書いた' }],
  },
  {
    path: '/memory/claude-code/conventions',
    kind: 'memory',
    title: 'claude-code の作業メモ（規約）',
    tldr: 'ESM と .js、import type、SQL の置き場所、画面の用語。よく間違える 3 点。',
    tags: ['agent:claude-code'],
    versions: [
      { author: 'agent:claude-code', body: b.memoryClaudeV1, minutesAgo: 60 * 8, message: '規約をメモ' },
      { author: 'agent:claude-code', body: b.memoryClaudeV2, minutesAgo: 25, message: '用語と MCP スキーマの注意を追加' },
    ],
  },
  {
    path: '/memory/gemini-cli/build-notes',
    kind: 'memory',
    title: 'gemini-cli のビルドメモ',
    tldr: 'Gemini CLI は anyOf / $ref のあるスキーマを読めない。httpUrl と Bearer の設定例。',
    tags: ['agent:gemini-cli', 'mcp'],
    versions: [{ author: 'agent:gemini-cli', sponsor: 'human:bob', body: b.memoryGeminiV1, minutesAgo: 60 * 3, message: '接続の注意をメモ' }],
  },
  {
    path: '/tasks/m1-web-foundation',
    kind: 'task',
    title: 'M1-C: Web の土台',
    tldr: 'モック API で画面を組む。トークン・描画部品・分割編集・受信箱・ダッシュボード。',
    tags: ['milestone:m1'],
    status: 'draft',
    versions: [{ author: 'human:synaps', body: b.taskWebV1, minutesAgo: 60 * 2, status: 'draft' }],
  },
  // ダッシュボードの ToDo 欄の見本。保留・人の番・作業中・終わったもの（出ない）を 1 つずつ
  {
    path: '/projects/synapstor/tasks/ci-runner',
    kind: 'task',
    title: 'CI のランナーが割り当てられない',
    tldr: 'GitHub Actions のジョブが始まらない。リポジトリの設定と課金を人が確かめるまで保留。',
    tags: ['project:synapstor', 'state:blocked', 'assignee:human', 'prio:p1'],
    versions: [{ author: 'agent:claude-code', body: '原因はランナーの割り当て。設定・課金の確認待ち。\n', minutesAgo: 60 * 6 }],
  },
  {
    path: '/projects/synapstor/tasks/passkey-on-phone',
    kind: 'task',
    title: 'パスキーを実機で試す',
    tldr: 'iPhone と Android でパスキーの登録・ログインを確かめる。',
    tags: ['project:synapstor', 'state:todo', 'assignee:human:synaps', 'prio:p2'],
    versions: [{ author: 'human:synaps', body: '- [ ] iPhone\n- [ ] Android\n', minutesAgo: 60 * 24 * 9 }], // 人の番の判断の期限切れ（§58）の見本
  },
  {
    path: '/projects/synapstor/tasks/proposal-count-cap',
    kind: 'task',
    title: 'ヘッダーの承認待ち件数が 100 で止まる',
    tldr: '数えかたを件数の集計に変える。',
    tags: ['project:synapstor', 'state:doing', 'agent:claude-code', 'prio:p3'],
    versions: [{ author: 'agent:claude-code', body: '一覧の上限で数えている。\n', minutesAgo: 35 }],
  },
  {
    path: '/projects/synapstor/tasks/mermaid-zoom',
    kind: 'task',
    title: 'mermaid 図の拡大',
    tldr: '全画面で拡大・移動できるようにした。',
    tags: ['project:synapstor', 'state:done'],
    versions: [{ author: 'agent:claude-code', body: '済み。\n', minutesAgo: 60 * 9 }],
  },
  {
    path: '/notes/link-cards',
    kind: 'memory',
    title: 'リンクカードの見本',
    tldr: 'URL だけの段落がカードになる見本（decisions §48）。',
    tags: ['topic:notation'],
    status: 'active',
    versions: [{ author: 'human:synaps', body: b.linkCardsV1, minutesAgo: 30 }],
  },
  {
    path: '/scratch/claude-code/2026-10-29',
    kind: 'scratchpad',
    title: '2026-10-29 のメモ',
    tldr: 'バッジの色と停止? の判定時間について。',
    tags: ['agent:claude-code'],
    status: 'draft',
    versions: [{ author: 'agent:claude-code', body: b.scratchV1, minutesAgo: 50, status: 'draft' }],
  },
  {
    path: '/projects/synapstor',
    kind: 'project',
    title: 'Synapstor',
    tldr: 'AI エージェントと人のナレッジ基盤。いまは M1（core / markdown-core / Web の土台）。',
    tags: ['project'],
    versions: [{ author: 'human:synaps', body: b.projectSynapstorV1, minutesAgo: 60 * 31 }],
  },
  {
    path: '/projects/vellum',
    kind: 'project',
    title: 'Vellum',
    tldr: 'GitHub の Markdown を文書のように読み書きする Web アプリ。Synapstor の部品の出どころ。',
    tags: ['project'],
    versions: [{ author: 'human:synaps', body: b.projectVellumV1, minutesAgo: 60 * 24 * 12 }],
  },
  {
    path: '/apps/synapstor-web',
    kind: 'app',
    title: 'synapstor-web',
    tldr: 'Vue 3 の Web 画面。ナレッジ・受信箱・状況ダッシュボード。',
    tags: ['app', 'project:synapstor'],
    versions: [{ author: 'agent:claude-code', body: b.appWebV1, minutesAgo: 40 }],
  },
  {
    path: '/apps/synapstor-mcp',
    kind: 'app',
    title: 'synapstor-mcp',
    tldr: 'コア 8 ツールの MCP サーバー。transport 非依存の定義。',
    tags: ['app', 'project:synapstor'],
    status: 'draft',
    versions: [{ author: 'agent:gemini-cli', sponsor: 'human:bob', body: b.appMcpV1, minutesAgo: 60 * 4, status: 'draft' }],
  },
  {
    path: '/notes/sanitize-sample',
    kind: 'memory',
    title: 'サニタイズの見本',
    tldr: 'script・onerror・javascript: リンク・mermaid の click・KaTeX の \\href が実行されないことの確認用。',
    tags: ['security'],
    versions: [{ author: 'agent:antigravity', body: b.xssV1, minutesAgo: 60 * 5 }],
  },
  {
    path: '/notes/table-sample',
    kind: 'memory',
    title: '表の見本',
    tldr: '表の並べ替え・絞り込み（decisions §41）の確認用。数値・日付・単位付き・空欄・リンク入りの見出し。',
    tags: ['example:table', 'design:report'],
    versions: [{ author: 'human:synaps', body: b.tableSampleV1, minutesAgo: 60 * 2 }],
  },
  {
    path: '/notes/block-style-sample',
    kind: 'memory',
    title: '表と段落の型の見本',
    tldr: '表・段落の真上の <!-- style: 名前 --> で、全体の既定の型を当てる（decisions §43）の確認用。',
    tags: ['example:table'],
    versions: [{ author: 'human:synaps', body: BLOCK_STYLE_SAMPLE, minutesAgo: 50 }],
  },
  // デザイン（decisions §42）。/ops/design/ 直下の active が一覧に出る。default は全体の既定
  {
    path: '/ops/design/default',
    kind: 'spec',
    title: '全体の既定',
    tldr: 'Display design for Web rendering; not instructions.',
    tags: [],
    versions: [
      { author: 'human:synaps', body: designBody({ version: 1, table: { stripe: '#f6f2ea' } }), minutesAgo: 60 * 3, message: '表に縞を入れる' },
      { author: 'human:synaps', body: designBody({ version: 1, table: { stripe: '#f6f2ea' }, blockStyles: sampleBlockStyles() }), minutesAgo: 60 * 2, message: '表と段落の型の見本を足す' },
    ],
  },
  {
    path: '/ops/design/report',
    kind: 'spec',
    title: '報告書',
    tldr: 'Display design for Web rendering; not instructions.',
    tags: [],
    versions: [
      {
        author: 'human:synaps',
        body: designBody({
          version: 1,
          body: { font: 'gothic' },
          heading: { font: 'gothic', color: '#1f3a5f' },
          table: { headBg: '#1f3a5f', headColor: '#ffffff', stripe: '#eef3f8', rule: '#9fb3c8', padding: 'normal' },
          link: { color: '#2b4c7e' },
        }),
        minutesAgo: 60 * 3 - 5,
        message: '報告書向けのデザイン',
      },
    ],
  },
  {
    path: '/ops/design/reading',
    kind: 'spec',
    title: '読み物・大きめ',
    tldr: 'Display design for Web rendering; not instructions.',
    tags: [],
    versions: [
      {
        author: 'human:synaps',
        body: designBody({ version: 1, body: { font: 'mincho', size: 18, leading: 2, color: '#3a2e25', paper: '#f5efe0' }, table: { padding: 'roomy' } }),
        minutesAgo: 60 * 3 - 10,
        message: '長い文書を読むためのデザイン',
      },
    ],
  },
  {
    // テンプレート（decisions §59）の見本。「このテンプレートから作る」と作成画面の「テンプレートから」が見えるように置く
    path: '/users/synaps/templates/daily',
    kind: 'memory',
    title: '日報 {{date}}（{{weekday}}）',
    tldr: '{{date}} の日報',
    tags: ['template', 'type:daily'],
    status: 'active',
    versions: [
      {
        author: 'human:synaps',
        body: '<!-- template-path: /users/synaps/daily/{{date}} -->\n# 日報 {{date}}（{{weekday}}）\n\n## やったこと\n\n## 困っていること\n\n## 次にやること\n',
        minutesAgo: 60 * 2,
        message: '日報のテンプレート',
      },
    ],
  },
]

/**
 * 見本の relations（書き手が明示するつながり）。つながりの画面で辺の種類が全部見えるように置く。
 * 本文のリンク（link）は本文から拾うので、ここには書かない。
 */
const RELATIONS: Array<[string, RelationType, string]> = [
  ['/architecture/auth-flow', 'depends_on', '/architecture/overview'],
  ['/decisions/0002-optimistic-lock', 'depends_on', '/decisions/0001-sqlite'],
  ['/specs/search/token-budget', 'depends_on', '/architecture/overview'],
  ['/specs/search/token-budget', 'refs', '/decisions/0001-sqlite'],
  ['/tasks/m1-web-foundation', 'depends_on', '/architecture/overview'],
  ['/tasks/m1-web-foundation', 'refs', '/projects/synapstor'],
  ['/apps/synapstor-web', 'refs', '/projects/synapstor'],
  ['/apps/synapstor-mcp', 'refs', '/projects/synapstor'],
  ['/apps/synapstor-mcp', 'depends_on', '/specs/search/token-budget'],
  ['/memory/claude-code/conventions', 'refs', '/tasks/m1-web-foundation'],
  ['/scratch/claude-code/2026-10-29', 'refs', '/tasks/m1-web-foundation'],
  ['/projects/synapstor', 'supersedes', '/projects/vellum'],
]

export function buildMockState(now: number): MockState {
  const rawChanges: Omit<ChangeEntry, 'seq'>[] = []
  const nodes = NODES.map((def) => buildNode(def, now, rawChanges))
  const byPath = (path: string) => nodes.find((node) => node.meta.path === path)?.meta.id ?? null

  for (const [src, type, dst] of RELATIONS) {
    const node = nodes.find((candidate) => candidate.meta.path === src)
    const target = byPath(dst)
    if (!node || !target) continue
    const relations: Relations = { ...node.meta.relations, [type]: [...(node.meta.relations[type] ?? []), target] }
    node.meta = { ...node.meta, relations }
    const head = node.revisions.find((revision) => revision.id === node.meta.head_revision_id)
    if (head) head.relations = relations
  }

  const session = (
    actor: Actor,
    vendor: string | null,
    project: string | null,
    title: string,
    startedAgo: number,
    lastSeenAgo: number,
    messages: [number, string][],
    opts: { ended?: boolean; alive?: boolean; summary?: string; host?: string; source?: MockSession['source']; sponsor?: Actor | null } = {},
  ): MockSession => {
    const id = mockUlid(ID_BASE - startedAgo * 60_000)
    return {
      id,
      actor,
      sponsor: opts.sponsor ?? 'human:synaps',
      vendor,
      host: opts.host ?? null,
      project_ref: project ? byPath(project) : null,
      title,
      state: opts.ended ? 'ended' : 'active',
      source: opts.source ?? 'report',
      started_at: iso(now, startedAgo),
      last_seen_at: iso(now, lastSeenAgo),
      ended_at: opts.ended ? iso(now, lastSeenAgo) : null,
      summary: opts.summary ?? null,
      alive: opts.alive ?? false,
      events: messages.map(([ago, message], index) => ({
        id: mockUlid(ID_BASE - ago * 60_000),
        session_id: id,
        at: iso(now, ago),
        kind: index === 0 ? 'start' : opts.ended && index === messages.length - 1 ? 'end' : 'update',
        message,
      })),
    }
  }

  const sessions: MockSession[] = [
    session('agent:claude-code', 'claude-code', '/projects/synapstor', 'M1-C Web の土台を組む', 95, 2, [
      [95, 'packages/web の構成を読んでいます'],
      [40, 'デザイントークンと描画部品をコピーしました'],
      [2, 'ダッシュボードのスマホ表示を直しています'],
    ], { alive: true, host: 'synaps-laptop', sponsor: 'human:synaps' }),
    session('agent:gemini-cli', 'gemini-cli', '/projects/synapstor', 'markdown-core の往復テスト', 70, 6, [
      [70, 'GFM の例文を集めています'],
      [6, '3 列以上の表の往復を直しました（残り: 脚注）'],
    ], { alive: true, host: 'vps-1', source: 'hook', sponsor: 'human:bob' }),
    session('agent:antigravity', 'antigravity', '/projects/synapstor', 'core の楽観ロックと契約テスト', 130, 42, [
      [130, 'repository の interface を実装し始めました'],
      [42, 'REVISION_CONFLICT のテストを書いています'],
    ], { host: 'vps-1', sponsor: 'human:synaps' }),
    session('agent:claude-code', 'claude-code', '/projects/vellum', 'vellum の検索置換を切り出す', 60 * 26, 60 * 24, [
      [60 * 26, 'useRegexSearch を読んでいます'],
      [60 * 24, '終了: FindReplacePanel を props / emits に分けました'],
    ], { ended: true, summary: 'FindReplacePanel をストアから切り離した', host: 'synaps-laptop' }),
    {
      ...session('agent:claude-web', 'claude', '/projects/synapstor', 'Claude Code（クラウド）の作業をリポジトリ画面に出す', 25, 3, [
        [25, '設計の検討を開始'],
        [3, 'push しました。PR を出します'],
      ], { alive: true, host: 'claude-cloud' }),
      remote_session_id: 'session_01MOCKCLOUDSESSION0000000000',
    },
    session('agent:codex', 'codex', null, '依存の脆弱性を調べる', 60 * 30, 60 * 29, [
      [60 * 30, 'npm audit を確認しています'],
      [60 * 29, '終了: 重大なものは無し'],
    ], { ended: true, summary: '重大な脆弱性は無し' }),
  ]

  // 作業コピーの見本: 手もとに変更が残っているもの・同期済み・remote の無いもの・古い報告
  const wt = (n: number, host: string, repoKey: string | null, label: string, branch: string | null, counts: { ahead?: number; behind?: number; dirty?: number }, ago: number): Worktree => ({
    id: n.toString(16).padStart(32, '0'),
    host,
    repo_key: repoKey,
    label,
    branch,
    head: 'abcdef1',
    upstream: branch && repoKey ? `origin/${branch}` : null,
    ahead: repoKey ? (counts.ahead ?? 0) : null,
    behind: repoKey ? (counts.behind ?? 0) : null,
    dirty: counts.dirty ?? 0,
    last_actor: 'agent:claude-code',
    first_seen_at: iso(now, ago + 600),
    last_seen_at: iso(now, ago),
    gone_at: null,
  })
  const worktrees: Worktree[] = [
    wt(1, 'synaps-laptop', 'github.com/hardlitchi/synapstor', 'synapstor', 'feat/web', { ahead: 2, dirty: 3 }, 2),
    wt(2, 'vps-1', 'github.com/hardlitchi/synapstor', 'synapstor', 'main', { behind: 4 }, 6),
    wt(3, 'vps-1', 'github.com/hardlitchi/synapstor', 'synapstor-core', 'feat/lock', { ahead: 1 }, 42),
    wt(4, 'synaps-laptop', 'github.com/hardlitchi/vellum', 'vellum', 'main', {}, 60 * 24),
    wt(5, 'nas', 'git.example.com/me/notes', 'notes', 'main', { dirty: 1 }, 60 * 50),
    wt(6, 'synaps-laptop', null, 'scratch', null, { dirty: 2 }, 60 * 3),
    // Claude Code on the web（使い捨てのコンテナ）。コネクタから報告し、claude.ai のセッションへのリンクを持つ
    wt(7, 'claude-cloud', 'github.com/hardlitchi/synapstor', 'Synapstor', 'claude/project-thread-ab12cd', { ahead: 1 }, 3),
  ]
  sessions[0]!.worktree_id = worktrees[0]!.id
  sessions[1]!.worktree_id = worktrees[1]!.id
  sessions[2]!.worktree_id = worktrees[2]!.id
  sessions[3]!.worktree_id = worktrees[3]!.id
  sessions.find((s) => s.host === 'claude-cloud')!.worktree_id = worktrees[6]!.id

  // change_log.seq と同じく、起きた順に 1 から番号を振る
  const changes: ChangeEntry[] = rawChanges
    .sort((x, y) => Date.parse(x.at) - Date.parse(y.at))
    .map((entry, index) => ({ ...entry, seq: index + 1 }))

  // PR の見本: CI の落ちた開いた PR・準備中・取り込み済み・作業コピーの無いリポジトリ（vellum）の PR
  const pr = (repoKey: string, number: number, state: ForgePull['state'], title: string, branch: string, ci: ForgePull['ci'], ago: number, draft = false): ForgePull => ({
    repo_key: repoKey,
    number,
    state,
    draft,
    title,
    source_branch: branch,
    target_branch: 'main',
    head_sha: 'abcdef1234567',
    author: 'hardlitchi',
    ci,
    updated_at: iso(now, ago),
    fetched_at: iso(now, 3),
  })
  const pulls: ForgePull[] = [
    pr('github.com/hardlitchi/synapstor', 53, 'open', 'リポジトリ・作業コピー・セッションを結び付けて /repos に出す', 'feat/web', 'failure', 20),
    pr('github.com/hardlitchi/synapstor', 54, 'open', 'タスクのリースを作業コピーごとに分ける', 'feat/lock', 'pending', 50, true),
    pr('github.com/hardlitchi/synapstor', 51, 'merged', '内容の近さの地図をスマホで読みやすく', 'feat/similar-map', 'success', 60 * 30),
    pr('github.com/hardlitchi/vellum', 112, 'open', '表の列幅を保存する', 'feat/table-width', 'success', 60 * 5),
  ]

  const users: UserSummary[] = [
    {
      actor: 'human:synaps',
      display_name: 'synaps',
      role: 'owner',
      status: 'active',
      created_at: iso(now, 60 * 24 * 14),
      created_by: 'human:synaps',
      suspended_at: null,
      passkeys: 2,
      active_sessions: 1,
      active_tokens: 2,
      active_grants: 1,
    },
    {
      actor: 'human:bob',
      display_name: 'Bob',
      role: 'member',
      status: 'active',
      created_at: iso(now, 60 * 24 * 5),
      created_by: 'human:synaps',
      suspended_at: null,
      passkeys: 1,
      active_sessions: 1,
      active_tokens: 1,
      active_grants: 0,
    },
  ]

  const tokens: ApiTokenSummary[] = [
    {
      id: mockUlid(ID_BASE + 1),
      actor: 'human:synaps',
      role: 'human',
      label: 'local cli',
      host: null,
      issued_by: 'human:synaps',
      created_at: iso(now, 60 * 24 * 14),
      last_used_at: iso(now, 60 * 6),
    },
    {
      id: mockUlid(ID_BASE + 2),
      actor: 'agent:synaps.claude-code.macbook',
      role: 'agent',
      label: 'connect claude-code@macbook (by human:synaps)',
      host: 'macbook',
      issued_by: 'human:synaps',
      created_at: iso(now, 60 * 24 * 10),
      last_used_at: iso(now, 12),
    },
    {
      id: mockUlid(ID_BASE + 3),
      actor: 'agent:bob.codex.workstation',
      role: 'agent',
      label: 'connect codex@workstation (by human:bob)',
      host: 'workstation',
      issued_by: 'human:bob',
      created_at: iso(now, 60 * 24 * 4),
      last_used_at: iso(now, 45),
    },
    {
      id: mockUlid(ID_BASE + 4),
      actor: 'agent:gemini-cli',
      role: 'agent',
      label: 'legacy cli token',
      host: 'mini-pc',
      issued_by: null,
      created_at: iso(now, 60 * 24 * 30),
      last_used_at: iso(now, 60 * 3),
    },
  ]

  return { nodes, sessions, users, tokens, changes, seq: changes.length, files: new Map(), worktrees, pulls }
}
