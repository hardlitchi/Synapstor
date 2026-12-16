# CLAUDE.md

Synapstor — AI エージェントと人が仕様・記憶・作業履歴を共有するナレッジ基盤。
エージェントは MCP で、人は Web とミラー（`mirror/<path>.md`）で読み書きする。

**設計の正は `docs/design/decisions.md`。** `team/` の提案と食い違ったら decisions が勝つ。
REST の形は `docs/design/api.md`、型の正本は `packages/shared`。

## 構成

```
packages/shared         契約: zod スキーマ・エラーコード・ツール入力・REST の型・ツール名規則
packages/markdown-core  vellum 由来の Markdown 解析（Node / ブラウザ共用、DOM 非依存）
packages/core           SQLite・マイグレーション・repository・サービス・ガバナンス・ミラー
  migrations/           NNNN_name.sql（適用済みは書き換えない。変更は新しい番号で足す）
  src/db/               driver.ts（better-sqlite3 → node:sqlite）、migrate.ts、SQL の実装
packages/mcp            MCP ツール定義（transport 非依存）
packages/server         Hono: /api, /mcp, Web 配信
packages/cli            synapstor コマンド
packages/web            Vue 3 + Vite + Pinia（tsc -b の外。vue-tsc で検査。vue-tsc は TypeScript 7 で動かないので web だけ 5.x を持つ → `web/scripts/vue-tsc.cjs`）
plugins/                プラグインの見本（docs/guide/plugins.md）。tsc -b と vitest に入る
compose.yaml / Dockerfile / docker/  コンテナで動かす（.env.example、docs/guide/docker.md）
scripts/e2e.mjs         本物の serve + MCP + Playwright の通し確認（npm run e2e。npm test には入れない）
scripts/check-tools.mjs 動いている serve の tools/list を各ベンダーの制約で検査（docs/design/compat-report.md）
skills/synapstor-agent  Synapstor を使うエージェント向けの Skill（AGENTS_GUIDE と同じ本文。テストで一致を確認）
```

npm workspaces。Node 22.5 以上（推奨 24）。

```bash
npm install
npm run build        # tsc -b
npm run type-check   # tsc -b + テストの型 + vue-tsc
npm test             # vitest run（各パッケージの src/**/*.test.ts）
npm run check        # 上の 3 つ + web の build（PR の前）
npm run e2e          # build → web の build → scripts/e2e.mjs（chromium が要る）
```

## 書きかた

- ESM。相対 import には `.js` を付ける（`./db/driver.js`）。`verbatimModuleSyntax` なので型だけの import は `import type`。
- パッケージ間は `@synapstor/<name>` で import する。相対パスで他パッケージの src を覗かない。
- コメントは日本語で、「何をするか」ではなく**「なぜそうなっているか」**を書く。手本は `packages/core/src/db/driver.ts` と `migrations/0001_init.sql`。
- エージェントに見せる文字列（ツールの description、スキーマの describe）は英語。画面の文言は日本語。

## 守ること

### データ

- **SQL は `packages/core/src/db/` と `packages/core/migrations/` にだけ書く。** 他の層は `core/src/repositories.ts` の interface を通す。
- **物理削除をしない。** 論理削除は `status = 'archived'`。`nodes` / `revisions` / `reviews` / `session_events` の DELETE はトリガが止める。消してよいのは head から導く索引（`relations` `node_tags` `dep_*`）と期限切れの認証情報・冪等キーだけ。例外はオーナーの「完全に消す」（decisions §35、`0020_purge.sql`。許可 `purge_permits` があるときだけトリガが通し、墓標 `purge_log` が残る）の 1 つだけで、広げない。
- **revisions は追記のみ。** 変えてよいのは提案の `state`（proposed → applied / rejected / conflicted / merged）だけ。トリガを弱めない。
- 楽観ロックは整数の `rev` を `base_rev` と照合する（`UPDATE ... WHERE rev = ?` が 0 行なら `REVISION_CONFLICT`）。提案も rev を消費する。
- 書き込み 1 回 = 1 トランザクション（版の INSERT、head の更新、索引、change_log）。

### 認証・作者

- **作者はツール引数・リクエスト本文から受け取らない。** 接続トークン（Bearer）か Web の Cookie から決める。MCP の clientInfo は参考値として記録するだけ。
- トークン・セッション ID は SHA-256 だけを保存し、比較は timing-safe。
- 提案の承認・却下は human だけ（Web のみ）。エージェント向けツールに出さない。

### MCP ツール（decisions §11）

- ツール名は `^[a-z0-9_]{1,40}$`。プラグインは `<plugin>__<tool>`（`pluginToolName()` で組み立てる）。
- 入力スキーマはフラット: 共用体・`$ref`・`additionalProperties`・`const`・nullable を使わない。enum と optional だけ。入れ子のオブジェクトは配列の要素 1 段まで（`propose_mutation.ops`）。
- zod で書いて `toInlineJsonSchema()` で変換し、`assertGeminiCompatibleSchema()` を通す。新しいツールにはテストを足す。
- 出力は `content[0].text` だけで次の操作に進めること（`rev`・`next_cursor` を text に入れる）。`search_index` の 1 行は `formatSearchLine()` を使う。
- エラーは `SynapstorError`（`hint` 必須）。

### 用語（画面）

下書き = status draft、変更提案 = proposed の版、版 = revision、保管済み = archived、メモ = scratchpad。1 意味 1 語。

## 機能を足す場所と順序

「どのファイルを、どの順に触るか」と「漏れたら何が教えてくれるか」。用語は [`docs/glossary.md`](docs/glossary.md)。

