# REST API（/api）

M0 で固定し、以降は決定（decisions.md）ごとに追記した入出力。経路の全一覧と認可の分類（public / auth / human など）の正は `packages/server/src/route-policy.test.ts` の `ROUTE_POLICY`（新しい経路を足すとテストが分類を求める）。型の正本は `packages/shared/src/api.ts`（リクエストは zod、レスポンスは型）。
書き込みの本文は MCP ツールと同じ形で、同じ検証・同じガバナンスを通る。

## 共通

- 待ち受けは `127.0.0.1`。`Host` / `Origin` を検証する（decisions §14）。
- 認証: Web は HttpOnly Cookie（起動時の 1 回限りログイン URL で発行）、それ以外は `Authorization: Bearer <token>`。
  **作者は認証情報から決める**。本文に author を書いても無視する。
- 日時は UTC の ISO 8601、id は ULID。一覧の `cursor` は不透明な文字列。
- エラーは `{ "error": SynapstorErrorShape }`。どれにも `hint` が付く。

| code | HTTP | 備考 |
| --- | --- | --- |
| `REVISION_CONFLICT` | 409 | `conflict: { base_rev, head_rev, head_revision_id, diff_base_to_head? }` |
| `TLDR_STALE` | 422 | 本文を変えたのに tldr が無い（`tldr_unchanged_ack: true` で据え置き可） |
| `VALIDATION_FAILED` | 400 | `issues: [{ path, message }]` |
| `PROPOSAL_REQUIRED` | — | info。REST では使わず、`MutationResult.outcome = "proposed"`（200）で返す |
| `RATE_LIMITED` | 429 | `retry_after_s` |
| `NOT_FOUND` | 404 | `did_you_mean: string[]`。保管（削除）済みのパスなら `archived: { node_id, path, rev, at, by, reason }` も付き、`did_you_mean` の先頭がその id |
| `FORBIDDEN` | 403 | 例: agent のトークンで承認しようとした |
| `IDEMPOTENT_REPLAY` | 200 | info。同じ `idempotency_key` の最初の結果を返し直した |
| `FILE_TOO_LARGE` | 413 | 添付ファイルが 1 ファイルの上限を超えた |
| `UNSUPPORTED_FILE_TYPE` | 415 | 受けない種類（実行形式・HEIC）、壊れた画像、寸法が大きすぎる画像、ダウンロード専用を断る設定のとき |
| `STORAGE_FULL` | 507 | 添付の合計の上限か、ディスクの空きの下限に当たった |
| `IMPORT_PLAN_STALE` | 409 | 取り込みの `expect` が、今回のアップロードと選択の sha256 と違う（計画を出し直す） |
| `BUNDLE_INVALID` | 400 | 共有のバンドル（zip）を検査で断った。hint に理由。何も取り込んでいない |
| `PAYLOAD_TOO_LARGE` | 413 | 書き出し（2,000 ノード・添付 2,000 件 / 1GB）や取り込み（200MB・4,001 エントリ・展開後 1GB・`.md` の合計 64MB）の上限を超えた |
| `UNAUTHENTICATED` | 401 | 認証情報が無い・無効・期限切れ。`WWW-Authenticate: Bearer` を付ける。画面はログインの案内を出す |
| `TASK_CLAIMED` | 409 | 生きたリースを別の作業者が持つ task を claim しようとした（decisions §21）。いまの担当と `expires_at` が付くので、待つか別の task へ行くかを決められる |
| `INTERNAL` | 500 | サーバー側の想定外の失敗。中身はログにだけ残し、応答には出さない |

## ノード

