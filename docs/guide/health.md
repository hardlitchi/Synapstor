# 整理の点検（KB の健康診断）

<!-- 整理の規則・設定ノード /ops/health の書き方・Web と CLI での見方。設計の正は decisions §50。 -->

ナレッジが増えると、「project ノードが無い」「目次（`knowledge/index`）が無い・2 つある」「目次から辿れない」「決めた根の外にある」「レビュー資料が放置されている」「リンクが切れている」「task の state タグが無い」といった崩れが、全件を読まないと分からなくなります。整理の点検は、それを規則ごとに数えて一覧にします。

- **読むだけ**です。ノードを書き換えず、結果も保存しません。直すのは開いた先のふつうの編集・提案・引退・保管です。
- 見る場所は 3 つ: Web の **`/health`**（木の下の「整理の点検」）、CLI の **`synapstor health`**、REST の **`GET /api/health`**（[api.md](../design/api.md) の「整理の点検」）。
- MCP のツールはありません（decisions §10・§50。エージェントは CLI か REST で読みます）。
  ただし、計算済みの結果があれば、そのプロジェクトの error / warn の数と上位 3 件が `report_status` の開始の応答（ブリーフィング、decisions §51）に載ります。

## 規則

| コード | 重さ | 見ているもの |
| --- | --- | --- |
| `HEALTH_SETTINGS_INVALID` | error / info | `/ops/health` の設定が読めない（error。既定の設定で点検を続ける）。設定が下書き・引退で効いていないときは info |
| `SECRET_SHAPED` | error | 発行元の形で言い切れるトークン・秘密鍵が本文・tldr・題に残っている（書き込みの検査 §32 より前に入ったもの）。値は応答に出さない |
| `PROJECT_NODE_MISSING` | warn | `/projects/<slug>/…` か `project:<slug>` タグがあるのに `/projects/<slug>`（または `/apps/<slug>`）が無い。作らないと決めた slug は `projectNodeOptional` に書く |
| `INDEX_MISSING` | warn | 目次の無いプロジェクトで、現行のノードが `indexMinCurrent`（既定 25）を超える、または現行と引退・履歴が混ざり履歴が `indexMinHistory`（既定 5）以上 |
| `INDEX_DUPLICATE` | warn | 目次の候補（`knowledge/index`・`knowledge`・`index`）が 2 つ以上 |
| `ROOT_OUT_OF_POLICY` | warn | `allowedRoots` に無い根（パスの最初の区切り）に現行のノードがある。`allowedRoots` を書かなければ見ない。`/ops` と `/manual` は常に許す |
| `REVIEW_STALE` | warn | `review:artifact` のノードが `reviewStaleDays`（既定 14）日更新されていない。消しはしない |
| `LINK_BROKEN` | warn | 現行のノードが無いパス・保管済みのノードを指している。同梱のマニュアル（`/manual/` の `manual:synapstor`）からのリンクは数えない（記法の例が含まれ、利用者は直せないため） |
| `LIFECYCLE_MISMATCH` | warn / info | 引退なのに理由タグが無い、現役なのに `lifecycle:` がある、知らない値・2 つ以上、`superseded` なのに後継が無い。**`lifecycle:ephemeral` は info**（利用者の指示で付けたもので誤りではない。今は使わないので、次に触るときに外す） |
| `TASK_STATE_MISMATCH` | warn | `state:` タグが無い・2 つ以上・知らない値の task。`state:done` のまま現役なのは正常（§28）なので出さない |
| `SPEC_REQ_DUPLICATE` | warn | 反映レベルが `light` 以上の spec で、同じ要件 ID を同じノードで 2 度、または同じプロジェクトの別の spec でも定義している（後から書いたほうに出す）。§55 |
| `SPEC_ACCEPTANCE_MISSING` | warn | 反映レベルが `strict` の spec で、受け入れ条件（gherkin・`AC:` の箇条書き・受け入れ条件の見出し・`@ID` のシナリオ）の無い要件。§55 |
| `SPEC_REQ_UNLINKED` | warn | 反映レベルが `strict` の spec の要件を、`req:<id>` タグで指す task が同じプロジェクトに無い（引退した task も紐付けとして数える）。§55 |
| `DRAFT_ADR_STALE` | warn | draft の adr が `docStructure.draftAdrStaleDays`（既定 30）日更新されていない。決めて active にするか、引退させる。§56 |
| `PENDING_PROPOSALS_HIGH` | warn | プロジェクトの承認待ちの提案が `docStructure.pendingProposalsMax`（既定 10）件を超えている（運用規約 §9 の目安）。新しい提案を控え、取り下げ・統合を先に。§56 |
| `NODE_UNLISTED` | info | 目次のあるプロジェクトで、`knowledge/` 配下の現行ノードが目次からリンク（`link`・`refs`・`depends_on`）を辿って届かない |
| `LINK_TO_RETIRED` | info | 現行のノードが引退したノードを指している（目次からのリンクと `supersedes` は除く） |
| `TAG_UNNAMESPACED` | info | `ns:値` の形でないタグ（`quick-memo` と `bareTagsAllowed` は除く） |
| `TAG_OUT_OF_VOCABULARY` | info | 既存ノードの語彙違反の棚卸し。設定の `tags` を書いたときだけ見る。語彙に無い名前空間・値、`deprecated` に載ったタグ、`/projects/<slug>` 配下で `project:<slug>` が無い・違う。書き込み時の warning と同じ判定で、1 ノード 1 件にまとめる。名前空間なしは `TAG_UNNAMESPACED`、根は `ROOT_OUT_OF_POLICY` が持つので重ねない。同梱のマニュアル・取り込んだノード・`/ops/health` 自身は除く |
| `SPEC_ADR_LOG_HEADING` | info | 現行の spec・adr に「経過」「進捗」「変更履歴」「更新履歴」「changelog」などの記録の見出しがある（同梱のマニュアルは除く）。一括では直さず、次に触るときに経緯を memory・進み具合を task へ移す。§56 |