| 足すもの | 触る順 | ガードするテスト |
| --- | --- | --- |
| REST エンドポイント | `shared/src/api.ts`（型）→ `core/src/service/domains/<領域>.ts`（業務）と `service/core.ts`（委譲だけ）→ `server/src/routes/<領域>.ts`（`mountX(app, ctx)`）→ `docs/design/api.md` → `web/src/api/{types,http,index}.ts` と `api/mock/index.ts` | `server/src/app.test.ts`、`shared/src/contract.test.ts`、`server/src/route-policy.test.ts`（新しい経路は ROUTE_POLICY に分類を足す）、`server/src/no-plaintext-secrets.test.ts`、`web/src/api/mock/contract.test.ts`（mock の形） |
| MCP ツール | 手順書 [`docs/guide/adding-a-tool.md`](docs/guide/adding-a-tool.md)。先に decisions §10・§11（「ツールは足さない」） | `shared/src/tools/schema-snapshot.test.ts`、`mcp/src/server.test.ts`、`cli/src/snippets.test.ts`、`server/src/oauth.test.ts`、`mcp/src/tool-classification.test.ts`（読むだけは READ_ONLY_TOOLS、書くものは WRITE_TOOLS） |
| ノードの項目 | **検索・並べ替え・版管理・ガバナンスが要るなら列、運用の目印ならタグ**（decisions §13: 新しい列やツールを足さず運用規約のタグで持つ。§28 の「新しい status は足さない」も同じ考え。例は `shared/src/todo.ts` の `state:` `prio:`）。列なら migration → `shared/src/{node,revision}.ts` → `core/src/db/{rows,nodes,revisions}.ts` → `service/helpers.ts`（`snapshotOf`・`sameSnapshot`・`metaChanges` の項目一覧。漏れると版から黙って落ちる）・`service/write-kernel.ts`・`service/domains/` → `mcp/src/format.ts` → mirror・bundle（`core/src/mirror/exporter.ts`、`bundle/`）→ web | `core/src/service/core.test.ts`、`core/src/db/schema.test.ts`、`core/src/mirror/exporter.test.ts`、`core/src/bundle/bundle.test.ts`、`core/src/service/write-contract.test.ts`、`core/src/service/permission-matrix.test.ts` |
| 環境変数 | `server/src/config-env.ts` → `compose.yaml` → `.env.example` → `docs/guide/docker.md`（表） | `server/src/config-env.test.ts`（`.env.example` と compose の載せ忘れを検出。docker.md の表は検出されない） |
| マイグレーション | `core/migrations/NNNN_name.sql`（次の番号。適用済みは書き換えない。`revisions` を触るなら追記のみのトリガも作り直す） | `core/src/db/schema.test.ts`、`migrations-checksum.test.ts`（CHECKSUMS に追記）、`triggers.test.ts`（EXPECTED_TRIGGERS） |
| 本文の記法（描き方・警告） | 解析は `markdown-core/src/`（`wireframe.ts` など）、書き込み時の検査は `core/src/plugins/notations.ts`、描画は `web/src/render/` → 書き方の正本 `docs/guide/notation*.md`（例は検査される） | `markdown-core` の各 test、`core/src/service/notation-guide.test.ts`（ガイドの例が error・warning 0 件） |
| Web 画面 | `web/src/router/index.ts` → `views/` → `stores/`・`components/` → `api/`（mock も）。見た目は `packages/web/design.md` | 型検査（`vue-tsc`）と `web/src/api/mock/contract.test.ts`。UI テストは書かない |

- 新しいドメインは `core/src/service/domains/` と `server/src/routes/` の**新しいファイル**に作り、`core.ts`（facade）には委譲だけ、`app.ts` には `mountX(app, ctx)` の 1 行だけを足す。共有する状態は `server/src/context.ts` の `AppContext` に置く（根拠は Synapstor の KB `/projects/synapstor/adr/0022-refactoring-phases-and-split-timing`。リポジトリには無い）。経路の登録順は意味を持つので、`app.ts` の mount の順を入れ替えない。
- 分割より前からある例外: `core/src/service/` 直下の `worktrees.ts`・`move.ts`・`merge.ts` など、`server/src/` 直下の `sharing.ts`・`files.ts`・`download.ts`（`mountDownload` などの名前で `app.ts` から呼ぶ）。今あるものは動かさない。**新しく作るものは上の規則どおり** domains / routes に置く。
- 新しいファイルの先頭には、役割を 1〜3 行のコメントで書く。
- 経緯の文書（`docs/design/team/`、`phase1-report.md`、`compat-report.md`）は履歴。今の正は `decisions.md`。

## 品質ゲート

PR の前は **`npm run check`**（build・type-check・test・web の build を順に回す）。ESLint はない。
CI（`.github/workflows/ci.yml`）は `**/*.md`・`docs/**` だけの変更と draft の PR では走らず、月の無料枠が尽きると月末まで動かない（KB の `/ops/github-actions-quota`）。そのときは手元の `npm run check` が正。文書だけの PR でも、AGENTS_GUIDE・SKILL.md・記法ガイド・`docs/manual/` を直したら `npm run gen:manual`（同梱のマニュアル `core/src/manual/pages.generated.ts` を作り直す、decisions §44）と `npx vitest run packages/cli packages/core/src/service/notation-guide.test.ts packages/core/src/manual` を回す。
速く回すときは `npx vitest run <ファイル>` と `npx tsc -p packages/<名前>/tsconfig.json --noEmit`。UI テストは書かない。
契約テスト（楽観ロック・ガバナンス・トークン予算・ミラーの冪等性・markdown-core の往復）は core / markdown-core に置く。