| メソッド・パス | リクエスト | レスポンス |
| --- | --- | --- |
| `GET /api/nodes` | `ListNodesQuery`: `query? kind? tags?(a,b) status?(a,b) path_prefix? limit?(≤100) cursor?` | `ListNodesResponse { items: NodeSummary[], next_cursor, total_est }` |
| `POST /api/todos/quick` | `CreateQuickTodoInput { text, prio?(p0〜p3), for_human?, assignee? }` | 201 `MutationOutcome`。状況画面の ToDo 欄から 1 行で task を作る。パスは `/tasks/inbox/<日付>-<slug>`、タグは `state:todo` と `quick-memo`（任意で `prio:`）、人の ToDo なら `assignee:human`（`assignee` で特定の人、decisions §30） |
| `GET /api/nodes/lookup` | `LookupNodesQuery`: `paths?(a,b)` `ids?(a,b)`（それぞれ ≤40） | `LookupNodesResponse { items: NodeSummary[] }`（保管済みと無いものは返さない。本文のリンク・関係を名前に直す用） |
| `GET /api/nodes/resolve` | `ResolveNodeQuery`: `path` | `ResolveNodeResponse { node: NodeSummary, moved?: { from, at, by } }`。画面の `/p/<パス>`（decisions §35）。生きたノード → 保管済み → 移動の行き先の順。完全に消したパスは 404 に誰が・いつ・なぜ |
| `GET /api/tree` | `TreeQuery`: `parent?`（省くと最上段）, `status?`（カンマ区切り `draft,deprecated`。`draft` / `active` / `deprecated` の 1 つ以上。省くと 3 つ全部） | `TreeResponse { parent, children: TreeChild[], total }`。`TreeChild { name, path, node: NodeSummary\|null, descendants }`。段が先・葉が後、名前順。保管済みは出ない。`status` を渡すと、段の子・`descendants`・`total` のどれもその status のノードだけで数え、合う子孫を持たない段は出ない（段のノード自身が合わなくても、合う子孫があれば `node: null` の段として残る）。空・`archived`・知らない値は 400。画面の「表示」メニュー（引退・下書きの 表示 / だけ / 隠す）が使う |
| `GET /api/nodes/:id` | `GetNodeQuery`: `rev?` | `GetNodeResponse { node, body, outline, backlinks, pending_proposals, lease, archived?, deprecated? }`（`lease` は task の担当、無ければ null。`archived: ArchiveRecord { rev, revision_id, at, by, reason }` は保管済みのときだけ。`deprecated: RetireRecord { rev, revision_id, at, by, reason, lifecycle, successors[] }` は引退したときだけ、decisions §28） |
| `POST /api/nodes` | `CreateNodeRequest`（= MCP `create_node`。`from_template` でタグ `template` のノードを写す、decisions §59） | `MutationResult` 201 |
| `POST /api/nodes/:id/mutations` | `MutateNodeRequest`（= `propose_mutation` から `ref` を除き、`reason` 任意） | `MutationResult { outcome: applied\|proposed, node, revision }` |
| `POST /api/nodes/:id/archive` | `ArchiveNodeRequest { base_rev, reason, idempotency_key? }` | `MutationResult` |
| `POST /api/nodes/:id/move` | `MoveNodeRequest { base_rev, new_path, with_children?, rewrite_links?, reason?, dry_run?, confirm? }`（人の Cookie だけ。他は 403、decisions §31） | `MoveNodeResponse { plan, applied, rev }`。plan は移すノード・リンクだけ書き換えるノード・ぶつかるパス・警告。ぶつかる・100 件超え・`confirm` の要る警告で止めたときは 400 で何も書かない |
| `POST /api/nodes/:id/restore` | `RestoreNodeRequest { base_rev, reason }`（人の Cookie だけ。他は 403） | `MutationResult`。保管の直前の status に戻す新しい版。保管済みでない・同じパスに別のノードがあれば 400 |
| `POST /api/nodes/:id/protect` | `SetProtectedRequest { protected, base_rev, reason? }`（人の Cookie だけ。エージェント・人のトークン・enroll のセッションは 403） | `MutationResult`。protected だけを変えた新しい版（decisions §7）。それより前の変更提案は承認しても conflicted。既にその状態なら版を積まず、今の head を返す。base_rev が古ければ 409、保管済みは 400 |
| `GET /api/archive-log` | `ListArchiveLogQuery`: `limit?(≤100、既定 50) cursor?` | `ListArchiveLogResponse { items: ArchiveLogEntry[], next_cursor }`。`ArchiveLogEntry { action: archived\|restored, revision, node }` を新しい順。`revision.author` が誰、`created_at` がいつ、`message` が理由 |
| `POST /api/nodes/:id/purge` | `PurgeNodeRequest`: `base_rev` `confirm_path?` `reason?` `dry_run?` | `PurgeNodeResponse { dry_run, plan: PurgePlan, record? }`。人の Cookie とオーナーだけ（decisions §35）。引退・保管済みだけ。`plan.blockers`（生きたノードからの関係・リンク、セッション、状態）があれば消さない。本番は `confirm_path` = パスと `reason` が要る |
| `GET /api/purge-log` | `ListPurgeLogQuery`: `limit?(≤100) before?` | `ListPurgeLogResponse { items: PurgeRecord[], next_before }`。完全に消した墓標を新しい順 |
| `GET /api/activity` | `ListActivityQuery`: `view?(node\|all、既定 node) groups?(edit,review,retire,lease のカンマ区切り、既定は lease 以外) limit?(≤100、既定 50) cursor?(view=all のみ) member?(human:<name>。その人とそのエージェントの操作だけ、§61)` | `ListActivityResponse { items: ActivityItem[], next_cursor }`。`ActivityItem { seq, at, action, actor, sponsor, proposer?, path, from_path?, revision, node }` を新しい順。action は change_log の kind を版の status で引退・元に戻した・担当に分けたもの（decisions §34）。view=node はノードごとに最新の 1 件で続きなし |
| `POST /api/nodes/:id/release` | `{ reason? }`（本文は省略可） | `ReleaseTaskResult { outcome: released\|already_free, node, lease, forced, revision_rev }`。人の Cookie なら誰の担当でも外す |

project / app の `node.repos` は正規化したリポジトリのキー（空なら省略）。`POST /api/nodes` と `mutations` の `repos` には URL のどんな書きかたでも渡せる（サーバーが正規化する）。

`status` の既定は `draft,active`。画面の木は `/api/nodes` を全件読まず、`/api/tree` で開いた段だけを読む（一覧は limit ≤ 100 で、全件を木に組むと 101 件目から出なくなるため）。`:id` は ULID のみ（パスでの参照は `GET /api/nodes?path_prefix=` か MCP の `ref`）。

## つながり

| メソッド・パス | リクエスト | レスポンス |
| --- | --- | --- |
| `GET /api/graph` | `GraphQuery`: `ref?`（id かパス。省くと全体の概観） `depth?(1〜3、既定 1)` `direction?(out\|in\|both)` `types?(depends_on,supersedes,refs,link)` `kind?` `tags?(a,b)` `path_prefix?` `member?`（human:<name>。その人とそのエージェントが作ったノードだけ、§61） `limit?(≤500、既定 200)` | `GraphResponse { root, nodes: GraphNode[], edges: GraphEdge[], total_nodes, truncated }` |

MCP の `get_graph` と同じ切り出し（`selectGraph`）。辺は両端が `nodes` に含まれるものだけ、保管済みのノードは起点以外に出さない。
起点からの段数は `GraphNode.depth`（起点は 0、全体の概観では付かない）。

## 版・差分

| メソッド・パス | リクエスト | レスポンス |
| --- | --- | --- |
| `GET /api/nodes/:id/revisions` | `ListRevisionsQuery`: `state? before_rev? limit?(≤50、既定 20。MCP の list_revisions と同じ)` | `ListRevisionsResponse { items: RevisionSummary[], next_before_rev }` |
| `GET /api/revisions/:id` | — | `GetRevisionResponse { revision }`（本文つき） |
| `GET /api/nodes/:id/diff` | `DiffQuery`: `from`, `to?`（既定 head） | `DiffResponse { node_id, from_rev, to_rev, diff, meta_changes }` |

## 提案（承認は Web = human のみ）

| メソッド・パス | リクエスト | レスポンス |
| --- | --- | --- |
| `GET /api/proposals` | `ListProposalsQuery`: `state?(既定 proposed) node_id? author? limit? cursor?` | `ListProposalsResponse { items: ProposalSummary[], next_cursor, pending_total }`（`pending_total` は node_id / author に当たる承認待ちの総数。state・limit に依らない） |
| `GET /api/proposals/:revisionId/merge-preview` | — | `MergePreviewResponse { revision_id, state, base_rev, head_rev, stale, mergeable, unchanged, merged_diff, meta_changes, conflicts: MergeConflictView[], warnings }`（承認したら head がどうなるか。`merged_diff` / `meta_changes` は head → マージ後。`conflicts` は `{ field, reason, base_from?, base_to?, message }`、本文なら土台の版の行。decisions §33） |
| `POST /api/proposals/:revisionId/approve` | `ReviewRequest { comment?, head_rev? }` | `ReviewResult { outcome: applied\|merged\|conflicted, revision, node, merged_revision? }`（`head_rev` は merge-preview で見た head の rev。今の head と違えば `REVISION_CONFLICT`（409）で、提案は proposed のまま。`merged_revision` はマージで積んだ版、版を積まなかったときは当時の head） |
| `POST /api/proposals/:revisionId/reject` | `ReviewRequest { comment? }` | `ReviewResult { outcome: rejected, revision, node }`（`head_rev` は照合しない） |

