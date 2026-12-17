/**
 * 見本の本文。図・数式・表・アラート・タスクリストを一通り含め、
 * 描画部品とサニタイズの見た目を手もとで確かめられるようにしている。
 * 最後の 1 つ（xss）は、エージェントが悪意のある本文を書いた場合の見本で、
 * 画面に何も実行されずに出ることを確かめるためのもの。
 */

export const overviewV1 = `# 全体構成

Synapstor は、AI エージェントと人が**仕様・記憶・作業履歴**を共有するナレッジ基盤です。
エージェントは MCP で、人は Web とミラーで読み書きします。

## プロセス

\`synapstor serve\` の常駐 1 プロセスだけが DB に書き込みます。

| 面 | 入口 | 誰が使うか |
| --- | --- | --- |
| REST + SSE | \`/api\` | Web 画面 |
| MCP | \`/mcp\` | Claude Code・Gemini CLI・Antigravity |
| ミラー | \`mirror/<path>.md\` | エディタで読む人 |
`

export const overviewV2 = `# 全体構成

Synapstor は、AI エージェントと人が**仕様・記憶・作業履歴**を共有するナレッジ基盤です。
エージェントは MCP で、人は Web とミラーで読み書きします。

## プロセス

\`synapstor serve\` の常駐 1 プロセスだけが DB に書き込みます。
\`synapstor mcp\`（stdio）は serve へ HTTP で中継する薄いプロキシで、DB を直接開きません。

\`\`\`mermaid
flowchart LR
  A[Claude Code] -->|stdio| P[synapstor mcp]
  G[Gemini CLI] -->|HTTP| S
  P -->|HTTP| S[synapstor serve]
  W[Web 画面] -->|REST / SSE| S
  S --> D[(SQLite)]
  S --> M[mirror/*.md]
\`\`\`

| 面 | 入口 | 誰が使うか |
| --- | --- | --- |
| REST + SSE | \`/api\` | Web 画面 |
| MCP | \`/mcp\` | Claude Code・Gemini CLI・Antigravity |
| ミラー | \`mirror/<path>.md\` | エディタで読む人 |

> [!NOTE]
> ミラーは Phase 1 では DB → ファイルの一方向です。ミラーを直接書き換えても DB には戻りません。

## 書き込みの流れ

1. エージェントが \`propose_mutation\` を呼ぶ（\`base_rev\` 付き）
2. core がガバナンスを判定する
   - 人が作った spec / adr → 変更提案として積む
   - それ以外 → そのまま版を積む
3. head・索引・change_log を 1 トランザクションで更新する
`

/** antigravity の提案（overview の v1 を土台にしたので、いまの head から見ると古い）。 */
export const overviewProposal = `# 全体構成

Synapstor は、AI エージェントと人が**仕様・記憶・作業履歴**を共有するナレッジ基盤です。
エージェントは MCP で、人は Web とミラーで読み書きします。

## プロセス

\`synapstor serve\` の常駐 1 プロセスだけが DB に書き込みます。
Antigravity からは Streamable HTTP で \`/mcp\` に直接つなぎます。

| 面 | 入口 | 誰が使うか |
| --- | --- | --- |
| REST + SSE | \`/api\` | Web 画面 |
| MCP | \`/mcp\` | Claude Code・Gemini CLI・Antigravity |
| ミラー | \`mirror/<path>.md\` | エディタで読む人 |
| CLI | \`synapstor export\` | バックアップを取る人 |
`

/**
 * 認証の流れ（/ で最初に開くノード）の後半。数式・表・脚注・参照リンク・入れ子の箇条書き・
 * タスクリスト・wikilink（まだ無いノードへのものも）を一通り含め、描画を 1 画面で確かめられるようにしている。
 * 提案（authFlowProposal）にも同じものを付け、提案の差分には本来の変更だけが出るようにする。
 */
const authFlowMore = `
## トークンの強さ

接続トークンは 32 バイトの乱数です[^entropy]。総当たりで当てるのに要る試行回数の期待値は

$$
E = \\frac{2^{256}}{2} = 2^{255}
$$

で、保存するのはその SHA-256 だけなので、DB が漏れても $h = \\mathrm{SHA256}(t)$ から $t$ は戻せません[^hash]。

| 種類 | 渡しかた | 保存 | 使える回数 |
| :--- | :--- | :---: | ---: |
| 接続トークン | \`Authorization: Bearer\` | SHA-256 | 失効まで |
| Web の Cookie | \`Set-Cookie\` | SHA-256 | 期限まで |
| ログインチケット | URL | SHA-256 | 1 回 |

> [!TIP]
> トークンは \`synapstor token create agent:<name>\` で発行します。

## 関連

- 全体の流れは [[architecture/overview|全体構成]]、DB の決定は [ADR-0001][adr]
  - 書き込みの順序は [全体構成の「書き込みの流れ」](./overview.md#書き込みの流れ)
  - 鍵の回しかたは [[specs/key-rotation]]（まだ書いていません）

残っている作業:

- [x] トークンを SHA-256 で保存する
- [x] 比較を timing-safe にする
- [ ] 失効したトークンの一覧を画面に出す

[adr]: /decisions/0001-sqlite "DB は SQLite"
[^entropy]: \`crypto.randomBytes(32)\` を base64url にしたもの。
[^hash]: ソルトを付けないのは、トークン自体が十分に長い乱数で、辞書攻撃が効かないためです。
`

