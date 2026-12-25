# vellum から持ってきたもの（packages/web）

decisions §2「コピーして自分で持つ」の記録。共通パッケージにはせず、ここで直して使う。
直した点を vellum に戻すときは、この表の「変えた点」を見る。

- コピー元: vellum（Synapstor と同じ作者の非公開リポジトリ。持ってきた部分は Synapstor のライセンスで提供する。[LICENSE](../../LICENSE) を参照）
- コピー元の commit: `1b5ad28fdb03d5e2bf6346a956d69f86c5df4f7d`（vellum の `main` と同じ）
- コピーした日: 2026-10-29（M1-C）

## ファイルごとの出どころ

| Synapstor | vellum | 変えた点 |
| --- | --- | --- |
| `src/assets/tokens.css` | `frontend/src/assets/tokens.css` | 書体をシステムの書体に落とした（下記）。端末（`--term-*`）の配色を外した。差分の地（`--color-diff-*`）とエージェント製品の色（`--color-vendor-*`）を「金と朱の外側」に足した |
| `src/assets/design-system.css` | `frontend/src/assets/design-system.css` | 冒頭のコメントだけ |
| `src/assets/app.css` | `frontend/src/assets/app.css` | 1〜3 節（外枠・机の部品・`.sheet` と `.prose`）だけを持ってきた。印刷・スライドの節は外した。`.prose` の表・タスクリスト・アラートの見出し・狭い画面の段を足した（vellum では部品の scoped にあったもの）。`.kicker.no-caps` を足した |
| `design.md` | `design.md`（リポジトリ直下） | 要約して書き直した。金の用途 4 を「まだ送っていない変更」から「あなたの承認待ち」に替えた |
| `src/composables/useMermaid.ts` | `frontend/src/composables/useMermaid.ts` | `securityLevel: 'loose'` → `'strict'`。本文から変えさせない設定は `render/mermaidConfig.ts`。出力を DOMPurify（SVG の許可リスト）に通す。書体を `--font-body` から読む。描画に失敗したとき mermaid が body に残す要素を片付ける。svg の id を返す（全画面で付け替えるため） |
| `src/components/render/MermaidFigure.vue` | `frontend/src/components/editor/MermaidFigure.vue` | 失敗時に原文を出す。図の文字の書体を `--font-body` に。本文・プレビューでは全体が見えるまで縮め（縦は 70vh まで）、押すと全画面（`components/common/ZoomViewer.vue`）で開いてホイール・ドラッグ・ピンチ・キーで拡大・移動（`usePanZoom` / `render/panZoom.ts`）。本文の図はホイールも指も奪わない |
| `src/composables/useKatex.ts` | `frontend/src/composables/useKatex.ts` | 出力を DOMPurify に通す。`trust: false` を明示 |
| `src/components/render/MathFigure.vue` | `frontend/src/components/editor/MathFigure.vue` | コメントだけ |
| `src/composables/useRegexSearch.ts` | `frontend/src/composables/useRegexSearch.ts` | コメントだけ |
| `src/components/editor/FindReplacePanel.vue` | `frontend/src/components/editor/FindReplacePanel.vue` | `editorStore` / `uiStore` への依存を外し、props（`source` `textarea` `open` `seed`）と emits（`update:source` `close` `widen`）に分けた。「保管庫ぜんぶ」→「ナレッジ全体」 |
| `src/composables/useChartData.ts` | `frontend/src/composables/useChartData.ts` | `usePath` の `resolvePath` と `chartPlugin` の `ChartPluginParams` をこのファイルに写し、他の部品から切り離した |
| `src/composables/useChartGeometry.ts` | `frontend/src/composables/useChartGeometry.ts` | コメントだけ |
| `src/composables/useSanitize.ts` の `escapeHtml` | `frontend/src/composables/usePath.ts` | そのまま |

## 持ってこなかったもの

- **`ChartBlock.vue`**: `vaultStore` / `editorStore`・`useOpenApi` の YAML 解析・`Block` 型に強く結びついていて、
  切り離すと書き直しに近い。計算の composable 2 本だけ持ってきた。部品は M2 で markdown-core の
  `chart` fence と一緒に作る。
- **`useSanitizeHtml.ts`**: 拒否リスト方式なので使わない。`src/composables/useSanitize.ts`（DOMPurify の許可リスト）に置き換えた（decisions §2）。
- **`useMarkdown.ts`**: packages/markdown-core（M1-B）が持つ。Web は `src/render/markdownHtml.ts` で
  markdown-core の `parseBody` + `renderHtml` を呼び、`src/render/renderMarkdown.ts` で DOMPurify を通す（M3-a で仮の変換を置き換えた）。
- ストア・`DocumentView` / `BlockRenderer` / `EditorToolbar`: 作り直した（team/03 のランク C）。

## 書体の決定

**Google Fonts を読まず、システムの書体に落とす。** `--font-*` の先頭には vellum の書体名を残し、
手もとに入っていればそれが使われる。

- Synapstor は `127.0.0.1` で動き、スマホからは VPN 越しに開く（decisions §14）。外部の書体配信に
  頼ると、オフラインや配信元に届かない網で文字が出るまで待たされる。
- 書体を同梱（self-host）すると、和文の Noto Serif JP / IBM Plex Sans JP だけで数 MB になる。
  Phase 1 の配布物（`synapstor serve` が配る dist）に載せる重さに見合わない。
- KaTeX の書体だけは KaTeX の CSS が同梱の woff2 を読む（数式は外部由来の 1 つの組版、design.md）。

和文は macOS で Hiragino、Windows で Yu Mincho / Yu Gothic UI、Linux で Noto が当たる。
