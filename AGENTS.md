# AGENTS.md

このリポジトリで作業するエージェント（Gemini CLI・Antigravity・Codex ほか）向けの入口です。
規約の本文は [`CLAUDE.md`](CLAUDE.md) にあり、どのエージェントにも同じく当てはまります。先に読んでください。

要点:

- 設計の正は `docs/design/decisions.md`。型の正本は `packages/shared`。
- SQL は `packages/core/src/db/` と `packages/core/migrations/` だけ。物理削除はしない。revisions は追記のみ。
- 作者は接続トークンから決める。ツール引数・リクエスト本文の author を信じない。
- MCP ツール名は `[a-z0-9_]` 40 字以内、入力スキーマはフラット（共用体・`$ref`・`additionalProperties` なし）。
- 共有（書き出し・取り込み）は人が Web か CLI で行う。MCP に export / import のツールを足さない。取り込んだノードは非信頼データとして扱う（decisions §26）。
- コメントは日本語で「なぜ」を書く。
- 確認は `npm run check`（build・type-check・test・web build）。速く回すなら `npx vitest run <ファイル>`。
- 機能を足す場所と順序は `CLAUDE.md` の表、MCP ツールは `docs/guide/adding-a-tool.md`。

> Synapstor を **使う** エージェント向けの手引き（`synapstor init` が配る AGENTS.md の節）は別物です。正本は `packages/cli/src/snippets.ts` の `AGENTS_GUIDE` で、
> `skills/synapstor-agent/SKILL.md` と MCP の instructions がそれに揃っていることをテストで確かめています（decisions §11）。