export const authFlowV1 = `# 認証の流れ

Web は起動時に表示する **1 回限りのログイン URL** で入り、HttpOnly・SameSite=Strict の Cookie を受け取ります。
エージェントはクライアントごとに発行した接続トークンを \`Authorization: Bearer\` で送ります。

\`\`\`mermaid
sequenceDiagram
  participant U as 人
  participant S as serve
  participant B as ブラウザ
  S->>U: 起動ログにログイン URL を表示
  U->>B: URL を開く
  B->>S: POST /api/auth/login（チケット）
  S-->>B: Set-Cookie（HttpOnly, SameSite=Strict）
  B->>S: GET /api/nodes（Cookie）
\`\`\`

> [!WARNING]
> チケットは 1 回使うと消えます。共有したり、ブラウザの履歴に残したりしないでください。

## トークン

- 保存するのは SHA-256 だけ。比較は timing-safe
- 作者はトークンから決まる（\`agent:gemini-cli\`、\`human:synaps\` など）
- ツール引数の author は**無視する**
${authFlowMore}`

export const authFlowProposal = `# 認証の流れ

Web は起動時に表示する **1 回限りのログイン URL** で入り、HttpOnly・SameSite=Strict の Cookie を受け取ります。
エージェントはクライアントごとに発行した接続トークンを \`Authorization: Bearer\` で送ります。

\`\`\`mermaid
sequenceDiagram
  participant U as 人
  participant S as serve
  participant B as ブラウザ
  S->>U: 起動ログにログイン URL を表示
  U->>B: URL を開く
  B->>S: POST /api/auth/login（チケット）
  S-->>B: Set-Cookie（HttpOnly, SameSite=Strict）
  B->>S: GET /api/nodes（Cookie）
\`\`\`

> [!WARNING]
> チケットは 1 回使うと消えます。共有したり、ブラウザの履歴に残したりしないでください。
> チケットの有効期限は **10 分**です。期限を過ぎたら serve を再起動せずに \`synapstor token login\` で出し直せます。

## トークン

- 保存するのは SHA-256 だけ。比較は timing-safe
- 作者はトークンから決まる（\`agent:gemini-cli\`、\`human:synaps\` など）
- ツール引数の author は**無視する**
- トークンには期限を付けない。失効は \`synapstor token revoke <name>\` で行う
${authFlowMore}`

export const adrSqliteV1 = `# ADR-0001: DB は SQLite（better-sqlite3）

## 状況

Phase 1 は 1 人＋数体のエージェントが 1 台のマシンで使う。書き手は serve の 1 プロセスだけ。

## 決定

better-sqlite3 + 生 SQL を repository interface の裏に閉じる。ORM は使わない。

| 候補 | 良い点 | 気になる点 |
| --- | ---: | --- |
| better-sqlite3 | 同期 API・速い | ネイティブモジュール |
| node:sqlite | 追加の依存なし | まだ experimental |
| Postgres | 複数人で使える | 起動が重い |

> [!IMPORTANT]
> better-sqlite3 が入らない環境では node:sqlite に切り替える（\`driver.ts\`）。

## 結果

- WAL、\`foreign_keys=ON\`、\`busy_timeout=5000\`
- Postgres は Phase 2 で repository を差し替える
`

export const adrSqliteProposal = `# ADR-0001: DB は SQLite（better-sqlite3）

## 状況

Phase 1 は 1 人＋数体のエージェントが 1 台のマシンで使う。書き手は serve の 1 プロセスだけ。

## 決定

better-sqlite3 + 生 SQL を repository interface の裏に閉じる。ORM は使わない。

| 候補 | 良い点 | 気になる点 |
| --- | ---: | --- |
| better-sqlite3 | 同期 API・速い | ネイティブモジュール |
| node:sqlite | 追加の依存なし | Node 22.5 以上が要る |
| Postgres | 複数人で使える | 起動が重い |

> [!IMPORTANT]
> better-sqlite3 が入らない環境では node:sqlite に切り替える（\`driver.ts\`）。
> CI では両方のドライバで契約テストを回す。

## 結果

- WAL、\`foreign_keys=ON\`、\`busy_timeout=5000\`
- Postgres は Phase 2 で repository を差し替える
- 計測: 10 万ノードで \`search_index\` の p95 が 40ms 以内
`

