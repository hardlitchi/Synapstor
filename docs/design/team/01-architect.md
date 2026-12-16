# Architect 提案（要約版）

> 履歴: 2026-10-29 の設計時（decisions を決める前のチームの提案）の文書。今の正は [decisions.md](../decisions.md)。

## 結論
- npm workspaces モノレポ + TS project references。packages: shared（型・zod・記法spec）/ core（サービス層・Kysely・migrations・plugin host・change_log）/ mcp（transport 非依存の createMcpServer(core, actor)）/ server（Hono: /api REST+SSE, /mcp Streamable HTTP, web 配信）/ web（Vue3+Vite+Pinia）/ cli（init/serve/mcp/export/token/migrate/import）。plugins/、docs/。
- TS ESM、Node 24。Kysely で SQLite と Postgres を1つの型で。SQLite は better-sqlite3（optional）→ node:sqlite フォールバック（vellum driver.ts 流）。WAL, foreign_keys, busy_timeout=5000, BEGIN IMMEDIATE。Kysely Migrator 番号付き。
- vitest を導入（楽観ロック・ガバナンス・ミラー冪等性の契約テスト）。

## データモデル（ULID）
- nodes: 最新版の投影（id, path, kind, title, tldr, status, tags_json, body, head_revision_id, protection open/review_required, created_by...）。UNIQUE(path) WHERE status<>'archived'。
- revisions: append-only の正。全文スナップショット。state applied/proposed/rejected/conflicted。author, source(mcp/web/mirror/cli), message, idempotency_key。トリガで本文変更禁止。
- relations（explicit / wikilink 自動抽出）, node_tags, nodes_fts（FTS5 trigram、2文字以下は LIKE）, change_log（outbox）, reviews, api_tokens/sessions。Phase 2: chunks, embeddings, embedding_jobs。
- 楽観ロック: INSERT revision → UPDATE nodes ... WHERE head_revision_id=:base、0件で CONFLICT。idempotency_key。
- tldr: 本文変更時必須、同値なら tldr_reviewed:true。
- ガバナンス: GovernancePolicy が apply/propose を決定。人間作成の spec/adr は review_required。承認時 parent が head でなければ conflicted。
- archive はリビジョン1つ。物理削除は core に書かない。

## プロセス
- `synapstor serve` 常駐1プロセス（/api, /mcp, web, MirrorExporter）。`synapstor mcp` stdio は別プロセスで DB 直開き（常駐なしでも動く）。change_log + mirror_lease で連携。
- プラグイン: SynapstorPlugin{name, version, setup(ctx)}。ツール/リソース/プロンプト（plugin名.tool）、kind+zod スキーマ、beforeMutation/afterCommit、記法ハンドラ、EmbeddingProvider。synapstor.config.ts に列挙、信頼済みのみプロセス内。組込み kind/mermaid 検証もプラグインで実装。web 描画プラグイン配信は Phase 3。

## Markdown / ミラー
- 本文は frontmatter 除いた生 Markdown、メタは列。サーバーは unified/remark で抽出。記法の正は vellum docs/format を継承。
- 一方向ミラー: mirror/<path>.md、frontmatter キー順固定、生成物コメント、tmp→rename、manifest hash でスキップ、archived は木から外す、export --full。
- 双方向（Phase 2）: chokidar、frontmatter id で同一性、revision を base に、古ければ提案化 + *.conflict.md。

## 埋め込み
- Phase 1 は入れない（FTS5+絞り込み）。インターフェースだけ。Phase 2: sqlite-vec / pgvector、provider プラグイン（transformers.js multilingual-e5-small 既定、Ollama、OpenAI 互換）、RRF 融合。

## 認証
- stdio: SYNAPSTOR_ACTOR、role agent 固定。HTTP: 127.0.0.1、Host/Origin 検証、/mcp は Bearer（SHA-256 保存、safeEqual）。Web: 起動時1回限りログイン URL → HttpOnly SameSite=Strict Cookie、role human。author はトークンから決定。Phase 3 で OIDC / MCP OAuth。

## Web（vellum からコピー改修）
- tokens/design、markdown/spec、mermaid/katex、plugins registry 等。DocumentHost interface で store 結合を切る。OAuth/branch/terminal/vault groups は捨てる。

## Phase 1 MVP
モノレポ雛形、core（SQLite+Kysely, FTS5, 楽観ロック, ガバナンス, 削除禁止トリガ）、MCP（search_index, fetch_node, create_node, propose_mutation, archive_node, list_revisions、node resource、stdio+HTTP）、HTTP API（CRUD/検索/履歴差分/提案承認/SSE）、Web（ツリー/閲覧/分割編集/メタ欄/履歴差分/提案受信箱/⌘K）、一方向ミラー、CLI、Plugin API v0 + plugin-mermaid。
Phase 2: 双方向、埋め込み、Postgres、添付ストレージ。Phase 3: レビュー本格化、3-way、OIDC、web プラグイン配信。