`ProposalSummary.stale = true` は土台の版が今の head でないことを示す。承認すると head と 3 方向マージし、重ならなければ提案は `merged`、新しい版（`auto-merge r<P> onto r<H> (base r<B>): <理由>`）が head になる。重なれば `conflicted`（decisions §33）。
`state` が `applied` / `rejected` / `conflicted` / `merged` のときは、人が承認・却下した版（`reviews` がある版）だけを返す。直接の書き込みの版は含めない。`merged` の行には `merged_rev`（マージで積んだ版の rev。版を積まなかったときは無し）が付く。
`GET /api/nodes/:id/revisions` の `state` は REST では `merged` でも絞れる（MCP の `list_revisions` の enum は 4 値のまま。§11）。

## 状況ダッシュボード（読み取り専用）

| メソッド・パス | リクエスト | レスポンス |
| --- | --- | --- |
| `GET /api/sessions` | `ListSessionsQuery`: `state? host? limit?` | `ListSessionsResponse { items: SessionView[] }`（`SessionView.host` は端末名か null） |
| `GET /api/dashboard` | — | `DashboardSummary { generated_at, projects, apps, retired, sessions, hosts, pending_proposals, todos, local_changes, failing_pulls, recent_changes }`。`local_changes: Worktree[]` は未コミットか未 push のある作業コピー、`failing_pulls` は CI の落ちた開いた PR の数（decisions §29）。`SessionView.worktree` は作業コピーの要約か null。`projects` / `apps` は draft / active だけで、引退（deprecated）したものは `retired`（`lifecycle` 付き）に分ける（decisions §28）。`hosts: StatusHostView[]` は報告のある端末と、端末名付きの有効なトークンがある端末。`todos: TodoSummary { items, open, blocked, for_human, for_viewer?, for_any_human?, recent_done }` は終わっていない task（`state:done` でなく draft / active）。`open` は数えた総数（items の打ち切りに依らない）、`recent_done` は直近 7 日に終わったもの最大 5 件。完了の累計は返さない（decisions §45）。`pins?: PinView[]` は見ている人のピン（エージェントは空）。状態はタグ `state:blocked|doing|todo` から読み、生きたリースがあれば作業中。`assignee:human` は人の ToDo。保留 → 作業中 → 未着手、人の番 → `prio:` 順に最大 50 件 |
| `GET /api/pins` | — | `PinsResponse { items: PinView[], limit }`。自分のピン（decisions §45）。置いた新しい順、保管したノードは除く。`PinView { id, path, kind, title, tldr, status, lifecycle, state, updated_at, pinned_at }` |
| `POST /api/pins/:id` | — | `PinsResponse`。ピンを置く（人の Cookie だけ、版は作らない）。置いてあれば何もしない。上限 7 件を超えると 400 `VALIDATION_FAILED`、保管したノードも 400 |
| `POST /api/pins/:id/unpin` | — | `PinsResponse`。ピンを外す（人の Cookie だけ）。置いていなければ何もしない |
| `GET /api/usage?days=&stale_days=` | — | `UsageResponse { days, stale_days, tracking_since, generated_at, actors, others, lists }`。読まれ方（decisions §57）。人だけ（人のトークンも可、エージェントは 403）。`days`（1〜365、既定 30）が「最近」、`stale_days`（7〜730、既定 90）が「忘れられた」の幅。`lists` は `unconfirmed`（エージェントが最後に書き、見ている人がその後に開いていない）・`waiting`（`assignee:human` の未完了 task が 7 日以上動いていない）・`forgotten`・`write_only`・`retired_read`・`top` の 6 つで、各 `{ total, items: UsageNodeItem[] }`（50 件まで）。`/manual/` は除く。`actors` は見ている人とエージェントを個別に、ほかの人は `others` に合計 |
| `GET /api/nodes/:id/usage?days=` | — | `NodeUsageResponse { node_id, days, tracking_since, actors: UsageActorCount[], others }`。そのノードの読み手・書き手ごとの回数（人だけ）。変えた回数は反映された版（作成を含む）から数える |
| `POST /api/nodes/:id/read` | — | `{ counted: true }`。人の Web がノードを開いたことを記録する（人の Cookie だけ）。同じ人・同じノードの 30 分以内の読み直しは数えない。エージェントの読みは MCP の `fetch_node` の中で数える |
| `GET /api/link-cards?url=…&url=…` | — | `LinkCardsResponse { items: LinkCardView[], enabled }`。リンクカードの控え（decisions §48）を返すだけで、リンク先へは行かない。人だけ（エージェントのトークンは 403）。`url` は 100 件まで。控えの無い URL は items に入らない。`LinkCardView { url, state: ok\|failed\|blocked, provider: og\|x\|youtube, site_name, title, description, author, images: { url, width, height, video_url, loop }[], media: photo\|video\|null, fetched_at }`。`video_url` は取り込めた X の動画（`/api/link-cards/videos/:sha`、無ければ null）、`loop` は GIF。文字は外のページのもので、画面は textContent で描く。`images[].url` は下の `/api/link-cards/images/:sha`（最大 4 枚）。`enabled: false` はサーバーで取得を止めている（`SYNAPSTOR_LINK_CARDS=off`） |
| `GET /api/link-cards/images/:sha` | — | カードの画像（サーバーが取って検査し Exif を落とした JPEG・PNG・WebP）。`:sha` は sha256 の 16 進 64 字だけ。`Content-Security-Policy: sandbox`・`nosniff`・`cache-control: private, max-age=86400, immutable`。無ければ `NOT_FOUND` |
| `GET` / `HEAD /api/link-cards/videos/:sha` | — | カードの動画（X の投稿の動画・GIF をサーバーが取り込んだ MP4、1 本 25MB まで）。`Range` を受けて 206（iPhone の Safari 向け）、`If-None-Match`・`If-Range` は sha256 の ETag。`Content-Security-Policy: sandbox`・`nosniff`。無ければ `NOT_FOUND` |
| `POST /api/link-cards/refresh` | `{ node_id }`（ULID かパス） | `LinkCardsRefreshResponse { queued }`。そのノードの head のカードを期限内でも取り直す列に積む（人の Cookie だけ）。同じノードは 1 分に 1 回（それより早い呼び出しは `queued: 0`） |
| `GET /api/worktrees` | `ListWorktreesQuery`: `host? include_gone?` | `ListWorktreesResponse { generated_at, repos: RepoWorkView[], remote_only?, forge_configured? }`。リポジトリ（repo_key）ごとに作業コピー、そこで作業中のセッション、そのセッションがリースで持つタスクを束ねる。`project` は repos に入っているものだけ（decisions §29）。フォージを設定していれば各リポジトリに `forge { id, type, label, fetched_at, error }` と `pulls: PullView[]`（開いたものと 14 日以内に閉じたもの）、作業コピーに同じブランチの `pull`。`remote_only` は作業コピーの無いリポジトリのうち、開いた PR のあるものと、フォージから読めなかったもの（`forge.error` に理由） |
| `POST /api/worktrees/:id/gone` | — | 人の Cookie だけ。`{ worktree }`。片付け済みにする（また報告が来たら戻る） |
| `POST /api/forge/refresh` | — | 人の Cookie だけ。`{ repos, failed }`。フォージの PR をいま読み直す。設定が無ければ 400、1 分に 2 回目は 429（decisions §29 の第 2 段） |

