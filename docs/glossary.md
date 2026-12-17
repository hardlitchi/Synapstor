# 用語集

<!-- 画面の語とコード・DB の識別子の対応表。設計の正は design/decisions.md（§9 が画面の用語の元）。 -->

画面では「1 意味 1 語」で書き、コードや DB では英語の識別子を使います。この表はその対応です。
意味が食い違ったら `design/decisions.md` が正です。CLAUDE.md の「用語（画面）」とも同じ対応にしています。

| 画面の語 | 識別子・値（コード / DB） | 意味 | 根拠 |
| --- | --- | --- | --- |
| 下書き | `status = 'draft'` | 未公開のノード。 | §9 |
| 変更提案 | `revisions.state = 'proposed'` の版 | 人が承認するまで head にならない版。承認で `applied`、却下で `rejected`、土台が動いて重なると `conflicted`、自動マージされた提案は `merged`。 | §7, §33 |
| 版 | revision / `rev` | 追記のみの全文スナップショット。`rev` はノードごとに 1 から増える整数で、書き込みの `base_rev` と照合して競合を見つける。 | §6 |
| 保管済み | `status = 'archived'`（`archive_node`） | 論理削除。物理削除ではなく、戻せる。 | §6, §23 |
| 引退 | `status = 'deprecated'` + 予約タグ `lifecycle:done \| withdrawn \| obsolete \| superseded` | 場所を動かさず、検索の順位を下げて残す状態。理由はタグで 1 つ。旧「非推奨」。 | §9, §28 |
| マニュアル | `/manual/synapstor/`（作者 `agent:synapstor-manual`、タグ `manual:synapstor`） | 製品に同梱した使い方・記法の写し。同期で合わせ、人が直したものは上書きしない。 | §44 |
| 活用方法の取り決め | `/users/<人>/agents/<名前>`（承認済み = active + protected） | エージェントごとの使い方の約束。エージェントが下書きし、人が承認する。 | §44 |
| 完全に消す | purge（`POST /api/nodes/:id/purge`）/ `purge_log` | オーナーだけが引退・保管済みのノードを物理的に消す、唯一の例外。中身を持たない墓標を `purge_log`（追記のみ）に残す。 | §35 |
| メモ | `kind = 'scratchpad'` | 使い捨ての書きつけ。エージェントが直接更新でき、近さ検索（vector / hybrid）や地図には出ない。 | §9, §27, §30 |
| sponsor | `nodes.sponsor` / `revisions.sponsor` / `Principal.sponsor` | 責任主体の人。人なら本人、エージェントなら接続トークンを発行・承認した人の actor。 | §30 |
| lease（担当） | `claim_task` / `release_task` / `task_leases` | task を自分のセッションの担当にする期限付きの排他。生きたリースがあれば担当だけが直接書ける。 | §21 |
| protected | `protected`（`POST /api/nodes/:id/protect`） | 立っているノードへのエージェントの変更は提案になる。切り替えは人の Web だけで、エージェントには出さない。 | §7 |
| actor | `human:<name>` / `agent:<name>`（`ACTOR_PATTERN`） | 操作者を表す文字列。`revisions.author` などに入る。 | §8 |
| principal | `Principal`（actor + role + sponsor + isOwner） | 接続トークンか Cookie から解決した、認証済みの操作者。actor はその 1 項目で、作者は引数でなく principal から決まる。 | §8, §30 |
| オーナー / メンバー | `users.role = 'owner' \| 'member'` | チームの人の区分。メンバーの招待・停止と「完全に消す」はオーナーだけで、提案の承認は全員が行える。 | §30, §35 |
| ToDo | `kind = 'task'` + タグ `state:<値>` | やること。完了は `state:done` のままにし、引退にはしない（並びが後ろになるだけ）。 | §28 |
| 構成図（引退） | `kind = 'architecture'`（`RETIRED_KINDS`） | 旧 §36 の構成図。2026-12-03 に引退し、既にあるノードは読める・直せるが新しくは作れない。システムの構成は ```` ```mermaid ```` で描く。 | §46 |
| つながり | relations（`depends_on` / `supersedes` / `refs`）と本文のリンク / 画面 `/graph` | ノードどうしの関係の図。 | §10 |
| 内容の近さ | `similar_to` / 画面 `/similar` | 本文が似ているノードの地図・重複の候補・まとめる。 | §27 |
| デザイン | `/ops/design/<name>` のノード（本文の ```` ```synapstor-design ```` の JSON）/ タグ `design:<name>` / `GET /api/designs` | 紙（本文）の書体・大きさ・色・表の見た目の名前付きの設定。全体の既定は `/ops/design/default`、ノードごとはタグで選ぶ。生 CSS は持たない。 | §42 |
| 表と段落の型（型の印） | デザインの JSON の `blockStyles` / 本文の表・段落の真上の `<!-- style: 名前 -->` | 表 1 つ・段落 1 つだけに当てる、名前付きの見た目。値はデザインが持ち、本文には名前だけを書く。画面の文言で「型」と書くときはこの意味だけに使う。 | §43 |
| 作業コピー | worktree / `worktrees` / `sessions.worktree_id` | 端末ごとのリポジトリの作業フォルダ。リポジトリ → 作業コピー → セッション → タスクの紐づきを見せる。 | §29 |
| 取り込み | `source:import` タグ / `import_origins` | 書き出されたものや `synapstor import` から入れたノードの印。ToDo の集計からは外す。 | §20, §26 |
| リンクカード | `p.md-card`・`link_cards`（0025） | URL だけの段落に、リンク先のサイト名・題名・説明を出す枠。中身は書き込みの後にサーバーが取った控え（文字だけ）。 | §48 |
| 整理の点検 | `GET /api/health`・Web `/health`・`synapstor health` / 設定 `/ops/health`（本文の ```` ```synapstor-health ```` の JSON）/ 規則コード `HEALTH_RULES` | パス・目次・タグ・リンク・task の state などの整理の決まりに合わないノードを規則ごとに数える、読むだけの点検。死活確認の `/healthz` とは別物。 | §50 |
| ブリーフィング | `report_status` start の応答の `--- briefing ---` 以下・`structuredContent.briefing` / 起動カードは規約ノードの `<!-- brief:start -->`〜`<!-- brief:end -->` | セッションの開始時に返す、規約の起動カード・project の現況・未完了の task・目次・点検の要約（約 800 トークン）。保存しない。 | §51 |
