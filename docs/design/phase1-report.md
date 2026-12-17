# Phase 1 報告（M0〜M4）

> 履歴: 2026-10-29（Phase 1）時点の文書。今の正は [decisions.md](decisions.md)。

2026-10-29。要件 [requirements.md](requirements.md)（SRS-SYNAP-001）と [requirements-additions.md](requirements-additions.md)、
設計決定 [decisions.md](decisions.md) に対して、何を作り、何を確かめ、何が残っているかをまとめる。
数値はこの開発環境（Linux コンテナ、Node 22.22.0、SQLite は node:sqlite / better-sqlite3）で測ったもの。

## 作ったもの

| 段階 | 中身 |
| --- | --- |
| M0 | 契約の固定: shared の zod スキーマ・エラーコード・ツール入力・REST の型、DDL（トリガで削除禁止）、API / MCP の入出力 |
| M1 | core（repository・サービス・ガバナンス・楽観ロック・tldr の鮮度・冪等性・ミラー）、markdown-core（vellum 由来、GFM の往復テスト）、Web の土台 |
| M2 | MCP 層（コア 8 ツール・instructions・onboard プロンプト・resource）、server（/api・/mcp・SSE・Host/Origin 検証）、CLI（init / serve / mcp / token / export / migrate）、Web の分割編集・受信箱・履歴 |
| M3 | Web を実 API に接続、状況ダッシュボード（スマホ）、Plugin API v0、ログイン URL、e2e（本物の serve + MCP + ブラウザ） |
| M4 | エージェント向け手引き（AGENTS.md の節・Skill・instructions を 1 つの正本から）、`synapstor import`、互換確認（[compat-report.md](compat-report.md)）、dogfood、この報告 |

## 要件との対応

✓ = 満たした（根拠あり）、△ = 一部、✗ = Phase 1 では作っていない。

### 機能要件

| 要件 | | 根拠 |
| --- | --- | --- |
| FR-01-1 `search_index`（メタデータのみ、本文なし） | ✓ | `core/src/db/search.test.ts`、`mcp/src/server.test.ts`。1 件 1 行 `id\|kind\|path\|status\|r<rev>\|tags\|tldr`。tldr は検索結果では 150 字に切る |
| FR-01-2 `fetch_node`（本文と関係） | ✓ | `core/src/service/core.test.ts`「fetch_node の段階読み」。outline_only → sections → max_chars/offset、collapse_blocks、relations / backlinks |
| FR-02-1 `create_node` | ✓ | core.test.ts「検証」。path・kind・tldr・本文、kind はプラグインで増やせる |
| FR-02-2 `propose_mutation`（直前の版を指定させ競合を検知） | ✓ | core.test.ts「楽観ロック」「ops」。整数の `base_rev`、replace_section / append / patch / move |
| FR-02-3 `archive_node`（論理削除） | ✓ | core.test.ts「保管（archive）とパスの再利用」、`schema.test.ts`（DELETE をトリガが止める） |
| 5.2 メタデータ（id・path・kind・tldr≤200・tags・status・author・relations） | ✓ | `shared/src/contract.test.ts`。tags は `ns:value` を推奨（手引き） |
| FR-03-1 DB → `.md` ミラー | ✓ | `core/src/mirror/exporter.test.ts`（冪等・差分のみ・archived を外す） |
| FR-03-2 YAML frontmatter | ✓ | exporter.test.ts（キー順固定）。M4 の `synapstor import` でミラーを取り込み直しても版が増えないことも確認（`cli/src/import.test.ts`） |
| FR-03-3 双方向同期（オプション） | ✗ | Phase 2。代わりに 1 回限りの取り込み `synapstor import` を M4 で足した |
| 追加: GFM・mermaid などの記法 | ✓ | `markdown-core` の往復テスト、Web の mermaid / KaTeX 描画（dogfood のスクリーンショット 01）。KaTeX はサーバーで検証、mermaid は描画時（decisions §16） |
| 追加: プラグイン対応の MCP | ✓ | `plugins/plugin-example-runbook`（kind・記法・ツール `runbook__list_steps`）。実サーバーの tools/list にも出て互換検査に合格 |
| 追加: Web エディタ（vellum 流用） | ✓ | ソース + プレビューの分割編集、受信箱、履歴（e2e 08）。WYSIWYG のブロック編集は対応しない（利用者の判断、2026-10-29） |
| 追加: 状況ダッシュボード（スマホ） | ✓ | e2e 05/06、dogfood 04/05。SSE で更新 |
| 追加: ベンダー非依存（Claude・Gemini・Antigravity） | △ | Claude Code・Gemini CLI は接続まで、Inspector はツール呼び出しまで確認。Antigravity は未検証（[compat-report.md](compat-report.md)） |
| 3 論点③: tldr の更新を必須に | ✓ | core.test.ts「TLDR_STALE」 |
| 3 論点③: ハイブリッド検索（FTS + ベクトル） | △ | FTS5 trigram（日本語可）と kind / tags / path の絞り込みまで。ベクトルは Phase 2（decisions §17） |
| 7 Phase 3: 人のレビュー待ちの UI | ✓（前倒し） | Web の受信箱で承認・却下（e2e 03/04）。承認時に土台が head でなければ conflicted |