「現行」は status が draft か active のもの、「履歴」は引退（deprecated）・`historyTags`（既定 `type:historical`）・パスに `/archive/` を含むもの。保管済み（archived）は見ません。

## 設定（`/ops/health`）

設定は KB のノード 1 つに置きます（デザイン §42 と同じ考え。版・提案・権限がそのまま効きます）。`/ops` は人だけが作れ、エージェントの変更は提案になるので、許可リストをエージェントが黙って広げることはありません。kind spec・status active で、本文に ```` ```synapstor-health ```` の JSON を 1 つだけ書きます。ノードが無い・active でなければ既定の設定で点検します（下書き・引退のときは「効いていない」と info で出ます）。

````markdown
# 整理の点検の設定

```synapstor-health
{
  "version": 1,
  "allowedRoots": ["projects", "ops", "manual", "users", "agents"],
  "projectNodeOptional": ["monitoring", "truenas"],
  "indexMinCurrent": 25,
  "indexMinHistory": 5,
  "reviewStaleDays": 14,
  "bareTagsAllowed": ["index"],
  "tags": {
    "namespaces": ["type", "project", "trait", "lifecycle", "state", "topic", "domain", "area", "doc", "lang", "source", "decided-by", "assignee", "prio", "review", "char", "tier", "phase", "env"],
    "values": { "type": ["decision", "howto", "pitfall", "reference", "design", "plan", "open-items", "log", "report", "ontology", "digest", "handoff", "preference"] },
    "deprecated": { "trait:multi-agent": null, "multi-agent": null }
  },
  "historyTags": ["type:historical"],
  "disabledRules": ["TAG_UNNAMESPACED"]
}
```
````

| キー | 既定 | 意味 |
| --- | --- | --- |
| `version` | （必須） | `1` |
| `allowedRoots` | なし（根を見ない） | 許可する根。先頭の `/` なし |
| `projectNodeOptional` | `[]` | project ノードを作らないと決めた slug |
| `indexMinCurrent` | 25 | 現行がこの数を超えたら目次が要る（search_index の 1 頁） |
| `indexMinHistory` | 5 | 現行と並んで履歴がこの数以上あれば目次が要る |
| `reviewStaleDays` | 14 | `review:artifact` を放置とみなす日数 |
| `bareTagsAllowed` | `[]`（`quick-memo` は常に可） | 名前空間なしでよいタグ |
| `historyTags` | `["type:historical"]` | 履歴として数えるタグ |
| `tags` | なし（書き込み時にタグを見ない。`TAG_OUT_OF_VOCABULARY` も見ない） | タグの語彙（下の「書き込み時の warning」）。`namespaces`（許可する名前空間）、`values`（名前空間ごとの許可する値）、`deprecated`（使わなくなったタグ → 置き換え先。`null` は削除） |
| `spec` | なし（`off`） | 仕様の反映レベル（§55）。`{ "defaultLevel": "off" \| "light" \| "strict" }`。ノード・project ノードのタグ `spec:<level>` が無いときの既定。書き方はマニュアル `/manual/synapstor/spec-writing` |
| `docStructure` | 下の既定で効く | spec・adr の構造の崩れ（§56、下の「spec・adr の構造」）。`logHeadings`・`protectedHeadings`（書くと既定を置き換える。空の配列で止まる）、`shrinkMinChars`（2000）、`draftAdrMax`（5）、`draftAdrStaleDays`（30）、`pendingProposalsMax`（10） |
| `disabledRules` | `[]` | 見ない規則のコード |

### 書き込み時の warning

上の例の `namespaces` は実データ（`state:` `prio:` `source:` `review:` など製品が付けるものと、`domain:` `area:` `doc:` `lang:` `decided-by:` `assignee:` `char:` `tier:` `phase:` `env:` のような運用で付いたもの）に合わせた形です。入れ忘れると、既にあるタグの書き込みのたびに `TAG_NS_UNKNOWN` が出るので、導入前に `search_index` で実際の名前空間を洗い出してから決めてください。`ops` と `manual` の根は `allowedRoots` に書かなくても許されます（点検と同じ）。

`tags` か `allowedRoots` を書くと、`create_node` / `propose_mutation` の結果に構造化した warning が付きます（拒否はしません。decisions §52）。MCP では `warning: [TAG_VALUE_UNKNOWN] type:weird is not a known type value (...) -- fix: use one of type:decision | ...` の形です。`describe_schema` にも語彙が載るので、エージェントは書く前に知れます。

| コード | 出る場合 |
| --- | --- |
| `TAG_UNNAMESPACED` | `ns:値` でないタグ（`bareTagsAllowed` と `quick-memo` は除く） |
| `TAG_NS_UNKNOWN` | `namespaces` に無い名前空間 |
| `TAG_VALUE_UNKNOWN` | `values` に書いた名前空間で、値が一覧に無い |
| `TAG_DEPRECATED` | `deprecated` に載ったタグ（`fix` に置き換え先） |
| `PATH_ROOT_OUT_OF_POLICY` | `allowedRoots` に無い根の下に書いた |
| `PROJECT_TAG_MISMATCH` | `/projects/<slug>/` 配下で `project:<slug>` が無い・違う |

`lifecycle:` のタグは既存の warning が見るので、ここでは見ません。

### spec・adr の構造（書き込み時の warning、§56）

kind spec・adr の書き込みには、設定が無くても次の warning が付きます（拒否はしません。同梱のマニュアルは見ません）。spec・adr は「今の契約」だけを書く場所で、変えた理由は `propose_mutation` の `reason`（`list_revisions` に残る）、進み具合は task、調べたことは memory に置く、という運用規約を書く前に知らせるためです。

| コード | 出る場合 |
| --- | --- |
| `SPEC_ADR_LOG_HEADING` | 記録の見出し（既定: 経過・進捗・進捗状況・変更履歴・更新履歴・改訂履歴・作業ログ・作業履歴・changelog・change log・revision history・progress log・work log）が**新しく増えた**。見出しの先頭が語と一致し、続きが無いか括弧・コロン・ダッシュ・中黒のときだけ当たる（「経過措置」「Progress bar の仕様」は当たらない） |
| `PROTECTED_SECTION_DROPPED` | 前の版にあった保護した見出し（既定: 不変・却下・見直し条件・invariant・rejected を含む）が消えた。別のノードへ移したならリンクを残す |
| `LARGE_BODY_SHRINK` | 前の版が `shrinkMinChars`（2000）字以上で、本文が半分未満になった。分けたなら新しいノードへリンクする |
| `DRAFT_ADR_BACKLOG_HIGH` | adr を新しく作るとき、同じプロジェクトの draft の adr が `draftAdrMax`（5）件以上ある |

本文の語（「以前は」や日付）は見ません。出所の日付や却下の経緯に誤爆し、言い換えで抜けられるためです。
知らないキーは誤りです（書き間違いで設定が黙って効かないのを避けるため）。誤りがあると `HEALTH_SETTINGS_INVALID` が先頭に出て、既定の設定で点検を続けます。

## CLI

```bash
synapstor health                                  # 規則ごとの件数と、先頭 100 件
synapstor health --project ordinary-peace          # プロジェクトで絞る
synapstor health --rule LINK_BROKEN --rule INDEX_MISSING
synapstor health --severity error,warn --json      # 機械で読む形
synapstor health --fail-on warn                    # warn 以上が 1 件でもあれば終了コード 2（CI・定期実行）
```

つなぎ先とトークンは `synapstor attach` と同じです（`SYNAPSTOR_URL` と `SYNAPSTOR_TOKEN`、無ければ `synapstor connect` の控え）。エージェントのトークンでも読めます。

## 重さについて

数千件でも 1 回の点検は全件を 1 度読むだけです（規則ごとに読み直しません）。本文を読むのは秘密の形の検査のためだけで、結果をノードの版ごとに覚えておき、書き込みの後は変わったノードの本文だけを読み直します。書き込みが無い間は 60 秒、書き込みがあっても 5 秒は前の計算を使い回すので、直した直後は数秒古い結果が出ることがあります。
