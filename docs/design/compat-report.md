# マルチベンダー互換の確認結果（M4）

> 履歴: 2026-10-29（M4）時点の文書。今の正は [decisions.md](decisions.md)。

2026-10-29。decisions §11 の「Claude Code / Gemini CLI / Antigravity / MCP Inspector で互換確認」を、
この開発環境（Linux コンテナ、Node 22.22.0、外向きは HTTPS のプロキシ経由）で **実際に動かせた範囲だけ** 記録する。
動かしていないものは「未検証」と書き、推測で ✓ を付けない。

確認に使った serve は、一時ディレクトリに `synapstor init` し、このリポジトリの `docs/` を
`synapstor import docs --prefix synapstor/docs` で取り込んだもの（dogfood と同じ DB、ノード 10〜13 件）。
トークンはクライアントごとに発行した（`agent:claude-code` / `agent:gemini-cli` / `agent:inspector`）。

## まとめ

| クライアント | 版 | stdio（`synapstor mcp`） | HTTP 直結（`/mcp`） | 確かめた深さ |
| --- | --- | --- | --- | --- |
| MCP Inspector（CLI モード） | 2.13.0 | ✓ | ✓ | initialize・tools/list（`--strict`）・tools/call・prompts/list・resources/templates/list |
| Claude Code | 2.1.312 | ✓ Connected | ✓ Connected | `claude mcp add` → `claude mcp list` の接続確認まで。モデルからのツール呼び出しは未実施 |
| Gemini CLI | 0.66.0 | ✓ Connected | ✓ Connected | `gemini mcp add` → `gemini mcp list` の接続確認まで（API キー不要の範囲）。モデルからの呼び出しは未実施 |
| OpenAI Codex CLI | 0.165.0 | △ 登録のみ | △ 登録のみ | `codex mcp add` / `list` / `get` で設定が書けることまで。Codex の `mcp list` は接続しない |
| Antigravity | — | 未検証 | 未検証 | この環境では動かせない。設定例とチェックリストを [agents.md](../guide/agents.md#antigravity) に置いた |
| tools/list の形（全ベンダー） | — | ✓ | ✓ | 実サーバーの応答を `scripts/check-tools.mjs` で検査（下記） |
| Claude のカスタムコネクタ（OAuth） | — | — | ✓ ローカルで確認 | MCP SDK 1.32 の OAuth クライアント + Playwright で同意画面を押す通し確認（下記）。実際の claude.ai からは未検証（利用者の手元で確認） |

「モデルからのツール呼び出し」は、どのクライアントもモデルの認証（API キーやログイン）が要るため、
この環境では行っていない。ツールの呼び出しそのものは MCP Inspector と、MCP SDK のクライアント
（dogfood、[phase1-report.md](phase1-report.md#dogfood)）で確かめた。

## MCP Inspector（CLI モード）

```bash
# stdio（synapstor mcp が serve へ中継）
inspector --cli -e SYNAPSTOR_URL=http://127.0.0.1:7791 -e SYNAPSTOR_TOKEN=<agent:inspector> \
  --method tools/list --strict -- node packages/cli/dist/bin.js mcp
inspector --cli ... --method tools/call --tool-name search_index --tool-arg query=ミラー --tool-arg limit=3 -- node packages/cli/dist/bin.js mcp

# HTTP 直結
inspector --cli http://127.0.0.1:7791/mcp --transport http --header "Authorization: Bearer <token>" --method tools/list --strict
inspector --cli ... --method tools/call --tool-name fetch_node --tool-arg ref=/synapstor/docs/design/decisions --tool-arg outline_only=true
inspector --cli ... --method prompts/list
inspector --cli ... --method resources/templates/list
```

| 確認 | 結果 |
| --- | --- |
| stdio: tools/list `--strict` | 終了コード 0。8 ツール。移植性の問題の報告なし。stderr は `[synapstor mcp] connected to …/mcp` の 1 行だけ（stdout を汚さない） |
| stdio: tools/call `search_index` | 終了コード 0。`id\|kind\|path\|status\|r<rev>\|tags\|tldr` の行と `-- shown=… next_cursor=…` のフッター |
| HTTP: tools/list `--strict` | 終了コード 0。8 ツール。問題の報告なし |
| HTTP: tools/call `fetch_node`（outline_only） | 終了コード 0。メタデータ行・tldr・見出しの outline |
| HTTP: prompts/list | `synapstor_onboard` 1 件 |
| HTTP: resources/templates/list | `synapstor://node/{id}`（text/markdown） |
| HTTP: トークンなし | 終了コード 3。serve の 401 を受けた Inspector が OAuth を始めようとして `auth_required` で止まる（Synapstor は OAuth を持たない。想定どおり） |
| runbook プラグイン入りの serve | tools/list に `runbook__list_steps` が加わり 9 ツール。検査も合格 |

## Claude Code

隔離した HOME で `claude mcp add` を 3 通り（stdio・HTTP・誤ったトークンの HTTP）登録し、`claude mcp list` で接続を確かめた。

| 確認 | 結果 |
| --- | --- |
| `--scope local` の stdio | ✓ Connected |
| `--scope local` の HTTP（`--header "Authorization: Bearer …"`） | ✓ Connected |
| 誤ったトークン | × Failed to connect — 401 と Synapstor のエラー本文（`UNAUTHENTICATED`、hint 付き）がそのまま表示される。Authorization を指定したときは OAuth に落ちない |
| `--scope project`（`.mcp.json`） | 3 つとも「⏸ Pending approval (run `claude` to approve)」。各自が対話画面で承認するまでつながらない。トークンを含む `.mcp.json` を共有しない方がよいので、手引きでは local / user を勧めた |

## Gemini CLI

隔離した HOME で、モデルの API キー無しに `gemini mcp add` と `gemini mcp list` を試した。

| 確認 | 結果 |
| --- | --- |
| `--scope project`（既定）の add | **失敗**: `Cannot modify settings in an untrusted workspace`。フォルダを信頼するか `GEMINI_CLI_TRUST_WORKSPACE=true` が要る。手引きに書いた |
| `--scope user` の stdio | 追加でき、`mcp list` で ✓ Connected |
| 信頼したフォルダでの project の stdio / HTTP（`-H "Authorization: Bearer …"`） | どちらも ✓ Connected |
| 誤ったトークンの HTTP | ✗ Disconnected（理由は表示されない） |
| 書かれた設定 | stdio は `command` / `args` / `env`、HTTP は `"type": "http"`, `"url"`, `"headers"`（agents.md に載せた形と一致） |

`gemini mcp list` が確かめるのは接続（initialize）まで。ツールのスキーマを Gemini の API に渡すのはモデル呼び出しのときなので、
スキーマ側は下の「tools/list の形」の検査で代える。

## OpenAI Codex CLI

`CODEX_HOME` を隔離して `codex mcp add` を stdio（`--env`）と HTTP（`--url` + `--bearer-token-env-var SYNAPSTOR_TOKEN`）で登録した。
`~/.codex/config.toml` に `[mcp_servers.<name>]` の形で書かれ、`codex mcp list` に「enabled」と出る。
ただし Codex の `mcp list` は接続を試さないので、**つながるかは未検証**（モデルのログインが要る `codex exec` は行っていない）。
HTTP は Bearer トークンを設定ファイルに書かずに環境変数から読ませられる（`bearer_token_env_var`）。

## Antigravity — 未検証（利用者の手元で確認）

この環境では動かせない。公式文書（antigravity.google/docs/mcp・/docs/rules、2026-10-29 に参照）では:

- MCP の設定は `mcp_config.json`。全体は `~/.gemini/config/mcp_config.json`、ワークスペースは `.agents/mcp_config.json`
- stdio は `command` / `args` / `env`、HTTP は `serverUrl`（`url` も可）+ `headers`。Streamable HTTP のみ（Synapstor の `/mcp` はこれ）
- ワークスペースの `AGENTS.md` を規則として読む（追加設定なし）

確認の手順は [agents.md のチェックリスト](../guide/agents.md#antigravity) にある。結果はこの節に追記する。

2026-10-31（利用者の手元、Antigravity CLI）: OAuth でつながった。DCR で登録し、戻り先 `https://antigravity.google/oauth-callback`
の画面に出たコードを端末へ貼る形。1 回目は `invalid_grant`「The authorization code is invalid」で失敗し、やり直すと通った。
CLI が同意の途中で認証をやり直す既知の不具合（antigravity-cli#1314）に当たったとみている。これを受けて、
コードの寿命を 60 秒から 5 分に延ばし（手で貼る時間）、client_id の食い違いを理由つきで返して認証の記録に残し、
貼った値の前後の空白や戻り先の URL 丸ごとからコードを取り出すようにした。

## tools/list の形（ベンダーごとの制約）

`scripts/check-tools.mjs` が実サーバーの tools/list（または Inspector が出した JSON）を次の規則で検査する。
単体テスト（`packages/shared/src/tools/tools.test.ts`）は zod から作ったスキーマを見るが、こちらは SDK とプラグインの登録を
通ってクライアントに届いた形を見る。

| 規則 | 出典 | 結果 |
| --- | --- | --- |
| ツール名 `^[a-z0-9_]{1,40}$` | decisions §11 | ✓ |
| ツール名 `^[a-zA-Z0-9_-]{1,64}$` | Claude（Messages API の tools[].name） | ✓ |
| ツール名 `^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$` | Gemini（FunctionDeclaration.name） | ✓ |
| ツール名 `^[a-zA-Z0-9_-]{1,64}$` | OpenAI（function.name） | ✓ |
| description 1,024 字以内 | OpenAI（いちばん厳しい） | ✓ |
| 入力スキーマ: `$ref` / `$defs` / `additionalProperties` / `const` / `nullable` / 型の配列 / 入れ子のオブジェクト（配列の要素 1 段を除く）なし | Gemini の function declaration（`findGeminiSchemaProblems`） | ✓ |

stdio 経由・HTTP 直結・プラグイン入りの 3 通りとも合格（8 / 8 / 9 ツール）。MCP Inspector の `--strict` も問題を報告しなかった。

## 見つけた問題と対処

| 問題 | 対処 |
| --- | --- |
| `@AGENTS.md` を文の途中に置いていた（`… を参照: @AGENTS.md`）。Gemini CLI の文書は取り込みを行頭に置く形でしか示しておらず、文中で効く保証がない | init が足す参照を 2 行にし、`@AGENTS.md` を単独の行にした |
| Gemini CLI の既定スコープ（project）は信頼していないフォルダで失敗する | 手引きに `--scope user` と信頼の方法を書いた。init の表示も `--scope user` の例にした |
| Claude Code の project スコープは承認待ちになり、しかもトークンが `.mcp.json` に入って共有されうる | 手引きで local / user スコープを勧め、トークンを git に入れない注意を書いた |
| トークンなしの HTTP 接続で、クライアント（Inspector）が OAuth を始めようとする | 当時は OAuth 非対応だった。いまは `publicUrl` を設定すれば OAuth で進める（decisions §14、下記）。設定していなければ従来どおりトークンを付ける |

## Claude のカスタムコネクタ（OAuth）

`npm run e2e` の中で、本物の serve（`SYNAPSTOR_PUBLIC_URL=http://127.0.0.1:<port>`）に MCP SDK 1.32.2 の
`StreamableHTTPClientTransport` + `authProvider`（Claude と同じく DCR → 認可コード + PKCE）でつないだ。

| 確認 | 結果 |
| --- | --- |
| トークンなしの接続 → 401 + `WWW-Authenticate` の `resource_metadata` から認可サーバーを発見 | ✓ SDK が `UnauthorizedError` で同意画面の URL を返す |
| 動的クライアント登録（ループバックの戻り先） | ✓ |
| 別サイトから同意画面を開く（SameSite=Strict の Cookie が付くか） | ✓ 中継ページを挟んで同意画面にログイン済みで届く |
| 同意画面: 自己申告の名前・ループバックの注意・既定の作者名 `claude-code` | ✓（スクリーンショット 09） |
| 「許可する」→ 戻り先に `code` と `iss` | ✓ 本物の HTTP サーバーで受けた |
| `finishAuth` → tools/list → `create_node` | ✓ 作者は同意画面で決めた `agent:claude-e2e` |
| Web の「設定 › 接続中のアプリ」で取り消し → 同じトークンで 401 | ✓（スクリーンショット 10） |

単体テスト（`packages/server/src/oauth.test.ts`）で、PKCE・コードの再使用・リフレッシュの回転と再送の猶予・スコープ・CSRF / Origin・
レート制限・`trustProxy`・本文の上限・人のトークンの拒否を確かめている。

**未検証（利用者の手元で確認）**: 実際の claude.ai / Claude Desktop / Claude Code からの接続。この環境からは公開の https で serve を出せないため。
確かめる手順は [claude-connector.md](../guide/claude-connector.md) の §1〜§5。特に、プロキシが `Host` をそのまま渡すこと、
claude.ai の戻り先 `https://claude.ai/api/mcp/auth_callback` が受け付けられること、トークンの更新後も接続が続くことを見てほしい。
