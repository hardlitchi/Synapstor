# @synapstor/server

<!-- Hono のサーバー。/api と /mcp と Web 配信。 -->

役割: `/api`（REST + SSE）、`/mcp`（Streamable HTTP）、OAuth、パスキー、Web 配信。作者は Bearer トークンか Cookie から決める。

- 依存してよい相手: `@synapstor/core`、`@synapstor/mcp`、`@synapstor/shared`。
- 主な場所: `src/app.ts`（共通の middleware と mount の順）、`src/context.ts`（`AppContext`）、`src/routes/<領域>.ts`（`mountX(app, ctx)`）、`src/` 直下の `files.ts`・`download.ts`・`sharing.ts`（分割前からの経路）、`src/config-env.ts`（環境変数）、`src/auth.ts`、`src/oauth/`、`src/mcp-bridge.ts`、`src/sharing.ts`。
- 読み始め: `src/index.ts` → `src/app.ts` → 触る領域の `src/routes/*.ts`。REST の形は [`docs/design/api.md`](../../docs/design/api.md)。
- テスト: `src/route-policy.test.ts`（全経路の認可の分類。経路を足したら分類も足す）、`src/app.test.ts`（通し）、`src/oauth.test.ts`、`src/config-env.test.ts`。`npx vitest run packages/server`。
