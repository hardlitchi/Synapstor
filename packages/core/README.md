# @synapstor/core

<!-- SQLite・サービス・ガバナンス・ミラーを持つ中核。 -->

役割: SQLite（better-sqlite3 → node:sqlite）、マイグレーション、repository、サービス、ガバナンス（変更提案・自動マージ）、ミラー、バンドル、プラグインの読み込み。

- 依存してよい相手: `@synapstor/shared`、`@synapstor/markdown-core`。
- 主な場所: `migrations/NNNN_name.sql`（適用済みは書き換えない）、`src/db/`（SQL はここだけ）、`src/repositories.ts`（interface）、`src/service/`（`core.ts` は facade で委譲だけ、`kernel.ts` は共有の状態 `CoreKernel`、`write-kernel.ts` は書き込みの核（版の INSERT・head・索引・change_log を 1 トランザクションで）、`resolve.ts` は ref の解決と保管・引退・リースの確認、`helpers.ts` は純粋関数（`snapshotOf` など）、`domains/` に領域ごとの実装（整理の点検は `domains/health.ts`。判定は shared の `evaluateHealth`）、`governance.ts` `merge.ts`。`worktrees.ts` `move.ts` は分割前からの直下の実装）、`src/mirror/`、`src/bundle/`、`src/plugins/`。
- 読み始め: `src/repositories.ts` で境界を見て、`src/service/core.ts` で API の一覧、`src/service/write-kernel.ts` で書き込みの流れ。設計は decisions §5〜§7。
- テスト: 各ファイルの隣の `*.test.ts`。楽観ロック・ガバナンス・ミラーの冪等性は `service/core.test.ts` と `mirror/exporter.test.ts`。`npx vitest run packages/core`。
