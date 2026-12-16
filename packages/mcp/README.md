# @synapstor/mcp

<!-- MCP ツール定義。transport には依存しない。 -->

役割: MCP ツールの定義と呼び出し、出力の text 整形、initialize の instructions とオンボード用プロンプト。HTTP や stdio には依存しない。

- 依存してよい相手: `@synapstor/core`、`@synapstor/shared`。
- 主な場所: `src/server.ts`（`callCoreTool`、`READ_ONLY_TOOLS`）、`src/format.ts`（出力の text）、`src/instructions.ts`、`src/proxy.ts`（stdio からサーバーへ中継）。
- 読み始め: `src/server.ts`。足しかたは [`docs/guide/adding-a-tool.md`](../../docs/guide/adding-a-tool.md)。
- テスト: `src/server.test.ts`、`src/proxy.test.ts`、`src/tool-classification.test.ts`（新ツールは READ_ONLY_TOOLS か `WRITE_TOOLS`（このテスト内）に足す）。`npx vitest run packages/mcp`。
