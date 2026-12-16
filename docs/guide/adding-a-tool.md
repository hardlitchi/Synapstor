# MCP ツールを足す（チェックリスト）

<!-- コアの MCP ツールを足すときに触るファイルと、漏れを教えてくれるテストの一覧。 -->

**先に読む**: decisions §10・§11 は「ツールは足さない」方針です。`propose_mutation` や `search_index` の引数で足りないなら、まずそちらを広げます。足りないときだけ Issue で相談してください。プラグインで済むなら [plugins.md](plugins.md)（コアには足さない）。

ツールの数の正は `CORE_TOOL_NAMES.length` です（文書の数字は後から古くなります）。

## 手順

1. `packages/shared/src/tools/names.ts` の `CORE_TOOL_NAMES` に名前を足す（`^[a-z0-9_]{1,40}$`、`__` は含めない）。
2. `packages/shared/src/tools/schemas.ts` に `XxxInput` と `CORE_TOOLS` の項目を足す。フラットに書く（共用体・`$ref`・`const`・nullable・`.default()` を使わない）。説明は英語。
3. `npx vitest run -u packages/shared` で golden（`tools/__snapshots__/core-tools.json`、`core-tools-issues.json`）を更新し、差分を目で確かめる。`schema-snapshot.test.ts` のサイズ予算（全体 16,500 字、1 ツール 3,000 字）に余白は小さいので、超えたら先に引数・説明を削る。
4. `packages/core/src/service/domains/<領域>.ts` に関数を書き、`service/core.ts`（facade）に委譲するメソッドを足す（`parseInput(XxxInput, input, 'xxx')` で検証、書き込みは 1 トランザクション）。型は `service/types.ts`。SQL は `core/src/db/` と `migrations/` だけ。
5. `packages/mcp/src/format.ts` に text の整形を足す。`content[0].text` だけで次の操作に進めること（`rev`・`next_cursor`・次の一手を入れる）。
6. `packages/mcp/src/server.ts` の `callCoreTool` に case を足す（無いと tsc が落ちる）。
7. **読むだけのツールなら、同じ `server.ts` の `READ_ONLY_TOOLS` に足す。** tsc は教えてくれません。足し忘れると、`readOnlyHint` が付かず自動承認されず、OAuth の読み取り専用接続（`synapstor:read`）の `tools/list` から黙って消えます。書き込みを伴うツールは、代わりに `packages/mcp/src/tool-classification.test.ts` の `WRITE_TOOLS` に足します（どちらにも無いと、そのテストが落ちます）。
8. テストを足す: `packages/mcp/src/server.test.ts`（名前・スキーマ・呼び出し・エラーの hint）。読むだけなら `packages/server/src/oauth.test.ts` の読み取り専用接続の列挙も更新する。
9. エラーは `SynapstorError`（`hint` 必須・英語）。
10. 手引きを同時に直す。**この 3 点は本文を揃える**:
    - `packages/cli/src/snippets.ts` の `AGENTS_GUIDE`（正本）
    - `skills/synapstor-agent/SKILL.md`（`AGENTS_GUIDE` と同じ本文を手でコピーする。生成スクリプトは無い）
    - `packages/mcp/src/instructions.ts` の `SYNAPSTOR_INSTRUCTIONS`（要約。1,200 字以内）と `ONBOARD_PROMPT`

    `packages/cli/src/snippets.test.ts` は「SKILL が AGENTS_GUIDE を含む」「手引きが挙げたツール名が実在する」を確かめますが、**新ツールの載せ忘れは検出しません**。自分で確かめてください。`docs/guide/agents.md` の要約もテストが無いので目で追います。
11. Gemini 互換: `assertGeminiCompatibleSchema()`（`shared` のテストが全ツールに対して回す）が通ること。
12. `decisions.md` に判断を追記する。数字が出る場所（decisions §10、`schemas.ts` のコメント）も直す。

## 確かめる

```bash
npx vitest run packages/shared packages/mcp packages/server packages/cli   # 速く回す
npm run check                                                              # PR の前
```

動いているサーバーに対しては、ビルドのあと `scripts/check-tools.mjs` が実際の `tools/list` を各ベンダーの制約で検査します（結果の読みかたは [compat-report.md](../design/compat-report.md)）。

```bash
SYNAPSTOR_URL=http://127.0.0.1:7777 SYNAPSTOR_TOKEN=syn_... node scripts/check-tools.mjs
```
