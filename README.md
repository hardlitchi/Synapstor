# Synapstor

AI エージェント（Claude・Gemini・Antigravity ほか）と人が、仕様・記憶・作業履歴を共有するためのナレッジ基盤です。
エージェントは MCP で、人は Web エディタと Markdown ミラーで、同じ知識を読み書きします。

- **段階的に読む** — `search_index` はメタデータだけを 1 件 1 行で返し（10 件で 1,500 トークン以下）、本文は `fetch_node` で必要な節だけ取ります。
- **壊れない** — 変更はすべて全文スナップショットの版として追記され、物理削除はしません。物理削除の例外は、オーナーが Web で引退・保管済みのノードを「完全に消す」ときだけです。同時更新は `rev` による楽観ロックで検知します。
- **人が決める** — 人が書いた仕様（spec / adr）や保護されたノードへのエージェントの変更は「変更提案」になり、人が Web で承認します。
- **開始の 1 回で始められる** — `report_status` の開始の応答に、チームの規約の起動カード・プロジェクトの現況・未完了の task・整理の点検の要約を約 800 トークンで載せます（[decisions §51](docs/design/decisions.md)）。
- **ベンダーを選ばない** — ツール名・入力スキーマを Gemini でも通る形に揃え、状況ダッシュボードにはどのエージェントからも報告できます。
- **図も本文に書く** — mermaid（システムの構成図も）、画面の案（```` ```wireframe ````）、数式、GitHub 形式のアラートを本文の Markdown で書き、Web で描きます。書き方は [`docs/guide/notation.md`](docs/guide/notation.md)。

> 開発中のプロジェクトです。Phase 1（M0〜M4）の後も、マルチユーザー、OAuth、共有、リースなどを足してきました。
> **今の仕様の正は [`docs/design/decisions.md`](docs/design/decisions.md)**、REST API は [`docs/design/api.md`](docs/design/api.md) です。
> [`phase1-report.md`](docs/design/phase1-report.md) は 2026-10-29 時点の記録で、現状ではありません。

## パッケージ

npm workspaces のモノレポです。

| パッケージ | 役割 |
| --- | --- |
| `packages/shared` | 契約。ノード・版・セッションの zod スキーマ、エラーコード、MCP ツールの入力スキーマ、REST の型、ツール名規則 |
| `packages/markdown-core` | vellum 由来の Markdown 解析（Node / ブラウザ共用、DOM 非依存） |
| `packages/core` | SQLite（better-sqlite3 → node:sqlite）、マイグレーション、repository、サービス、ガバナンス、ミラー |
| `packages/mcp` | MCP ツール定義（transport 非依存） |
| `packages/server` | Hono: `/api`（REST + SSE）、`/mcp`（Streamable HTTP）、Web 配信 |
| `packages/cli` | `synapstor` コマンド（init / serve / mcp / login-url / token / import / export / migrate / backup） |
| `packages/web` | Vue 3 + Vite + Pinia の画面 |
| `plugins/plugin-example-runbook` | プラグインの見本（runbook の kind・checklist 記法・ツール） |

## 開発

Node.js 22.5 以上が必要です（推奨は Node 24）。

```bash
npm install
npm run build        # tsc -b（web 以外）
npm run type-check   # tsc -b + テストの型 + vue-tsc
npm test             # vitest run
npm run check        # 上の 3 つ + web の build（PR の前に）
npm run dev -w @synapstor/web     # 画面の開発サーバー
npm run build -w @synapstor/web   # 画面のビルド
npm run e2e          # 本物の serve + MCP + ブラウザの通し確認（初回は npx playwright install chromium）
```

better-sqlite3 はネイティブ拡張なので `optionalDependencies` にしています。入らない環境でも Node.js 組み込みの `node:sqlite` で動きます。

npm 12 は依存の install script を既定で止めます。`package.json` の `allowScripts` で、ビルドが要る `better-sqlite3` だけを許可し、`esbuild`（postinstall は配布バイナリの確認だけで、無くても動く）と `fsevents`（macOS 用。配布バイナリ同梱）は明示的に止めています。名前だけで許可しているのは、版を上げるたびに許可が外れて黙って `node:sqlite` に落ちるのを避けるためで、版そのものは `package-lock.json` が固定しています。install script を持つ依存が増えたら `npm install` の `install-scripts` 警告に出るので、必要なものだけ `allowScripts` に足してください。npm 11 以前はこの欄を読まず、従来どおり全部の script を走らせます。

`package-lock.json` を作り直すときに npm 10 が `Cannot read properties of null (reading 'edgesOut')` で止まる場合は、`npx npm@11.21.2 install` で作り直してください（vitest 4 のころの peer 依存で起きた npm 10 の不具合です。今の vitest 5 で再現するかは確かめていません）。

TypeScript はルートが 7 で、`packages/web` だけ 5.7 を持ちます。vue-tsc が TypeScript 7 で動かないためで、`packages/web/scripts/vue-tsc.cjs` が web の 5.7 を vue-tsc に渡します（vue-tsc が 7 に対応したら外します）。

## 使う

### Docker（compose）で動かす

```bash
cp .env.example .env              # SYNAPSTOR_HUMAN_NAME を書く
docker compose up -d
docker compose logs synapstor     # 1 回限りのログイン URL
docker compose exec synapstor synapstor token create --actor agent:claude-code
```

設定・DB・ミラーはボリューム（`/data`）に入ります。リバースプロキシ（nginx / Caddy）の後ろに置く方法、
プロキシが別拠点のときの TLS + クライアント証明書、バックアップと更新は [`docs/guide/docker.md`](docs/guide/docker.md) にあります。

### コマンドで動かす

```bash
synapstor init --name <あなたの名前>   # 設定・DB・AGENTS.md・人のトークン
synapstor serve                         # http://127.0.0.1:7777（表示されるログイン URL を開く）
synapstor token create --actor agent:claude-code
synapstor import docs --kind spec       # 既存の Markdown フォルダを取り込む（1 回限り）
```

はじめかたとスマホ（Tailscale）からの使いかたは [`docs/guide/getting-started.md`](docs/guide/getting-started.md)、
Claude Code・Gemini CLI・Antigravity・Codex CLI のつなぎかたは [`docs/guide/agents.md`](docs/guide/agents.md) にあります。

## 文書

- [`docs/design/requirements.md`](docs/design/requirements.md) — 要件（SRS-SYNAP-001）
- [`docs/design/decisions.md`](docs/design/decisions.md) — 設計決定（これが正）
- [`docs/design/api.md`](docs/design/api.md) — REST API
- [`docs/design/sharing.md`](docs/design/sharing.md) — ナレッジの書き出し・取り込み（共有）の設計。git のリポジトリで個別のインスタンスの間を受け渡す展開した木（`export bundle --dir`）は §8
- [`docs/design/requirements-additions.md`](docs/design/requirements-additions.md) — 追加要件
- [`docs/glossary.md`](docs/glossary.md) — 用語集（画面の語とコードの識別子の対応）
- [`docs/guide/notation.md`](docs/guide/notation.md) — 本文の記法（GFM・アラート・数式・リンク・添付・スライド）。図は [`notation-diagrams.md`](docs/guide/notation-diagrams.md)（mermaid・wireframe）、表・段落だけの見た目は [`notation-style.md`](docs/guide/notation-style.md)
- [`docs/guide/design.md`](docs/guide/design.md) — デザイン（本文の書体・大きさ・色と表の見た目。全体の既定・ノードごとのタグ `design:<名前>`・書き出し / 取り込み）
- [`docs/guide/getting-started.md`](docs/guide/getting-started.md) — はじめかた（init / serve / エージェントの接続 / Tailscale）
- [`docs/guide/docker.md`](docs/guide/docker.md) — Docker（compose + .env）で動かす・リバースプロキシ・バックアップ
- [`docs/guide/agents.md`](docs/guide/agents.md) — エージェントのつなぎかたと AGENTS.md
- [`docs/guide/claude-connector.md`](docs/guide/claude-connector.md) — claude.ai のカスタムコネクタ（OAuth）でつなぐ
- [`docs/guide/plugins.md`](docs/guide/plugins.md) — プラグインの書きかた
- [`docs/guide/adding-a-tool.md`](docs/guide/adding-a-tool.md) — MCP ツールを足す手順（開発者向け）
- [`docs/guide/similarity.md`](docs/guide/similarity.md) — 内容の近さ（近いナレッジ・重複の候補・地図）。言葉の意味で測るための Ollama + bge-m3 の導入手順と推奨スペックもここ
- [`docs/guide/forges.md`](docs/guide/forges.md) — GitHub・GitLab・Forgejo の PR と検査（CI）を「リポジトリ」画面に出す（読み取り専用のトークンの作りかたと渡しかた）
- [`docs/design/compat-report.md`](docs/design/compat-report.md) — マルチベンダー互換の確認結果（2026-10-29 時点の記録）
- [`docs/design/phase1-report.md`](docs/design/phase1-report.md) — Phase 1 時点の報告（履歴。要件との対応・測定・積み残し）
- [`skills/synapstor-agent/SKILL.md`](skills/synapstor-agent/SKILL.md) — Synapstor を使うエージェント向けの Skill（AGENTS.md の節と同じ本文）
- [`CLAUDE.md`](CLAUDE.md) / [`AGENTS.md`](AGENTS.md) — このリポジトリで作業するエージェント向けの約束。**コードを触るならまず CLAUDE.md**（機能を足す場所と順序の表がある）。決定の経緯や ADR の本文は Synapstor 自身の KB にあります

## ライセンス・貢献

[Apache License 2.0](LICENSE)（[NOTICE](NOTICE)）。`packages/markdown-core` と `packages/web` の一部は、同じ作者の vellum から移植したもので、同じライセンスで提供します（各 `VELLUM.md`）。

個人で保守しているプロジェクトで、コードの多くは AI エージェント（Claude Code など）の支援を受けて書いています。
不具合の報告・要望は Issue へ、脆弱性は [SECURITY.md](SECURITY.md) の手順で非公開に報告してください。貢献のしかたは [CONTRIBUTING.md](CONTRIBUTING.md)、行動規範は [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) にあります。