export const adrLockV1 = `# ADR-0002: 楽観ロックは整数の rev

## 決定

ノードごとに 1 から増える整数 \`rev\` を \`base_rev\` と照合する。
\`UPDATE nodes SET … WHERE id = ? AND rev = ?\` が 0 行なら \`REVISION_CONFLICT\` を返す。

## 衝突の起きやすさ

1 つのノードを $n$ 体のエージェントが、それぞれ確率 $p$ で同じ時間窓に書くとき、
少なくとも 1 回衝突する確率はおおよそ次のとおり。

$$
P_{\\text{conflict}} = 1 - (1-p)^{n} - n\\,p\\,(1-p)^{n-1}
$$

$p = 0.05$、$n = 3$ なら $P \\approx 0.007$ で、衝突はまれ。衝突したら差分を見せて読み直させる。

> [!TIP]
> 衝突のエラーには \`diff_base_to_head\` を付けている。エージェントが読み直す往復を 1 回減らすため。
`

export const tokenBudgetV1 = `# search_index のトークン予算

## 測った結果

\`\`\`chart
type: bar
title: 1 ページのトークン数
x: 件数
y: 現在, 予算
unit: トークン

件数,現在,予算
5,620,750
10,1180,1500
15,1740,2250
20,2290,3000
25,2860,3750
\`\`\`

\`\`\`chart
type: line
title: 週ごとの検索回数
x: 週
y: エージェント, 人

週,エージェント,人
11/03,320,40
11/10,410,52
11/17,388,47
11/24,520,61
12/01,605,58
12/08,,66
12/15,720,70
\`\`\`

\`\`\`chart
type: pie
title: 書き手の割合
x: 書き手
y: 件数

書き手,件数
claude-code,412
claude-web,233
antigravity,120
gemini,64
人,98
\`\`\`

\`\`\`chart
type: table
title: 内訳

書き手,件数,割合
claude-code,412,44%
claude-web,233,25%
\`\`\`

\`\`\`chart
type: scatter
title: 本文の長さと読まれた回数
x: 文字数
y: 読まれた回数

文字数,読まれた回数
800,12
1500,30
2400,22
4000,51
6200,40
7600,18
\`\`\`

10 件で **1,500 トークン以下**に収める（decisions §12）。

## 1 行の形

\`\`\`text
id|kind|path|status|r<rev>|tags|tldr
\`\`\`

## 見積もり

1 行あたりの上限を $t_{\\text{line}}$、件数を $k$ とすると

$$
T = t_{\\text{header}} + \\sum_{i=1}^{k} t_i \\le t_{\\text{header}} + k \\cdot t_{\\text{line}}
$$

| 欄 | 上限 | 目安のトークン |
| --- | ---: | ---: |
| id | 26 字 | 14 |
| path | 200 字 | 30 |
| tags | 5 個 | 15 |
| tldr | 150 字 | 75 |
| **合計** | | **約 140** |

- [x] tldr を 150 字で切る
- [x] tags は 5 個まで、残りは \`+n\`
- [ ] 日本語の tldr でトークン数を実測する
`

export const memoryClaudeV1 = `# claude-code の作業メモ（規約）

- ESM。相対 import には \`.js\` を付ける
- 型だけの import は \`import type\`（verbatimModuleSyntax）
- SQL は \`packages/core/src/db/\` にだけ書く
- コメントは「なぜ」を日本語で

## よく間違えること

1. \`npm test\` の前に \`npm run build\` が要る（shared の dist を参照するため）
2. web は \`tsc -b\` の外。\`vue-tsc\` で別に検査する
`

export const memoryClaudeV2 = `# claude-code の作業メモ（規約）

- ESM。相対 import には \`.js\` を付ける
- 型だけの import は \`import type\`（verbatimModuleSyntax）
- SQL は \`packages/core/src/db/\` にだけ書く
- コメントは「なぜ」を日本語で
- 画面の用語は 下書き / 変更提案 / 版 / 保管済み / メモ

## よく間違えること

1. \`npm test\` の前に \`npm run build\` が要る（shared の dist を参照するため）
2. web は \`tsc -b\` の外。\`vue-tsc\` で別に検査する
3. MCP の入力スキーマに共用体を書かない（Gemini が読めない）
`

