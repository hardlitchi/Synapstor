# @synapstor/shared

<!-- 契約のパッケージ。型・スキーマ・規則の正本の入口。 -->

役割: 全パッケージが共有する契約。ノード・版・セッションの zod スキーマ、エラーコード、MCP ツールの入力スキーマ、REST の型、ツール名規則。型の正本はここ。

- 依存してよい相手: なし（他の `@synapstor/*` に依存しない）。
- 主な場所: `src/node.ts` `revision.ts` `session.ts`（データ）、`api.ts`（REST の型）、`errors.ts`、`todo.ts`（タグの解釈）、`health.ts`（整理の点検の規則・設定 `/ops/health`・判定。core と Web の見本が同じ関数を使う、decisions §50）、`tools/`（`names.ts` `schemas.ts` `json-schema.ts` と golden）。
- 読み始め: `src/index.ts` から、気になる型へ。ツールは [`docs/guide/adding-a-tool.md`](../../docs/guide/adding-a-tool.md)。
- テスト: `src/contract.test.ts`、`src/tools/*.test.ts`（スキーマのサイズ予算と Gemini 互換）。`npx vitest run packages/shared`。
