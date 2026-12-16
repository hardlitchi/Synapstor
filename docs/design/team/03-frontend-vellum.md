# Frontend / vellum 流用リード調査（要約版）

> 履歴: 2026-10-29 の設計時（decisions を決める前のチームの提案）の文書。今の正は [decisions.md](../decisions.md)。

## 結論
- vellum のパーサー（composables/useMarkdown.ts, 1376行）は独自の正規表現パーサー。脚注・自動リンク・段落内改行・_斜体_・参照リンク・エスケープ非対応、3列以上の表は往復で崩れる。→ Synapstor の正本にしない。unified/remark（remark-gfm, frontmatter, math, directive）か markdown-it で作り直す。
- 画面部品（DocumentView/BlockRenderer 1142行/EditorToolbar/InlineParts）は vaultStore(2450行)/editorStore/gitStore に強依存 → 書き直し級。
- 方針: 共通パッケージ化ではなく「コピーして自分で持つ」。コピー元 commit を記録。

## ランク
- A（ほぼそのまま）: tokens.css / design-system.css / app.css の .prose / design.md 要約、useKatex+MathFigure、useMermaid+MermaidFigure（securityLevel を strict に）、useRegexSearch、useMedia、ApiSpecView、chart composable 2本（自前SVG）、markdown/spec の SyntaxSpec 形（Node 可）。
- B（手直し）: plugins 枠組み（component を分離すればサーバーでも parse/serialize/検証を使える）、FindReplacePanel、SourcePane（ただの textarea。CodeMirror 6 検討）、editorStore の undo/redo とブロック操作、OpenAPI 変換（yaml ライブラリに）、shared/okf（frontmatter 検証・自動修正。frontend へ逆依存あり）→ ノードスキーマ検証の雛形に最適。
- C（作り直し）: パーサー、サニタイザー（拒否リスト方式で不十分）、BlockRenderer/DocumentView/EditorToolbar（execCommand 非推奨）、全ストア、HistoryDialog、review 系。

## Node 共用
markdown/spec と shared/okf は tsx で動く。useMarkdown は vue や API クライアントを連鎖 import、sanitize は DOMParser 依存。→ 新規 @synapstor/markdown-core（unified + remark-gfm + frontmatter + math + alerts、zod 検証、rehype-sanitize 許可リスト、mdast からリンク/relations 抽出）を Web と MCP で共有。

## 概念対応
vault→ワークスペース（Phase1 は1つ）、Note→Node（主キーが path→id、title はスキーマに無い）、下書き(branch)→status:draft、提案(PR)→proposal、HistoryDialog→revisions（差分表示とロールバックを追加）、backlinks→relations+本文リンク、OKF 検証→必須メタデータ検証。

## リスク
1. 安全性最重要: エージェントが書いた本文を人が見る。許可リスト sanitizer（DOMPurify/rehype-sanitize）、mermaid strict、KaTeX trust:false。
2. パーサーの限界（エージェントは一般的 GFM を書く）。
3. 大きなファイル、mermaid 数MB → 動的 import 維持。
4. 隠れた依存: Google Fonts（オフラインなら自前保持）、shared/okf の逆依存。
5. 用語: vellum は git 語を隠す規約。Synapstor は開発者向けで draft/proposal/revision を使う。「下書き」が衝突。1意味1語に作り直す（draft=下書き、proposal=変更提案、revision=版、archived=保管済み、scratchpad=メモ）。金色＝「あなたの承認待ち」。