### 非機能要件

| 要件 | | 測定・根拠 |
| --- | --- | --- |
| NFR-01 `search_index` 50ms 以内（ローカル SQLite） | ✓ | サービス層: 1,000 ノードで median 2.39ms・p95 3.47ms（`search.test.ts` の NFR-01）。MCP の HTTP 往復込み（dogfood の DB、10 件、100 回）: p50 6.2ms・p95 8.4ms・最大 16.1ms |
| NFR-02 10 件で 1,500 トークン以下 | ✓ | 最悪寄りの合成データ（長い日本語の tldr・タグ 6 個）: 3,109 字・見積もり 1,345 トークン（`search.test.ts`）。dogfood の実データ 10 件: 2,080 字・812 トークン。見積もりは CJK 1 字 1 トークン、その他 4 字 1 トークン（`estimateTokens`） |
| NFR-03 不変履歴・ロールバック可能 | ✓ | 全文スナップショットの追記のみ（`schema.test.ts` のトリガ、core.test.ts「古い版を rev で読める」）。ロールバックは「その版の内容で新しい版を積む」 |
| NFR-04 楽観ロック | ✓ | core.test.ts「楽観ロック」（`REVISION_CONFLICT` に head の rev と diff を付ける）、e2e |
| NFR-05 SQLite + ローカルファイルを既定、Postgres へ拡張可能 | △ | SQLite（better-sqlite3 → node:sqlite）とミラーで外部依存なし。SQL は repository interface の裏に閉じたが、Postgres の実装は Phase 2 |

段階読みの効き目（dogfood で取り込んだ設計書、`fetch_node` の text の見積もりトークン）:

| ノード | 全文 | outline_only |
| --- | --- | --- |
| /synapstor/docs/guide/getting-started | 3,018 | 328 |
| /synapstor/docs/guide/agents | 3,693 | 314 |
| /synapstor/docs/design/decisions | 2,477 | 200 |
| /synapstor/docs/design/requirements | 3,610 | 854 |

`collapse_blocks` は 20 行を超えるブロックだけを畳むので、この文書群（20 行を超えるブロックが無い）では減らなかった（畳むものが無いときに注記だけが増えていたのは直した、下記）。

## dogfood

一時ディレクトリに `synapstor init` → このリポジトリの `docs/` を `synapstor import docs --prefix synapstor/docs` →
`synapstor serve` → MCP（Streamable HTTP）で `agent:claude-code` として次を行った。

1. `report_status` start → `search_index`（「ミラー」、kind=spec + path_prefix）→ `fetch_node`（outline_only、sections、collapse_blocks）
2. `create_node` で `/projects/synapstor`（project）と `/apps/synapstor-web`（app）→ それぞれに `report_status`
3. 取り込んだ `/synapstor/docs/design/decisions`（human:synaps の spec）へ追記を `propose_mutation` → `proposed … (waiting for human review)`。head は r1 のまま
4. 自分の memory を 1 件 → 直接反映
5. `report_status` end（summary 付き）

画面（Playwright で撮影。画像はリポジトリには含めていない）:

- `dogfood-01-knowledge-mermaid.png` — 取り込んだ agents.md の mermaid シーケンス図。右に「ここを参照しているノード /projects/synapstor」
- `dogfood-02-knowledge-decisions.png` — 取り込んだ decisions
- `dogfood-03-proposal.png` — エージェントの提案（左右の差分）
- `dogfood-04-dashboard.png` / `dogfood-05-dashboard-phone.png` — セッション・プロジェクト・アプリ

気付いたことと対処:

| 気付いたこと | 対処 |
| --- | --- |
| ミラーを `import --update` で取り込み直すと、末尾に改行の無い文書（requirements.md）だけ版が 1 つ増えた（ミラーが改行を補うため） | 末尾の改行 1 つだけの違いは変更とみなさないようにした（テストあり） |
| `collapse_blocks: true` を付けると、畳むものが無くても「本文は原文ではない」の注記が付き、エージェントが編集前に読み直す無駄が出る | 実際に畳んだときだけ `collapsed` を立てるようにした（core.test.ts） |
| 同じ `base_rev` で提案を 2 つ出すと、2 つ目も提案として積める（衝突にならない） | 仕様どおり（提案は head を進めない。2 つ目を承認すると conflicted）。手引きに「送り直さない」を明記 |
| 本文の最初の段落から作る tldr は、文書によっては要約にならない（requirements.md は「文書管理番号: …」） | import の終わりに件数を出して Web での見直しを促す。frontmatter に tldr があればそちらを使う |
| CLI の import が serve の動いている DB に書いても、Web と SSE には反映された（change_log の poll） | 想定どおり。ミラーは serve が自分の書き込みでしか動かないので、import が自分で書き出す |
| project / app に `report_status` start したセッションを end しないと、ダッシュボードに「作業中」が残る | 仕様どおり（`last_seen_at` から「停止?」になる）。手引きに end を必須と書いた |

