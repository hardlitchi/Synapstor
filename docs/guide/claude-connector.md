# Claude のカスタムコネクタでつなぐ

Claude（claude.ai・Claude Desktop・Claude Code）に、Synapstor の URL を入れるだけで MCP サーバーとして追加し、
Synapstor 自身の同意画面で「許可する」を押してつなぐ手順です。トークンを手で発行して貼る必要はありません。

裏側は MCP の認可仕様（2025-11-25 版）に沿った OAuth 2.1 です。Synapstor が認可サーバーと保護リソース（`/mcp`）を兼ねます。

## 1. 前提

- Synapstor が **https の公開 URL** で届くこと。claude.ai からの接続は Anthropic のサーバーから来るので、自宅の LAN の中だけでは届きません。
  TLS はリバースプロキシ（nginx / Caddy）で終端します。構成は [docker.md §4](docker.md) を見てください。
- `.env` に次を設定します。

```dotenv
SYNAPSTOR_PUBLIC_URL=https://kb.example.com     # 利用者と Claude から届く URL（パスは付けない）
SYNAPSTOR_TRUST_PROXY=203.0.113.10              # リバースプロキシの送信元 IP（VPS ならそのグローバル IP）
# 以下は空のままでよい
SYNAPSTOR_OAUTH_ENABLED=                        # 空 = PUBLIC_URL があれば有効。止めたいときだけ off
SYNAPSTOR_OAUTH_REDIRECT_HOSTS=                 # 空 = claude.ai, claude.com と Gemini 用リダイレクトホスト
SYNAPSTOR_OAUTH_ALLOW_LOOPBACK=                 # 空 = on（Claude Code の http://localhost:<port>/callback を受ける）
```

`docker compose up -d` で起動し直すと、ログに外向きの URL と OAuth が有効なことが出ます。

確かめかた（手元の端末から）:

```bash
curl -s https://kb.example.com/.well-known/oauth-protected-resource/mcp
# → {"resource":"https://kb.example.com/mcp","authorization_servers":["https://kb.example.com"], ...}
curl -si https://kb.example.com/mcp -X POST | grep -i www-authenticate
# → WWW-Authenticate: Bearer resource_metadata="https://kb.example.com/.well-known/oauth-protected-resource/mcp", scope="..."
```

URL（issuer・`resource`・ログイン URL）は `SYNAPSTOR_PUBLIC_URL` だけから作ります。`X-Forwarded-Host` / `-Proto` は読みません。
`X-Forwarded-For` は、ソケットの相手が `SYNAPSTOR_TRUST_PROXY` の IP のときだけ読み、記録とレート制限の IP に使います。

## 2. 先にパスキーを登録しておく

同意画面は、Synapstor の持ち主（Web にログインしている人）にしか許可を出させません。外からのログインは**パスキーだけ**なので、
最初に 1 度、パスキーを登録しておきます。

1. ホストで `docker compose exec synapstor synapstor login-url` を実行します（コンテナでなければ `synapstor login-url`）。
2. 表示された `https://kb.example.com/login?ticket=…` を、Claude を使う端末のブラウザ（スマホでも可）で開きます。
3. 「パスキーを登録」の画面になるので、指紋・顔・画面ロックの PIN などで登録します。登録が済むと、そのまま Web を使えます。

