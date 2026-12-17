# @synapstor/markdown-core

<!-- vellum 由来の Markdown 解析。Node とブラウザで共用する。 -->

役割: Markdown の解析・往復（解析して元の文字列に戻せる）・frontmatter・見出しや内部リンクの抽出。DOM に依存しない。

- 依存してよい相手: なし（Vue・Pinia・API・DOM に依存しない）。
- 主な場所: `src/analyze.ts` `block.ts` `inline.ts` `frontmatter.ts` `rewrite.ts` `roundtrip.ts`、公開は `src/index.ts`。
- 読み始め: `src/index.ts`。vellum から何をどう変えたかは [`VELLUM.md`](VELLUM.md)。
- テスト: `tests/` と `src/*.test.ts`（往復テストが契約）。`npx vitest run packages/markdown-core`。