## decisions.md からのずれ

| 決定 | ずれ | 理由 |
| --- | --- | --- |
| §4 serve が唯一の書き手 | `synapstor import` は CLI が DB を直接開いて書く | 一括取り込みを REST で 1 件ずつ送ると、レート制限と往復が無駄。SQLite の WAL と busy_timeout で serve と共存でき、serve の変更通知は change_log の poll で取り込みを拾う。版・ガバナンス・検証は同じ SynapstorCore を通るので規則は緩まない。decisions §20 として追記した |
| §11 Claude Code / Gemini CLI / Antigravity / MCP Inspector で互換確認 | Antigravity は未検証。Claude Code・Gemini CLI は接続確認まで | この環境で Antigravity を動かせず、モデルの認証が無い。チェックリストを agents.md に置いた |
| §11 手引きの正本は AGENTS.md 形式 | 加えて Claude の Skill（`skills/synapstor-agent/SKILL.md`）にも同じ本文を置いた | Skill として配りたい利用者向け。テストで AGENTS.md の節と一致を保証 |
| §17 検索 | 変更なし（ベクトルは Phase 2 のまま） | — |

## 既知の制約

- 双方向同期が無い。ミラー（`mirror/`）を手で直しても取り込まれない（`synapstor import --update` で 1 回ずつなら戻せる）
- import はリンクの大文字小文字を直さない。`README.md` は `/readme` になるが、本文の `[x](README.md)` は `/README` を指したままで被リンクにならない
- tldr の自動生成は「最初の段落」なので、要約にならない文書がある（件数は表示する）
- REST に人のトークン（Bearer）で書いた版の `source` が `web` になる（Web の Cookie と区別しない）
- 全文検索は Markdown の原文に掛かるので、記号やリンクの URL にも当たる
- MCP の OAuth は無い。トークンを付けずに HTTP でつなぐと、クライアントによっては OAuth を始めようとして止まる
- Codex CLI は登録までしか確かめていない。Antigravity は未検証
- `npm audit`: zod 3 に high（GHSA-mrhx-c7xc-m3w5、巨大な制約付き配列でのメモリ消費。入力は zod で上限を付けているが、直すには zod 4 への移行が要る）、katex（mermaid 経由、GHSA-238p-pmpm-9mq7）
- Web から別の端末（スマホ）用のログイン URL を出せない。PC で `synapstor login-url` を使う
- e2e（`npm run e2e`）は CI に入っていない

## Phase 2 の積み残し

WYSIWYG のブロック編集は積み残しから外した。対応しない（利用者の判断、2026-10-29。decisions §3）。

| 項目 | 内容 |
| --- | --- |
| 双方向同期 | ミラーの変更を監視して版として取り込む（FR-03-3）。衝突は提案に落とす |
| ベクトル検索 | sqlite-vec / pgvector、埋め込みの provider はプラグイン、FTS と RRF で融合（decisions §17） |
| Postgres | repository の差し替え（NFR-05）。トリガ・FTS の移植 |
| zod 4 への移行 | npm audit の high を解消。`toInlineJsonSchema` と Gemini 互換の検査を移す |
| katex / mermaid の更新 | npm audit の katex を解消（mermaid の上げ幅を確認） |
| Web から別端末のログイン URL を発行 | ログイン中の人が QR などでスマホにログインを渡す |
| e2e を CI へ | chromium 入りのランナーで `npm run e2e` |
| Bearer の人の書き込みを `source='api'` に | 監査で Web の操作と区別する（REVISION_SOURCES に足すマイグレーション） |
| 平文に掛ける FTS | 索引に Markdown を外した本文を入れ、記号・URL への誤ヒットを減らす |
| MCP の OAuth | トークンを手で配らずにつなげるように（外部ログインと合わせて） |
| Antigravity・Codex の実機確認 | agents.md のチェックリストを回し、compat-report.md に追記 |
| import の改善 | リンクの大文字小文字の正規化、tldr の生成を「最初の段落」より賢く（エージェントに頼む導線） |
| プラグインの隔離・Web プラグイン配信 | decisions の後回しのまま（Phase 3） |