`SessionView.liveness` は `working | stalled | ended`。`last_seen_at` から 15 分（`LIMITS.sessionStallMs`）を超えたら `stalled`（画面では「停止?」）。
セッションの書き込みは MCP だけ: `report_status`（フックの `synapstor hook` も `x-synapstor-hook: 1` を付けてこれを呼ぶ）と、
agent の他のツール呼び出し（作業中のセッションの `last_seen_at` を進め、無ければ `source = auto` で始める）。
`Session.source` は `report | auto | hook`。2 時間報告の無いセッションは serve が終える（decisions §13）。

## スキーマ

| メソッド・パス | リクエスト | レスポンス |
| --- | --- | --- |
| `GET /api/schema` | `kind?` | `DescribeSchemaResult`（MCP `describe_schema` と同じ） |

## 変更の配信（SSE）

`GET /api/events`（`text/event-stream`。Cookie か Bearer）。心拍ごとに資格情報を確かめ直し（期限は延ばさない）、ログアウト・ほかの端末のログアウト・最長の寿命・トークンの取り消しの後は流れを閉じる。

| event | id | data |
| --- | --- | --- |
| `ready` | — | `{ seq }` 接続時の change_log の位置 |
| `change` | `change_log.seq` | `ChangeEntry` |
| `session` | — | `SessionView`（`report_status` で last_seen_at / state が変わったとき） |

- `Last-Event-ID`（または `?since=<seq>`）を付けると、その seq より後ろを再送してから続きを配る。
- 15 秒ごとに `: ping` のコメント行を送る（途中のプロキシに切られないように）。
- serve は change_log を約 1 秒ごとに見に行き、serve 内の書き込みの直後は即座に配る。
- `X-Accel-Buffering: no` と `Cache-Control: no-cache` を付ける（nginx などのリバースプロキシに溜めさせない。docs/guide/docker.md）。

## 認証（M2 で決めたもの）

| メソッド・パス | 説明 |
| --- | --- |
| `GET /login?ticket=` | 1 回限りのログイン URL（serve の起動時に表示、10 分で失効）。Cookie を発行して `/` へ 302。外（ループバック以外）から開くと、セッションは `enroll`（パスキーの登録しかできない）になる。`ticket` の無い `/login` は `/` へ 302 |
| `POST /api/auth/login` | `{ ticket }` → 204 + Cookie（画面から送る場合）。外からなら `enroll` |
| `POST /api/auth/logout` | Cookie のセッションを失効させる。204 |
| `GET /api/auth/me` | `AuthMeResponse { actor, role, via: "cookie" \| "bearer", scope?: "full" \| "enroll", handoff_available? }`。Web は起動時に呼び、401 ならログインの画面、`scope: enroll` なら「パスキーを登録」の画面を出す。`handoff_available` は enroll のときだけ付き、パスキーが 0 件なら true（「スマホで登録する」を出せる） |
| `GET /api/users` | 人だけ。`ListUsersResponse`（オーナー・メンバーと状態、decisions §30） |
| `POST /api/users` | オーナーだけ（他の人は 403）。`CreateUserRequest` → 201 `CreateUserResponse { user, login_url, expires_at, handoff }`。メンバーを足し、その人のパスキー登録用のログイン URL を返す |
| `POST /api/users/:actor/suspend` | オーナーだけ。最後のオーナーは止められない。`{ reason? }` → `SuspendUserResponse`。止めた人のトークン・ログイン URL・接続コードを失効させる（一括キルスイッチ） |
| `POST /api/users/:actor/activate` | オーナーだけ。止めた人を戻す |
| `POST /api/connect-codes` | 人だけ（Cookie か、ホストからの人のトークン）。`CreateConnectCodeRequest { host? }` → 201 `ConnectCodeResponse { code, expires_at, command, script_command?, script_sha256?, host }`。`script_command` は synapstor コマンドを入れない端末向け（軽量フックを落として connect する）。端末をつなぐ 1 回限りのコード（10 分、出したまま未使用は 20 個まで、超えたら 429）。画面の「端末をつなぐ」と `synapstor connect-code` が呼ぶ |
| `GET /oauth/connect/hook.sh` | 認証なし。synapstor コマンドを入れない端末のための軽量フック（`packages/server/assets/synapstor-hook.sh`、sh・git・curl だけで動く）。`x-content-sha256` に中身の sha256。秘密は含まない（decisions §29） |
| `POST /oauth/connect` | 認証なし（コードが鍵）。`ExchangeConnectCodeRequest { code, host?, clients[] }` → 201 `ExchangeConnectCodeResponse { mcp_url, host, tokens: [{ client, actor, token, id }], revoked }`。コードを消費し、クライアントごとに `agent:<client>.<host>` のトークンを発行して端末名を結び付ける。コードを出すときに人が端末名を決めていれば、同じ actor・端末名の有効なトークンを取り消して入れ替える（つなぎ直し。`revoked` はその数。端末側が名乗った端末名では取り消さない）。コードが違う・切れたら 401（外からの失敗は IP ごとに数え、10 分で 30 回を超えたら 429）。本文が不正・端末名が決まらないなら 400 でコードは消費しない。`/oauth/` の下なので EXPOSE=connector やプロキシの mTLS の除外でも外から届く。`synapstor connect` が呼ぶ |
| `POST /api/auth/tickets` | 人だけ（Cookie か人のトークンの Bearer）。新しい 1 回限りのログイン URL `LoginTicketResponse { login_url, expires_at, handoff: "passkey" \| "login" }`。`synapstor login-url` と、画面の QR（「スマホで追加」「スマホで登録する」）がこれを呼ぶ。full の Cookie からは recover のチケット。enroll の Cookie からはパスキーが 0 件のときだけふつうのチケット（それ以外は 403、セッションごとに 10 分で 5 回、超えたら 429）。`handoff` は URL の先でパスキーを使えるか（https かループバックなら passkey、http の閉じたネットワークは login） |