外から開いたログイン URL では、パスキーの登録しかできません（URL が漏れても、それだけでナレッジや同意には届かないように）。
パスキーがまだ無いうちは、外からの Web 画面と `/api` は 403 で閉じています（[docker.md §5](docker.md#5-外からの-web-とパスキー)）。

Claude で「接続」を押したとき、そのブラウザでログインしていなければ、同意画面に「パスキーでログイン」が出ます。押してパスキーで確かめると、
そのまま同意画面に戻ります。パスキーがまだ 1 つも無いときは、同意画面が「パスキーが登録されていません」と出して上の手順を案内します。

コネクタだけを外に出し、Web 画面は外に見せたくないときは `SYNAPSTOR_EXPOSE=connector` にします。その場合も同意画面のパスキーのログインは使えます。

## 3. Claude で追加する

### claude.ai / Claude Desktop

1. 設定 →「コネクタ」→「カスタムコネクタを追加」。
2. URL に **`https://kb.example.com/mcp`**（`SYNAPSTOR_PUBLIC_URL` + `/mcp`）を入れて追加。OAuth のクライアント ID・シークレットの欄は空のままにします（Synapstor は動的クライアント登録に対応しています）。
3. 「接続」を押すと Synapstor の同意画面が開きます（次の節）。「許可する」で Claude に戻り、接続済みになります。

組織のプランでは、カスタムコネクタの追加に管理者の権限が要ることがあります。

### Gemini（カスタムコネクタ）

1. Gemini の設定からカスタムコネクタ（MCP サーバー）を追加。
2. URL に **`https://kb.example.com/mcp`**（`SYNAPSTOR_PUBLIC_URL` + `/mcp`）を入れて追加。OAuth のクライアント ID・シークレットの欄は空のままにします（動的クライアント登録でつながります）。
3. 接続を進めると Synapstor の同意画面が開きます。「許可する」で Gemini に戻り、接続済みになります。

> `SYNAPSTOR_OAUTH_REDIRECT_HOSTS` を手動で指定している場合は、`oauth-redirect.googleusercontent.com`・`oauth-redirect-sandbox.googleusercontent.com`・`oauth-redirect-test.googleusercontent.com`（Gemini Enterprise / Team は `vertexaisearch.cloud.google.com`）も並べてください。Gemini は動的クライアント登録で 3 ホスト × 2 パス（`/r/`・`/a/`）の計 6 個の `redirect_uri` をまとめて送ります。

### Claude Code

```bash
claude mcp add --transport http synapstor https://kb.example.com/mcp
claude            # 対話画面で /mcp → synapstor → Authenticate
```

ブラウザで同じ同意画面が開きます。戻り先は `http://localhost:<ポート>/callback` なので、`SYNAPSTOR_OAUTH_ALLOW_LOOPBACK` を off にしていると拒否されます。
同じ端末の serve に静的トークンでつなぐ従来の方法（[agents.md](agents.md)）もそのまま使えます。

## 4. 同意画面に出るもの

| 表示 | 意味 |
| --- | --- |
| 警告「今あなた自身が Claude で『接続』を押した場合だけ承認してください」 | 他人が作った認可リンクを踏まされて許可してしまう攻撃への備え。心当たりがなければ「拒否する」 |
| アプリの名前（**自己申告**） | 登録時にアプリ自身が名乗った名前。Synapstor は確かめていないので、判断の材料にしない |
| 戻り先のホスト | 許可後にコードを送る先（例 `claude.ai`）。ここが本物かどうかが一番の手がかり |
| 登録してからの時間（例「12 秒前に登録」） | Claude は「接続」を押した直後に登録するので、ふつうは数秒〜数十秒前。何時間も前なら疑う |
| ループバックの注意 | 戻り先が `localhost` / `127.0.0.1` のとき（Claude Code など）。この端末の別のプログラムでも受け取れる戻り先なので、自分で起動したものか確かめる |
| 権限 | `synapstor:read`（読み取り）、`synapstor:write`（書き込み・状況報告）、`offline_access`（再ログインなしで更新） |
| 「読み取りのみ」のチェック | 付けると書き込みの権限を渡さない。Claude からは `search_index` などの読み取りツールだけが見える |
| 書き込みの名前 | このアプリが書いた版の作者（`agent:<名前>`）。claude.ai なら `claude-web`、Gemini なら `gemini-web`、ループバックなら `claude-code` が既定。`agent:` の部分は変えられない。同じ名前の接続が既にあっても `-2` などは付けず、そのまま共有する |

接続は常にエージェントとして扱われます。人（`human:*`）の権限は渡せないので、提案の承認・却下は今までどおり Web からだけです。
書き込みは通常のガバナンス（人の spec / adr への変更は変更提案になる）を通ります。

## 5. 接続を確かめる・取り消す

Web の右上「設定」に 3 つの欄があります。

- **パスキー**: 登録したパスキーの一覧（名前・登録日時・最後に使った時刻）。追加・名前の変更・取り消しができます。
  端末を無くしたときに備えて 2 つ以上を勧めます。最後の 1 つは外からは取り消せません。
- **接続中のアプリ**: 許可した接続の一覧（アプリの名前・書き込みの名前・戻り先・権限・許可した日時・最後に使った時刻）。
  「取り消す」を押すと、そのアプリのアクセストークンとリフレッシュトークンがすぐ無効になります。もう一度使うには Claude で接続し直します。
- **認証の記録**: ログイン・アプリの登録・同意・トークンの発行と更新・取り消し・回数の上限などを、日時と接続元の IP 付きで残します（秘密の値は残しません）。
  「認可コードの再使用」「リフレッシュトークンの再使用」「パスキーの署名カウンタの逆戻り」は盗用・複製の兆候です。その接続は自動で取り消されているので、心当たりを確かめてください。
  記録は追記のみで、90 日を過ぎたものは掃除で消えます。

## 6. トークンの寿命

| もの | 寿命 |
| --- | --- |
| 認可コード | 5 分・1 回限り（2 回目の使用は盗用とみなして接続ごと取り消す） |
| アクセストークン（`syn_at_…`） | 1 時間（`SYNAPSTOR_OAUTH_ACCESS_TOKEN_TTL_SEC`） |
| リフレッシュトークン（`syn_rt_…`） | 使うたびに新しいものに替わる。使わなければ 30 日で失効（`SYNAPSTOR_OAUTH_REFRESH_TOKEN_TTL_SEC`） |
| 接続そのもの | 許可から 90 日。過ぎたら Claude で接続し直す |

使い終わったリフレッシュトークンが 30 秒以上たってから再び使われたら、接続ごと取り消します（30 秒以内は通信の再送とみなし、
新しい組を発行し直して前の組を無効にします。生きているリフレッシュトークンは常に 1 つです）。

DB にはどのトークンも SHA-256 だけを保存します。OAuth のトークンは `/mcp` でだけ使え、`/api`（Web の REST）では 401 です。

## 7. 安全のために知っておくこと

- 公開 URL に届く人は誰でも、ログイン画面・同意画面・メタデータ（`/.well-known/*`）を見られます。許可を出せるのは、パスキーでログインした人だけです。
- 人の静的トークン（`synapstor init` で表示されたもの、`synapstor token create --actor human:<名前>` で作ったもの）は、この端末から直接来た要求でしか受けません。プロキシ経由や別の端末からは 403 です。
  外から使うのは OAuth の接続か、エージェントの静的トークンにしてください。
- 戻り先は既定で `claude.ai` / `claude.com`・Gemini 用の Google リダイレクトホスト（`oauth-redirect*.googleusercontent.com`・`vertexaisearch.cloud.google.com`、https）とループバックだけです。ほかのクライアントを使うなら `SYNAPSTOR_OAUTH_REDIRECT_HOSTS` にホスト名を足します。
  戻り先が許可されていない要求は、どこにも転送せずにエラー画面を出します。
- 登録（`/oauth/register`）は IP ごとに 1 時間 10 件、トークンは 1 分 60 回、ログインは 1 分 10 回まで。一度も使われない登録は 24 時間で消えます。
  パスキーの入口は 1 分 20 回まで。アカウントのロックはしません（他人が失敗を重ねてあなたを締め出せないように）。
- 同意の送信は、Web のセッション・同意画面ごとの 1 回限りの CSRF トークン・`Origin` が公開 URL と一致すること、の 3 つがそろわないと受けません。

## 8. うまくいかないとき

| 症状 | 確かめること |
| --- | --- |
| Claude が「接続できません」 | `curl https://kb.example.com/.well-known/oauth-protected-resource/mcp` が JSON を返すか。プロキシが `/.well-known/` を別の場所（ACME など）に回していないか |
| 起動しない（https の公開 URL が無い） | 127.0.0.1 以外で待ち受けるときは `SYNAPSTOR_PUBLIC_URL`（https）か serve 自身の TLS が要る。どうしても平文で試すなら `SYNAPSTOR_ALLOW_INSECURE_HTTP=on` |
| 403「このホスト名からの接続は許可されていません」 | プロキシが `Host` を書き換えていないか（`proxy_set_header Host $host;`） |
| 同意画面がずっと「ログインしてください」 | 「パスキーでログイン」を押したか。同じブラウザで公開 URL（`https://kb.example.com`）の側にログインしたか（`http://127.0.0.1:7777` でログインした Cookie は別物）。ログイン URL で入っただけ（パスキー未登録）のセッションでは同意できない |
| 同意画面が「パスキーが登録されていません」 | §2 の手順で最初のパスキーを登録する |
| 「この URL ではパスキーを使えません」 | パスキーは `SYNAPSTOR_PUBLIC_URL` のホスト名に結びつく。公開 URL（https）から開いているか |
| 「許可する」で 403 | 同意画面を開き直してからもう一度（CSRF トークンは 1 回限り・15 分で失効） |
| 戻り先が許可されていない | `SYNAPSTOR_OAUTH_REDIRECT_HOSTS` と `SYNAPSTOR_OAUTH_ALLOW_LOOPBACK`。claude.ai の戻り先は `https://claude.ai/api/mcp/auth_callback` |
| しばらくすると切れる | 「設定 › 認証の記録」に再使用の記録が無いか。接続から 90 日たっていないか |
| 429 | 回数の上限。記録の接続元 IP がすべてプロキシの IP なら `SYNAPSTOR_TRUST_PROXY` が合っていない |

## 9. 対応していないもの

- Client ID Metadata Document（CIMD）。メタデータで宣言していないので、Claude は動的クライアント登録（DCR）を使います。
- 機密クライアント（client_secret）。公開クライアント + PKCE（S256）だけです。
- パスワード・TOTP・外部のログイン（OIDC）。人のログインはパスキーだけです。
- 一部のノードだけを渡す権限。権限は読み取りか読み書きかの 2 段階です。

この手順は、MCP SDK の OAuth クライアントと Playwright で同意画面を押す通し確認（`npm run e2e`）で確かめています。
実際の claude.ai からの接続は、各自の公開環境で確かめてください（[compat-report.md](../design/compat-report.md#claude-のカスタムコネクタoauth)）。
