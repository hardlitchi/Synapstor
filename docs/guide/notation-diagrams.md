# 図の書き方

Synapstor の本文に書く図（mermaid・wireframe・chart）の正本。KB の `/manual/synapstor/notation/diagrams` はこのファイルから作られる。入口は [notation.md](notation.md)。

図はコードブロックの**名前**で描き分けます。生の HTML・SVG は描かれません。

| 描きたいもの | フェンス名 | 書き込み時の検査 | Web の表示 |
| --- | --- | --- | --- |
| 流れ・順序・状態・日程 | `mermaid` | なし | 図。押すと全画面で拡大・移動 |
| 画面・フォームの配置 | `wireframe` | 警告 | 部品の絵 |
| 数値の表とグラフ（CSV） | `chart` | 警告 | 棒・折れ線・面・円・散布図・表 |
| 受け入れ条件（仕様） | `gherkin` | 警告 | コード（書き方は [/manual/synapstor/spec-writing](/manual/synapstor/spec-writing)） |
| システムの部品・連携 | `mermaid`（flowchart） | なし | 図。押すと全画面で拡大・移動 |

## mermaid

````markdown
```mermaid
flowchart LR
  A[依頼] --> B{承認?}
  B -- はい --> C[反映]
  B -- いいえ --> D[差し戻し]
```
````

```mermaid
flowchart LR
  A[依頼] --> B{承認?}
  B -- はい --> C[反映]
  B -- いいえ --> D[差し戻し]
```

```mermaid
sequenceDiagram
  participant E as エージェント
  participant S as Synapstor
  participant H as 人
  E->>S: propose_mutation
  S-->>E: proposed
  H->>S: 承認
  S-->>E: 反映された版
```

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> active: 公開
  active --> deprecated: 引退
  deprecated --> [*]
```

1 行目の語が図の種類を決めます。読み取りを確かめたのは次の 20 種です。

| 用途 | 1 行目 |
| --- | --- |
| 流れ図 | `flowchart LR` `flowchart TD`（向きは LR・TD・RL・BT） |
| シーケンス・状態・クラス・ER | `sequenceDiagram` `stateDiagram-v2` `classDiagram` `erDiagram` |
| ガント・円・年表・かんばん | `gantt` `pie` `timeline` `kanban` |
| マインドマップ・ジャーニー・Git 履歴 | `mindmap` `journey` `gitGraph` |
| 4 象限・XY・サンキー | `quadrantChart` `xychart-beta` `sankey-beta` |
| ブロック・構成・C4・要件・パケット | `block-beta` `architecture-beta` `C4Context` `requirementDiagram` `packet-beta` |

> [!NOTE]
> 上の表は構文の読み取りまで確かめたものです。色や配置などの実際の描画は Web で確認してください。

**制約**

- **サーバーでは検査されません。** 壊れた図でも書き込みは通り、Web で「図を描けませんでした」と原文が出ます。小さな図から書き、Web で確かめます。
- 安全のため HTML ラベルと `click` のリンク・コールバックは使えません。ラベルの特殊文字（`( ) [ ] { } "`）は `"…"` で囲みます。
- 配色と書体は固定です。`%%{init: …}%%` や front matter の `config:` で `theme` などを変えても無視されます。`classDef` と `style` の色・線は使えますが、位置を動かす指定と外部 URL を読む指定は落とされます。
- 大きさの上限は mermaid の既定（5 万字、辺 500）で変えられません。大きな図は分割します。
- 図が丸ごと描けなくなりやすいのは次の書き方です。どれも `"…"` で囲めば描けます: `A[関数() の呼び出し]`、線の文字 `-->|応答 (200ms)|`、点線の文字 `-. spring.json .->`、`subgraph 画面 (Vue 3)`（`subgraph FE["画面 (Vue 3)"]` に）、`quadrantChart` の軸と象限の名前。`A[/var/log]` のように `/` で始まる文字も囲みます。
- 囲んでも描けないもの: `timeline` の `section` 名の半角 `:` は全角 `：` に、`classDiagram` の線の文字の `:` は `#58;` に。`sequenceDiagram` の `alt` `opt` `loop` は `end` で閉じます。
- 矢印の先が無い（`A -->` だけ）、括弧の閉じ忘れ、日本語の `（` `）` を構文に使うことは、Web で描けない原因になります（警告は出ません）。フェンスを閉じ忘れると以降の本文が全部図になります。
- `fetch_node` の `collapse_blocks: true` では `[mermaid: flowchart, 26 lines, #節]` のような 1 行に畳まれます。

## wireframe

画面の案を**部品の木**で書きます。1 行に部品 1 つ、空白 2 つの字下げで入れ子。部品の全一覧と例は、KB の `/ops/wireframe-guide`（リポジトリ内では `docs/design/decisions.md` §25）が正本です。ここには要点だけを置きます。

````markdown
```wireframe
screen ログイン device=mobile
  header Synapstor
  col
    title ログイン
    input メールアドレス placeholder="you@example.com" required
    input パスワード type=password required
    button ログイン primary
  note 失敗したらフォームの上にエラーを出す
```
````