- Cookie は `synapstor_session`（HttpOnly、SameSite=Strict、https のときだけ Secure）。DB にはセッション ID の SHA-256 だけを保存する。
- 未認証は **401**（`code: UNAUTHENTICATED`、`WWW-Authenticate: Bearer`）。権限が無いのは 403（`FORBIDDEN`）。
- 無効な資格情報（Bearer・Cookie・`/oauth/connect` のコード・ログインチケット）を見せた失敗は、接続元 IP ごとに 10 分で 30 回まで。超えた IP からの無効な資格情報は 429（`RATE_LIMITED`）。正しい資格情報の要求と、資格情報を何も付けない要求（ふつうの 401）は止めない（decisions §14）。通らなかった Cookie は 401 の応答で消す（`Max-Age=0`）。
- セッションは使うたびに 30 日延びるが、ログイン（`created_at`）から `SYNAPSTOR_SESSION_MAX_AGE_DAYS`（既定 30 日）を越えては延びず、越えたら 401（行も消す）。Cookie はログインのときに 1 度だけ出し、`Max-Age` は期限までの秒数。`0` で上限なし（使うたびに延びるだけ）。
- ログアウトは Web セッションの行を消す（期限をずらすだけにしない。時計が戻っても同じ Cookie が生き返らないように）。
- チケットは serve のメモリにだけあり、CLI は DB から作れない。serve を止めずに新しい URL が要るときは、人のトークンを
  `SYNAPSTOR_TOKEN` に入れて `synapstor login-url` を実行する（エージェントのトークンでは 403）。
- Cookie での書き込み（GET 以外）は `Origin` ヘッダが必須。
- **提案の承認・却下は Cookie（Web）からだけ受ける。** human のトークンでも Bearer なら 403。
- Host / Origin が許可リスト（127.0.0.1・localhost・::1・待ち受けホスト・`server.allowedHosts`）に無ければ、どのパスも 403。

- 人の静的トークン（`human:*` の Bearer）は、この端末から直接来た要求（ループバックの接続元・転送ヘッダ無し・Host がループバックの名前）でだけ受ける。外からは 403。
- `__Host-synapstor_session`: `publicUrl` が https のとき、Cookie は Secure + `__Host-` の名前になる。

### パスキー（WebAuthn、decisions §14）

外からの人のログインはパスキーだけ。RP ID は `publicUrl` のホスト名（無ければ `localhost`）、origin は `publicUrl`（無ければ `http(s)://localhost:<任意のポート>`）。
ユーザー検証（UV）必須、発見可能な資格情報（resident key）必須、アルゴリズムは ES256 / RS256、attestation は `none`。

| メソッド・パス | 説明 |
| --- | --- |
| `POST /api/auth/passkeys/login/options` | 未ログインで呼ぶ。`PublicKeyCredentialRequestOptionsJSON`（`allowCredentials` は空）。チャレンジをログイン前の Cookie `synapstor_webauthn`（https では `__Host-`、5 分）に縛る。パスキーが 1 つも無ければ 403 |
| `POST /api/auth/passkeys/login/verify` | `AuthenticationResponseJSON` → `{ actor }` + セッションの Cookie（チケットのログインと同じもの）。失敗は 401 |
| `POST /api/auth/passkeys/register/options` | 人の Cookie（`enroll` も可）。`PublicKeyCredentialCreationOptionsJSON`。チャレンジはこのセッションに縛る |
| `POST /api/auth/passkeys/register/verify` | `{ response: RegistrationResponseJSON, name? }` → 201 `PasskeyRegisteredResponse { passkey, web_available }`。`enroll` のセッションは `full` に上がる |
| `GET /api/auth/passkeys` | 人の Cookie だけ。`ListPasskeysResponse { items: PasskeySummary[], rp_id, local, handoff }`（`handoff` は「スマホで追加」の URL の先でパスキーを使えるか）。公開鍵・資格情報の ID は返さない |
| `POST /api/auth/passkeys/:id/rename` | `{ name }`（1〜64 文字、制御文字なし）→ `PasskeySummary` |
| `POST /api/auth/passkeys/:id/revoke` | 論理削除（`status = revoked`）。そのパスキーで入ったセッションも消す。204。最後の 1 つは、この端末から直接の要求でなければ 403 |
| `POST /api/auth/sessions/revoke-others` | 人の Cookie だけ（`full`。Bearer は 403）。同じ人の Web セッションを、今の Cookie のもの以外すべて消す。`RevokeOtherSessionsResponse { ended }`。接続トークン・OAuth の許可は消さない。`auth_events` に `session.revoke_others`（detail に消した数） |

- チャレンジはサーバーのメモリにだけ置き、1 回限り・5 分。成否に関わらず取り出した時点で消す。
- 署名カウンタは前より大きいときだけ受ける（どちらも 0 のままの認証器は 0 同士を受ける）。進まない応答は 401 にし、`auth_events` に `passkey.clone_suspected`（warn）を残す。
- パスキーの入口（options / verify）は IP あたり 1 分に 20 回まで（超えたら 429）。
- `enroll` のセッションで使えるのは `/api/auth/me`・`/api/auth/passkeys/register/*`・`/api/auth/tickets`（パスキーが 0 件のときだけ通る）・ログアウトと画面の静的ファイルだけ（他の `/api` は 403）。同意画面にも入れない。

### 外に出す範囲（`SYNAPSTOR_EXPOSE`）

`publicUrl` があるときだけ効く。「外」はこの端末から直接来た要求（人の静的トークンと同じ判定）以外のすべて。

