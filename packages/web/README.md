# @synapstor/web

<!-- Vue 3 の画面。tsc -b の外にあり、vue-tsc で検査する。 -->

役割: 人が使う画面（Vue 3 + Vite + Pinia）。見た目の正は [`design.md`](design.md)、vellum からの移植は [`VELLUM.md`](VELLUM.md)。

- 依存してよい相手: `@synapstor/shared`、`@synapstor/markdown-core`（core・server には依存しない。サーバーとは REST で話す）。
- 主な場所: `src/router/`、`src/views/`、`src/stores/`、`src/components/`、`src/api/`（`http.ts` が本物、`mock/` が開発用の第 2 の実装）。
- 読み始め: `src/main.ts` → `src/router/index.ts` → 気になる `views/`。
- TypeScript: ルートは 7 だが、web だけ 5.7 を持つ（vue-tsc が 7 で動かない）。`scripts/vue-tsc.cjs` が web の 5.7 を vue-tsc に渡す。vue-tsc が 7 に対応したら外す。
- テスト: 画面のテストは書かない。`npm run type-check -w @synapstor/web`（vue-tsc）と、リポジトリ直下の `npm run e2e`。
