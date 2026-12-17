# Agent-Ops / MCP リード提案（要約版）

> 履歴: 2026-10-29 の設計時（decisions を決める前のチームの提案）の文書。今の正は [decisions.md](../decisions.md)。

## ツール
共通: @modelcontextprotocol/sdk (TS)、zod 入力、outputSchema + structuredContent、content[0].text はコンパクト。ID=ULID、ref は id/path 両対応。rev = 単調増加整数 revNo + revId。

| ツール | Phase | 概要 |
|---|---|---|
| search_index | 1 | query/kind/tags(AND)/status(既定 active+draft)/path_prefix/limit≤25(既定10)/cursor/fields → items[{id,path,kind,tldr,tags,status,rev,updated}], next_cursor, total_est |
| fetch_node | 1 | ref, sections[], outline_only, max_chars(既定8000), offset, include[relations,backlinks,frontmatter], rev → meta, body, outline, truncated, next_offset |
| create_node | 1 | path, kind, tldr≤200, tags, body, relations, status(既定 draft), idempotency_key |
| propose_mutation | 1 | ref, base_rev(必須), ops[replace_body/replace_section/patch(unified diff)/append], tldr, tags, relations, new_path, reason(必須) → outcome applied/proposed |
| archive_node | 1 | ref, base_rev, reason。物理削除なし |
| list_revisions / diff_revisions | 1 | 履歴と unified diff |
| validate_content / describe_schema | 1 | ドライラン検証、kind とスキーマ・記法一覧 |
| get_relations, list/get/withdraw_proposal | 2 | |

エージェントに出さない（human セッション専用）: approve/reject_proposal, restore_revision, unarchive, set_protection/owner, purge(管理CLIのみ・既定無効), プラグイン有効化。tools/list に出さない。HTTP ではトークンスコープ agent/human で分離。

## トークン節約（NFR-02）
- 1件約120トークン。tldr は検索時150字で切る、tags 最大5個 +n。本文/作者/relations 返さない。
- text は TSV 風1行: `id|kind|path|status|r12|tags|tldr`。
- CI でトークン予算テスト。cursor は不透明 base64（score+id+query hash）。
- fetch_node: outline_only → sections 指定、max_chars/offset、collapse_blocks で大きな mermaid を `[mermaid: 42 lines, #anchor]` に置換。

## 安全性
- REVISION_CONFLICT: base_rev/head_rev/head 情報/diff_base_to_head(2000字上限)/your_ops_rebase(clean|conflict)/hint。auto_rebase:true 明示時のみ自動適用。
- TLDR_STALE: 本文変更時 tldr 必須。同一かつ diff>15% or 見出し変化でエラー。据え置きは tldr_unchanged_ack + reason。
- ガバナンス: owner=human:*、protected、保護 path、active な spec/adr → outcome proposed。エージェント自作の memory/scratchpad/task は直接更新可。
- author はサーバーが決める（stdio は起動引数/env、HTTP は Bearer principal）。エージェントは human を名乗れない。
- 上限: 本文256KB、tags20、ops50、書き込み30/分、同一ノード1回/秒、未処理提案20/エージェント、idempotency_key。
- エラーコード: REVISION_CONFLICT, TLDR_STALE, VALIDATION_FAILED, PROTECTED_REQUIRES_PROPOSAL, RATE_LIMITED, NOT_FOUND(did_you_mean)。全て hint 付き。

## Resources / Prompts / Transport
- synapstor://node/{id}, @{rev}, #{anchor}, path/{+path}, proposal/{id}, schema/{kind}。subscribe で更新通知。
- prompts: onboard, write_adr, summarize_for_tldr, resolve_conflict。skills/synapstor-agent/SKILL.md も配布。
- stdio（既定）+ Streamable HTTP（Hono 上、Bearer/OAuth、Origin 検証、localhost バインド）。共通 SynapstorCore の薄い層。

## プラグイン
- 1 npm パッケージに server/web 両方。package.json の "synapstor" に apiVersion, id, trust, server, web, capabilities, permissions。
- server: definePlugin({setup(ctx)}) で registerNotation(fence, validate, summarize), registerKind(frontmatterSchema, requiredSections, governance), registerTool(名前に plugin_id. 前置、書き込みは Core 経由のみ), hooks(beforeWrite/afterCommit/export/ingest), registerEmbeddingProvider。
- web: vellum の BlockPlugin（fence/parse/serialize/component）互換。fence をキーに server=検証・要約、web=描画。@synapstor/plugin-api に型を切り出す。
- 読み込み: synapstor.config.ts に明示列挙、自動検出なし。
- 信頼: 同一プロセスなので完全隔離不可。明示許可のみ。community の validator は worker_threads/isolated-vm（200ms/64MB）。ツール/フック付きは `synapstor plugin allow` まで無効。Node Permission Model も。ツール説明文の長さ/内容チェック（tool poisoning 対策）。

## 記法のサーバー検証
- error（拒否）: frontmatter スキーマ違反、必須節欠落、YAML 破損。warning（保存＋lint_status）: mermaid 等の記法エラー。
- GFM: remark-parse + remark-gfm の mdast を節単位 fetch/置換/outline に共用。frontmatter: gray-matter/yaml + zod。
- mermaid: ヘッドレス描画はしない。mermaid.parse() を happy-dom シムのワーカーで遅延ロード、@mermaid-js/parser も。100ms タイムアウト、ハッシュキャッシュ、失敗時 lint_status unknown。
- KaTeX は renderToString(throwOnError) で同期検証。PlantUML 等はプラグイン任せ。
- ルールは CLI (synapstor lint)/MCP/取り込みで同一実装。