| 外からの要求 | `EXPOSE=all`（既定）・パスキーあり | `EXPOSE=all`・パスキーなし | `EXPOSE=connector` |
| --- | --- | --- | --- |
| Web 画面・`/api/*`・`/login` | 通す | 403（HTML の案内、`/api` は `FORBIDDEN` の JSON） | 403 |
| `/login?ticket=`（ログイン URL） | `enroll` のセッション | `enroll` のセッション | `enroll` のセッション |
| `enroll` のセッションの画面・登録の `/api` | 通す | 通す | 通す |
| `/mcp`・`/oauth/*`・`/.well-known/*`・`/healthz`・パスキーのログイン・ログアウト | 通す | 通す | 通す |

### 接続中のアプリと認証の記録（人の Cookie だけ）

| メソッド・パス | 説明 |
| --- | --- |
| `GET /api/oauth/grants` | `ListOAuthGrantsResponse { enabled, items: OAuthGrantSummary[] }`。取り消していない、期限内の接続 |
| `POST /api/oauth/grants/:id/revoke` | 接続を取り消す（その接続のトークンをすべて無効にする）。204 |
| `GET /api/tokens` | `ListApiTokensResponse { items: ApiTokenSummary[] }`。取り消していない有効な接続トークンの一覧（平文・ハッシュは返さない） |
| `POST /api/tokens/:id/owner` | オーナーの Cookie だけ（他のメンバー・Bearer は 403）。`UpdateTokenOwnerRequest { owner }` → `UpdateTokenOwnerResponse { token }`。エージェントトークンの所有者（`issued_by`）を登録済みの有効な人間メンバーに設定・変更する（人のトークンや停止中メンバーは 400）。`auth_events` に `token.owner_changed` を残す |
| `GET /api/auth/events?before=<seq>` | `ListAuthEventsResponse { items: AuthEventItem[], next_before }`。新しい順。秘密の値は含まない |

Bearer（人のトークンでも）は 403。OAuth のアクセストークンは `/api` のどこでも 401。

## OAuth（Claude のカスタムコネクタ）

`publicUrl` があり、OAuth が有効なときだけ生える。MCP 認可仕様 2025-11-25。手順と画面は `docs/guide/claude-connector.md`、決定は decisions §14。
`/.well-known/*`・`/oauth/register`・`/oauth/token`・`/oauth/revoke` は CORS `*`（Cookie を使わない）。`/oauth/*` は `Cache-Control: no-store`、本文は 64KB まで（超えたら 413）。

| メソッド・パス | 説明 |
| --- | --- |
| `GET /.well-known/oauth-protected-resource`、`.../oauth-protected-resource/mcp` | RFC 9728。`resource = ${publicUrl}/mcp`、`authorization_servers = [publicUrl]`、`scopes_supported` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414。`code_challenge_methods_supported: ["S256"]`、`token_endpoint_auth_methods_supported: ["none"]`、`authorization_response_iss_parameter_supported: true`。CIMD は宣言しない |
| `POST /oauth/register` | RFC 7591（JSON）。公開クライアントだけ。`redirect_uris` は https の許可ホストかループバック。IP ごとに 1 時間 10 件 |
| `GET /oauth/authorize` | 要求を検証してサーバー側に保存し、同じサイトの中継ページ → `GET /oauth/consent?request=<id>`。戻り先が不正ならエラー画面（転送しない） |
| `GET /oauth/consent?request=` | 同意画面（日本語、スクリプトなし）。未ログイン（または `enroll`）なら 401 の案内。パスキーがあれば「パスキーでログイン」（`/oauth/passkey-login.js`）、無ければ「まだ登録されていない」と初期設定の手順 |
| `GET /oauth/passkey-login.js` | 同意画面のログインだけに使う小さなスクリプト（CSP の `script-src 'self'` の内側） |
| `POST /oauth/consent` | 許可・拒否。人のセッション + CSRF + `Origin` 一致。戻り先へ `code`・`state`・`iss` を付けて 302 |
| `POST /oauth/token` | form-urlencoded。`authorization_code`（PKCE・`resource` 照合）と `refresh_token`（回転）。誤りは `invalid_grant` など RFC 6749 の形 |
| `POST /oauth/revoke` | RFC 7009。知らないトークンでも 200（有無を漏らさない） |

## MCP（Streamable HTTP）

`POST /mcp`。Bearer トークン必須（Cookie は受けない）。静的トークンか OAuth のアクセストークン。無い・無効なら 401 と
`WWW-Authenticate: Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/mcp", scope="..."`（OAuth が有効なとき）。
`synapstor:write` の無い接続には tools/list で読み取りのツールだけを見せ、それ以外の呼び出しは `isError`（hint 付き）。ステートレス（リクエストごとにサーバーと transport を作り、`Mcp-Session-Id` を返さない）。
`GET` / `DELETE` は 405。ダッシュボードのベンダー名はトークンの actor / label から推す（`agent:gemini-cli` → `gemini`）。

## ソース一式のダウンロード

`SYNAPSTOR_DOWNLOAD_PASSWORD` があるときだけ開く（無ければ 404）。ログインとは別の入口で、Cookie も Bearer も見ない。
外に出すかどうかは他の画面と同じ関所（`SYNAPSTOR_EXPOSE`）に従う。手順は docs/guide/docker.md §11。

| メソッドとパス | 説明 |
| --- | --- |
| `GET /download` | パスワードの入力画面（サーバーで組み立てる HTML、スクリプト無し）。配るブランチ・最終更新・コミットはパスワードの前には出さない。配るのは既定で `main`（`SYNAPSTOR_DOWNLOAD_REF` で変える） |
| `POST /api/download-source` | 本文の `password`（フォームか JSON）が合えば `application/zip` を返す。違えば 403（`FORBIDDEN`）、試行が多ければ 429。フォームなら入力画面を出し直し、JSON なら `{ error }` |

## 添付ファイル（decisions §22）

認証は他の /api と同じ（Bearer か Cookie。Cookie の書き込みは Origin 必須）。OAuth のトークンは /api では 401 なので、claude.ai のコネクタは MCP の `attach_file` で上げる（小さいものは中身を引数で、大きいものは下の `PUT /oauth/upload`）。読むのは `fetch_attachment`。

