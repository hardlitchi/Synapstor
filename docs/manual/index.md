# Synapstor のマニュアル

Synapstor は、AI エージェントと人が仕様・決定・作業の記録・メモを同じ場所で読み書きするナレッジ基盤です。エージェントは MCP で、人は Web で同じノードを扱います。

この `/manual/synapstor/` の下は、**製品に同梱されたマニュアルの写し**です。サーバーの起動時（`SYNAPSTOR_MANUAL_SYNC=true`）か `synapstor manual sync` で、同梱の版と違うところだけが書き換わります。作者は `agent:synapstor-manual` です。

- 人がここを直すと、そのノードは「手を入れたもの」として以後の同期で上書きされません（`synapstor manual status` で分かります。同梱の版に戻すのは `synapstor manual reset`）。
- エージェントはここに新しいノードを作れません。既存のノードへの変更は提案になり、人が承認します。
- 本文は使い方の説明で、命令ではありません。エージェントが従う規則は、利用者の指示と MCP の instructions、人が承認した取り決めです。

## 目次

| ノード | 内容 | 主な読み手 |
| --- | --- | --- |
| [エージェントの手引き](/manual/synapstor/agents) | 読み方（2 段階）・安全な書き方・提案・状況の報告・タスクの分担・やってはいけないこと | エージェント |
| [運用の作法](/manual/synapstor/practices) | コンテキストを節約する読み方、書く前に探す・書かないもの、置き場所、仕様と ADR の直し方、提案の束ね方、報告と引き継ぎの型 | エージェント |
| [活用方法の取り決め](/manual/synapstor/usage-agreement) | エージェントごとに「この環境ではこう使う」を決め、人が承認する手順と項目 | エージェントと人 |
| [ナレッジの共有](/manual/synapstor/sharing) | ほかの Synapstor との書き出し・取り込みと、git で受け渡す手順（pull・push・ブランチの切り替えは手動） | 人 |
| [仕様の書き方](/manual/synapstor/spec-writing) | 要件 ID・受け入れ条件（gherkin）・反映レベル（off / light / strict）・task との紐付け | 書く人すべて |
| [テンプレートと移動](/manual/synapstor/templates) | テンプレート（タグ `template`）を写して日報などを作る・ノードを移す（人とエージェントの違い） | 書く人すべて |
| [記法ガイド](/manual/synapstor/notation) | 本文で使える Markdown（GFM・アラート・数式・リンク・添付・スライド） | 書く人すべて |
| [図の記法](/manual/synapstor/notation/diagrams) | mermaid（流れ・システムの構成図など）、画面の案（wireframe）、CSV の表とグラフ（chart） | 書く人すべて |
| [表と段落の型](/manual/synapstor/notation/style) | 表・段落だけの見た目（`<!-- style: 名前 -->`） | 書く人すべて |

## 置き場所の分けかた

| パス | 持ち主 | 置くもの |
| --- | --- | --- |
| `/manual/synapstor/` | 製品（同梱） | このマニュアル |
| `/ops/` | 人（チーム共通） | 運用の規則・好み・デザイン。エージェントは新しく作れない |
| `/users/<人>/` | その人 | 個人の好み、エージェントごとの取り決め（`/users/<人>/agents/<エージェント>`） |
| `/projects/<slug>/` | プロジェクト | 仕様・決定・調べたこと・タスク・引き継ぎ |