```wireframe
screen ログイン device=mobile
  header Synapstor
  col
    title ログイン
    input メールアドレス placeholder="you@example.com" required
    input パスワード type=password required
    button ログイン primary
  note 失敗したらフォームの上にエラーを出す
```

- 書式は `部品 ラベル 旗 key=value`。空白を含む値は `"…"`。`device=`（`mobile` `tablet` `desktop`）は一番上の `screen` に付けます。
- 子を持てるのは `screen header row col grid card table tabs modal` などの箱だけ。`button` や `input` の下に字下げしても子は描かれません。
- 1 フェンス = 1 画面。上限は 32768 字・500 部品・深さ 12。リンク先・画像・色は書けません（押せない絵です）。
- 誤りは警告で返ります（書き込みは通ります）。例: 一覧に無い部品は `wireframe: unknown part "textbox"; drawn as a plain box`。`button primary を選ぶ` は `primary` が旗になるので `button "primary を選ぶ"` と書きます。字下げは空白で。
- 警告があると、Web では図の下に「書き方の注意 N 件」が出ます。

## chart（表とグラフ）

レポートの数値は **CSV と描き方の指定**で書きます。先頭に `key: value` の行、空行、その後に CSV（1 行目が見出し）。数値は原文のままなので、エージェントが読み書きでき、版の差分にも出ます。

````markdown
```chart
type: bar
title: 月別の売上
x: 月
y: 売上, 費用
unit: 万円

月,売上,費用
1月,120,80
2月,"1,350",90
3月,150,100
```
````

```chart
type: bar
title: 月別の売上
x: 月
y: 売上, 費用
unit: 万円

月,売上,費用
1月,120,80
2月,"1,350",90
3月,150,100
```

- `type`: `bar`（棒）`line`（折れ線）`area`（面）`pie`（円）`scatter`（散布図、x も数値）`table`（表だけ）。`stack: true` で棒・面を積みます。
- `x` は横軸（円は区分）の列、`y` は値の列（`,` 区切り）。省くと x は 1 列目、y は数値の列すべて。系列は 8 本まで（散布図は 3 本）、縦軸は 1 本です。
- **大きなデータは添付**にします。CSV を上げて（Web・`synapstor attach`・MCP の `attach_file`）、CSV の代わりに `data: /files/<id>/sales.csv` と書きます。Web が読める CSV は 4MB・5000 行まで、表に出すのは 500 行まで。Shift_JIS の CSV も読めます。
- 数値の `1,234`（`"` で囲む）・`12%`・全角数字は読めます。空のセルは欠け（線は途切れ、棒は描かない）。
- Web ではグラフの下に「データを表で見る」が付き、点や棒に指を置くと値が出ます。HTML・スライドの書き出しでは画像（表は表）になります。
- 列名の誤り・数値でないセル・知らない key は警告で返ります（例: `chart: y column "売り上げ" not found (columns: 月, 売上, 費用)`）。添付の CSV の中身は書き込み時には見ず、Web の「書き方の注意」に出ます。

## システムの構成図

サービス・DB・外部サービスのつながりは mermaid の `flowchart` で描きます。箱の形で種類を、矢印のラベルで手段（API・DB・ファイルなど）を書き分けます。向きは「呼ぶ側 → 呼ばれる側」にそろえます。

````markdown
```mermaid
flowchart LR
  web[Web 画面] -->|https| api[注文 API]
  api -->|postgresql| db[(注文 DB)]
  api -.->|イベント| queue[[通知キュー]]
  api -->|https| pay{{決済サービス}}
```
````

```mermaid
flowchart LR
  web[Web 画面] -->|https| api[注文 API]
  api -->|postgresql| db[(注文 DB)]
  api -.->|イベント| queue[[通知キュー]]
  api -->|https| pay{{決済サービス}}
```

- 箱の形の目安: `[サービス]`、`[(DB)]`、`[[キュー]]`、`{{外部サービス}}`。非同期のやりとりは点線 `-.->` にします。
- まとまりは `subgraph 名前 … end` で囲みます。大きくなったら、システムごとにノードを分けて図をリンクでつなぎます。
- 以前の構成図の記法（```` ```deps ````、kind `architecture`）は 2026-12-03 に引退しました（decisions §46）。今の ```` ```deps ```` はただのコードブロックとして表示されます。

## 根拠

- `packages/markdown-core/src/wireframe.ts`: wireframe の parser（書き込み時の検査と Web が共用）
- `packages/markdown-core/src/chart.ts`: chart の指定と CSV の parser（書き込み時の検査と Web が共用）。SVG は `packages/web/src/render/chart.ts`
- `packages/core/src/plugins/notations.ts`: 図の記法の登録・検査・畳み
- `packages/web/src/composables/useMermaid.ts`: mermaid の描画設定
- `packages/core/src/service/notation-guide.test.ts`: このガイドの例を検査するテスト