| メソッドとパス | 説明 |
| --- | --- |
| `POST /api/files?name=<名前>` | 本文は生のバイト列（multipart ではない）。201 `UploadFileResponse`（`file`・`url`・本文に貼る `markdown`）。大きすぎ 413 `FILE_TOO_LARGE`、受けない種類・壊れた画像・大きすぎる寸法 415 `UNSUPPORTED_FILE_TYPE`、容量 507 `STORAGE_FULL`、同時に多い 429 |
| `PUT /oauth/upload` | /api の認証の外。`Authorization: Bearer syu_…`（MCP の `attach_file` を名前だけで呼ぶと出る 1 回限りの札。15 分、1 人 50 枚まで）だけを受ける（decisions §63）。本文は生のバイト列、名前は札に入っている。201 `UploadFileResponse`。断る理由は `POST /api/files` と同じで、加えて札が無効・使用済み・出した接続が取り消し済みなら 401、秘密らしい文字列を含むテキストは 400。失敗した札は期限まで使い直せる |
| `GET /api/files?ids=<id,...>` | メタデータをまとめて（40 件まで）。purged は出さない |
| `GET /api/files/:id` | 1 つのメタデータ `{ file }` |
| `POST /api/files/:id/archive` | 保管（人か上げた本人）。本文からは引き続き見える |
| `GET /api/files/unused` | どのノードの head の本文からも指されていない添付（保管済みを含む。purged は除く）。新しい順 `ListUnusedFilesResponse`（decisions §38） |
| `POST /api/files/:id/purge` | 完全に消す。**人の Cookie とチームのオーナーだけ**。本文 `PurgeFileRequest`: `{ dry_run?, confirm_name?, reason? }`。`dry_run: true` → `{ dry_run, plan }`（`plan.blockers` = まだ指しているノードの head〈保管済みも〉・承認待ちの提案、`same_content` = 同じ中身の別の生きた行の数（1 以上なら実体は残る）、`old_revisions` = 指している前の版の数）。本番はファイル名の打ち込みと理由が要り、blockers があれば 400 `VALIDATION_FAILED`。消すと `record`（墓標 `file_purge_log` の行）。purged は 404 |
| `GET /api/nodes/:id/files` | そのノードの head の本文が指す添付 |
| `GET` / `HEAD /files/:id[/<名前>]` | 中身。名前は飾り。`?download=1` で常に attachment。Range は 1 つの範囲だけ（206 / 416）、ETag は `"<sha256>"` |

### アップロードの上限（decisions §62）

**人の Cookie だけ**（Bearer は人のトークンでも 403）。添付が無効のサーバーでは 403。

| メソッドとパス | 説明 |
| --- | --- |
| `GET /api/settings/uploads` | `UploadSettingsResponse`: `file_max_mb`・`tool_max_mb`（Web で決めた値。null は決めていない）、`effective`（いま効いている値、バイト）、`defaults`、`ceilings`（決められる限り、MB）、`updated_by`・`updated_at` |
| `POST /api/settings/uploads` | オーナーだけ。`UpdateUploadSettingsRequest { file_max_mb, tool_max_mb }`（1 以上の整数か null。両方要る）→ 同じ応答。範囲の外・`tool_max_mb` が 1 ファイルの上限を超えるものは 400。`auth_events` に `settings.uploads` を残す |

## 共有（書き出し・取り込み、decisions §26）

仕様は [sharing.md](sharing.md)、型の正本は `packages/shared/src/sharing.ts`。**人の Cookie だけ**（Bearer は人のトークンでも 403 `FORBIDDEN`）。Cookie の書き込みなので Origin も要る。MCP には出さない。

| メソッドとパス | 説明 |
| --- | --- |
| `POST /api/export` | 本文 JSON `ExportRequest`: `{ ids?, prefix?, depth?, include_drafts?, format: 'md' \| 'bundle', exported_by?, preview?, file_ids? }`（ids と prefix は和集合）。`file_ids?`（入れる添付。省けば本文が指す添付を全部、空なら入れない。本文が指していない id は無視、decisions §38）。`preview: true` → 200 `ExportPreview`（`nodes`・`files: { count, bytes, items }`〈count・bytes は入れるものだけ、items は候補の全部で `selected` 付き〉・`outside_links`・`embeds`〈範囲の本文が `![説明](/パス)` で埋め込んでいる範囲の外の構成図 `{ id, path, title, status, from[] }`。保管済み・include_drafts の無いときの下書きは出さない。decisions §39〉・`warnings`）。それ以外は本体: `md`（1 件だけ）は `text/markdown`、`bundle` は `application/zip`。どちらも `Content-Disposition: attachment; filename*=UTF-8''…`。0 件・md で複数は 400 `VALIDATION_FAILED`、上限超え（2,000 ノード・添付 2,000 件 / 1GB・zip のエントリ）は 413 `PAYLOAD_TOO_LARGE`。frontmatter の tags から `repo:` `assignee:` は落とす |
| `POST /api/import` | `multipart/form-data`: `file`（`.md` / `.zip`、1 つ以上）と `dry_run`（`1` で計画だけ。クエリの `?dry_run=1` でもよい）・`prefix`・`conflict`（`skip` 既定 \| `rename` \| `update`）・`status`（`draft` 既定 \| `active`）・`expect`（実行時に計画の `sha256`。dry run でなければ必須で、無ければ 400 `VALIDATION_FAILED`）。/api の 4MB の上限の外で流しながら受け、200MB で 413。同時に 1 本だけ（2 本目は 429）。→ 200 `ImportPlan`（dry run も実行も同じ形。実行は `applied: true` と各 item の `node_id`）。`sha256` はファイルの名前と中身に選択（prefix・conflict・status）を足したもの。`expect` が違えば 409 `IMPORT_PLAN_STALE`、zip を断れば 400 `BUNDLE_INVALID`、展開する `.md` の合計が 64MB を超えれば 413。1 件の失敗は items の `failed` に出し、残りは入れる。送り手の id は、前の取り込みと送り手の表示名が同じで今回の prefix の下にあるノードにだけ当てる（合わなければ警告 `origin_mismatch`）。受け手が編集済みのノードは `update` でも `skip` |

## 内容の近さ（decisions §27）

型の正本は `packages/shared/src/similarity.ts`。読むのは他の /api と同じ認証（Bearer か Cookie）、書き込み（dismiss・merge）は**人の Cookie だけ**（Origin も要る）。`measure` を省くと、意味の索引ができていれば `semantic`、無ければ `lexical`。**ベクトルは返さない**（座標・点数・id だけ）。scratchpad は出さない。

