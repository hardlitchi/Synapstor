# 貢献のしかた

Synapstor に関心を持ってくださってありがとうございます。個人で保守しているため、次のように進めてください。

## はじめに

- **脆弱性は Issue に書かず、[SECURITY.md](SECURITY.md) の手順で非公開に報告してください。**
- 不具合の報告・要望は Issue のテンプレートからどうぞ。
- 大きめの変更（新しい機能、API・MCP ツール・DB スキーマの変更）は、PR の前に Issue で相談してください。設計の正は [`docs/design/decisions.md`](docs/design/decisions.md) で、これと食い違う変更は取り込めないことがあります。
- 返事には時間がかかることがあります。

## 開発の流れ

Node.js 22.5 以上（推奨 24）。

```bash
npm install
npm run check        # build・type-check・test・web の build を順に回す
```

PR を出す前に `npm run check` を通してください。ESLint はありません。
手元で速く回すなら `npx vitest run <テストファイル>` と `npx tsc -p packages/<名前>/tsconfig.json --noEmit` が使えます。

機能を足すときに触る場所は [`CLAUDE.md`](CLAUDE.md) の「機能を足す場所と順序」、MCP ツールの足しかたは [`docs/guide/adding-a-tool.md`](docs/guide/adding-a-tool.md) にあります。

## 書きかたの約束

[`CLAUDE.md`](CLAUDE.md) と [`AGENTS.md`](AGENTS.md) に、人にもエージェントにも共通の約束があります。主なもの:

- ESM。相対 import には `.js` を付ける。
- SQL は `packages/core/src/db/` と `packages/core/migrations/` にだけ書く。適用済みのマイグレーションは書き換えない。
- 物理削除をしない。版（revisions）は追記のみ。
- 作者はツール引数・リクエスト本文から受け取らない（トークンか Cookie から決める）。
- コメントは「なぜそうなっているか」を書く。画面の文言は日本語、エージェントに見せる文字列は英語。

## ライセンス

PR を送ることで、その変更がこのリポジトリの [LICENSE](LICENSE) で提供されることに同意したものとします。