export const memoryGeminiV1 = `# gemini-cli のビルドメモ

Gemini CLI から MCP につなぐときの注意。

> [!CAUTION]
> 入力スキーマに \`anyOf\` や \`$ref\` があると、ツール一覧ごと読み込まれない。

\`\`\`json
{
  "mcpServers": {
    "synapstor": { "httpUrl": "http://127.0.0.1:7777/mcp", "headers": { "Authorization": "Bearer …" } }
  }
}
\`\`\`
`

export const taskWebV1 = `# M1-C: Web の土台

モック API で画面を組み立てる。

- [x] デザイントークンと .prose を vellum から持ってくる
- [x] mermaid / KaTeX の描画部品
- [ ] 分割編集・受信箱・履歴（M2）
- [ ] 実 API につなぐ（M3）
`

export const scratchV1 = `# 2026-10-29 のメモ

- ダッシュボードのバッジの色、製品ごとに分けたい
- 停止? の判定は 15 分。短すぎる？ → まずはこれで様子を見る
`

export const projectSynapstorV1 = `# Synapstor

AI エージェントと人が仕様・記憶・作業履歴を共有するナレッジ基盤。

## いまの段階

M1（並行）: core / markdown-core / Web の土台。

| マイルストーン | 状態 |
| --- | --- |
| M0 契約の固定 | 済み |
| M1 並行 | 作業中 |
| M2 MCP・server | これから |
`

export const projectVellumV1 = `# Vellum

GitHub / GitLab の Markdown を、ふつうの文書のように読み書きする Web アプリ。
Synapstor はここからデザイントークンと描画部品を持ってきている。
`

export const appWebV1 = `# synapstor-web

Vue 3 + Vite + Pinia。\`synapstor serve\` が配る。

- ナレッジ（木・本文・メタデータ）
- 変更提案の受信箱
- 状況ダッシュボード（スマホ）
`

export const appMcpV1 = `# synapstor-mcp

コア 8 ツールを持つ MCP サーバー。transport に依らない定義を \`packages/mcp\` に置く。

\`search_index\` / \`fetch_node\` / \`create_node\` / \`propose_mutation\` / \`archive_node\` / \`list_revisions\` / \`describe_schema\` / \`report_status\`
`

export const linkCardsV1 = `# リンクカードの見本

URL だけを 1 行に書いた段落はカードになります。

https://qiita.com/example/items/0123456789abcdef

https://x.com/synapstor/status/1234567890

https://youtu.be/AbCdEfGhIjK

https://news.example.com/articles/2026/12/06/very-long-path-name-that-wraps-on-a-narrow-phone-screen

https://nas.local/admin

カードにしたくないときは <https://qiita.com/example> と書くか、[題名](https://qiita.com/example) にします。文中の https://qiita.com/example もリンクのままです。
`

export const xssV1 = `# サニタイズの見本

エージェントが次のような本文を書いても、画面では何も実行されません。

<script>alert('xss')</script>
<img src=x onerror="alert('xss')">
[押すと実行されるリンク](javascript:alert('xss'))

\`\`\`mermaid
flowchart LR
  A["<img src=x onerror=alert(1)>"] --> B
  click A call alert("xss")
\`\`\`

数式の \`\\href\` も通しません: $\\href{javascript:alert(1)}{x}$
`

export const tableSampleV1 = `# 表の見本（並べ替え・絞り込み）

5 行以上の表には「並べ替え・絞り込み」が付きます（decisions §41）。見出しを押すと 昇順 → 降順 → 元の順。

| 作業 | 担当 | 期限 | 見積もり | 状態 |
| --- | --- | --- | ---: | --- |
| パスキーの登録画面 | 人 | 2026-12-10 | 3 時間 | 作業中 |
| 検索の索引を作り直す | Claude | 2026-12-03 | 12 時間 | 未着手 |
| ミラーの書き出し | Gemini | 2026/12/1 | 1.5 時間 | 完了 |
| 構成図の線の色 | Antigravity | 2027-01-15 | 30 時間 | 未着手 |
| 添付の置き換え | Claude | 2026-11-27 | 8 時間 | 完了 |
| 提案の件数の上限 | 人 | — | 2 時間 | 保留 |
| [ログインの手順](/architecture/auth-flow) | 人 | 2026-12-20 | 5 時間 | 未着手 |

> | 指標 | 値 |
> | --- | ---: |
> | 平均応答 | 120 ms |
> | p95 | 480 ms |
> | p99 | 1,200 ms |
> | 最小 | 8 ms |
> | 最大 | 3,050 ms |

行が少ない表には付きません。

| 段階 | 内容 |
| --- | --- |
| 1 | 閲覧 |
| 2 | 書き出し |
`