| メソッドとパス | 説明 |
| --- | --- |
| `GET /api/similar/status` | `SimilarityStatus`: `default_measure` と測りかたごとの `{ measure, ready, model, total, covered, host?, local?, error? }` |
| `GET /api/similar?node=<id\|path>&measure=&limit=` | 近いナレッジ（既定 8、最大 25）。`SimilarResponse`: `items[]` に `node`・`score`（コサイン）・`level`（`very_close` \| `close` \| `related` \| null）・`linked`・`duplicate`（とても近く、互いに上位 3 位以内）。無いノード・保管済みは 404 `NOT_FOUND`、意味の索引が無い（未設定・計算中・送らないノード）のに `measure=semantic` は 400 `VALIDATION_FAILED`（hint に lexical で再試行） |
| `GET /api/similar/pairs?measure=&include_dismissed=true&include_retired=true&limit=` | 重複の候補（近い以上で互いに上位 3 位以内、最大 200）。引退したノードを含む組は `include_retired` が無ければ外す。`SimilarPairsResponse`: `items[]`（`a`・`b`・`score`・`level`・`linked`・`dismissed`）と `dismissed`（別物とした組の数）、`retired`（引退のため外した組の数） |
| `GET /api/similar/map?measure=&dims=2\|3&kind=&tags=&path_prefix=&member=` | 地図。`SimilarMapResponse`: `points[]`（`node`・`x y z`（-1〜1）・`cluster`）、`clusters[]`（`id`・`label`・`size`）、`links[]`（近傍の組 `a b score linked`）。種で固定し、同じ入力なら同じ図 |
| `POST /api/similar/dismiss` | `{ a, b, undo? }`。別物として扱う（`undo: true` で戻す）。→ `{ ok: true }`。同じノードどうしは 400 |
| `POST /api/similar/merge` | `{ keep, keep_base_rev, drop, drop_base_rev, body?, tldr?, reason? }`。1 トランザクションで keep に追記（body を省けば「## <表題> からまとめた内容」の節）+ supersedes、drop を保管。rev がずれていれば 409 `REVISION_CONFLICT` で何も書かない。→ `{ keep: MutationResult, drop: MutationResult }` |

## デザイン（decisions §42）

型の正本は `packages/shared/src/design.ts`（`DesignsResponse` は `api.ts`）。読むのは他の /api と同じ認証（Bearer か Cookie）。書き込みは専用の経路を持たず、`/ops/design/<name>` のノードをふつうに作る・変える（`POST /api/nodes`・`/api/nodes/:id/mutations`）。そのとき core が本文の ```` ```synapstor-design ```` を検査し、不正・コントラスト 3:1 未満・JSON 8KB 超・直下 50 件超は 400 `VALIDATION_FAILED`（英語の message と hint、`issues[].message` は `design: …`）。4.5:1 未満は `warnings` に入る。`design.blockStyles`（表と段落の型、decisions §43）は名前 → `{ label, kind: 'table' \| 'paragraph', … }` で 12 個まで。本文の `<!-- style: 名前 -->` の誤りは書き込みの `warnings`（`style mark (line N): …`）で返り、拒否しない。

| メソッドとパス | 説明 |
| --- | --- |
| `GET /api/designs` | `DesignsResponse`: `designs[]`（`name`・`path`・`id`・`rev`・`title`・`status`・`design`）と `invalid[]`（`name`・`path`・`errors[]`）。`/ops/design/` 直下の active だけ（draft・引退・孫以下は出さない）。読むたびに同じ検査を通し、通らない head は `invalid` に分ける。`default` が先頭、あとは名前順 |

## 整理の点検（decisions §50）

型と規則の判定の正本は `packages/shared/src/health.ts`（`HealthQuery`・`HealthResponse`・`evaluateHealth`）。読むのは他の /api と同じ認証（エージェントのトークンも可。CLI の `synapstor health` が使う）。読むだけで、ノードも結果も書かない。直すのは各ノードのふつうの書き込み・提案。設定は KB のノード `/ops/health`（kind spec・active。本文に ```` ```synapstor-health ```` の JSON を 1 つ。書き方は [`../guide/health.md`](../guide/health.md)）。死活確認の `/healthz` とは別物。

| メソッドとパス | 説明 |
| --- | --- |
| `GET /api/health` | `HealthQuery`: `project?(slug) rules?(規則コードのカンマ区切り) severity?(error,warn,info のカンマ区切り) limit?(≤5000、既定 500)`。`HealthResponse { generated_at, nodes, settings{path, source: node\|default, errors[]}, counts[{rule, severity, count}], projects[{slug, count}], by_severity{error, warn, info}, total, findings[], truncated }`。`HealthFinding { rule, severity, path, node_id, project, message, fix }`（message と fix は日本語 1 文）。並びは重さ → 規則 → パス。`counts` は project だけで絞った数（規則・重さで絞る前）、`projects` は絞る前の数、`by_severity` は project と rules で絞った後・severity で絞る前の重さごとの数（CLI の `--fail-on` が使う）、`total` はすべて絞った後の数。書き込みが無い間は 60 秒、書き込みがあっても 5 秒は前の計算を使い回す（`generated_at` が計算した時刻）。知らない規則・重さは 400 `VALIDATION_FAILED` |

## 開始時のブリーフィング（decisions §51・§53）

型の正本は `packages/shared/src/brief.ts`（`BriefQuery`・`BriefResponse`・`SessionBriefing`）。組み立ては MCP の `report_status target=session action=start` と同じ（`core/src/service/domains/briefing.ts`）で、セッションを始めずに読む入口。読むのは他の /api と同じ認証（エージェントのトークンも可。CLI の `synapstor brief` が使う）。読むだけで、セッションも project も作らない（report_status の自動作成 `projectAutoCreate` は効かない）。

| メソッドとパス | 説明 |
| --- | --- |
| `GET /api/brief` | `BriefQuery`: `project?(project / app の id・パス、または git の remote・名前。report_status の project と同じ引き方) rules_rev?(手元の規約の rev。今と同じなら起動カードを省く)`。`BriefResponse { project: {id, path} \| null, briefing: SessionBriefing \| null, text: string \| null }`。`text` は MCP が `--- briefing ---` から足すのと同じ文。規約の起動カードは `SYNAPSTOR_RULES_REF`（§49）から。project を省けば起動カードだけ。当たらない project は 400 `VALIDATION_FAILED`（`did_you_mean` に候補）、無い id・パスは 404 `NOT_FOUND` |

## 死活確認

`GET /healthz`（認証なし）。DB に `SELECT 1` を流せれば `200 ok`、流せなければ `503 unhealthy`。中身（版・件数）は返さない。
Host の検査は他と同じく通る。compose の healthcheck とリバースプロキシの監視に使う。

## Web 配信

`packages/web/dist` があれば `/` 以下で配る。拡張子の無いパスで `Accept: text/html` のものは `index.html` に落とす（SPA）。
