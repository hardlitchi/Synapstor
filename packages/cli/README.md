# @synapstor/cli

<!-- synapstor コマンド。 -->

役割: `synapstor` コマンド（init / serve / mcp / token / import / export / migrate / backup / health ほか）、AI クライアントへの接続設定とフック、エージェント向け手引き。

- 依存してよい相手: `@synapstor/core`、`@synapstor/mcp`、`@synapstor/server`、`@synapstor/shared`、`@synapstor/markdown-core`。
- 主な場所: `src/main.ts`（引数解釈）、`src/commands.ts`、`src/connect.ts`、`src/hooks.ts`、`src/snippets.ts`（`AGENTS_GUIDE` の正本）、`src/import.ts`、`src/health.ts`（`synapstor health`。serve の `/api/health` を HTTP で読む）。
- 読み始め: `src/bin.ts` → `src/main.ts`。
- テスト: `src/*.test.ts`。`snippets.test.ts` は手引きと `skills/synapstor-agent/SKILL.md` の一致を確かめる。`npx vitest run packages/cli`。
