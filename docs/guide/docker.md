# Docker（compose）で動かす

リポジトリの根にある `compose.yaml` と `.env` だけで Synapstor を起動できます。
コンテナの中では初回起動時に `synapstor init` が自動で流れ、設定・DB・ミラーはすべてボリューム（`/data`）に入ります。

- 1 インスタンスだけで動かしてください。SQLite と、serve のメモリにある 1 回限りのログイン URL は複数台で共有できません（`scale` や `replicas` を増やさない）。
- 画面とエージェント（MCP）は同じポートの `/`・`/api`・`/mcp` で受けます。

## 1. はじめる

```bash
cp .env.example .env
# .env の SYNAPSTOR_HUMAN_NAME に自分の名前（小文字英数と . _ -）を書く
docker compose up -d
docker compose logs synapstor     # 1 回限りのログイン URL が出る
```

`.env` を置かずに、シェルの環境変数で渡してもかまいません（Docker Compose 2.24 以降）。
CI・systemd・シークレット管理の仕組みから値を入れるときに使えます。同じ名前ならシェルの値が `.env` に勝ちます。

```bash
SYNAPSTOR_HUMAN_NAME=synaps docker compose up -d
# または export してから
export SYNAPSTOR_HUMAN_NAME=synaps SYNAPSTOR_PUBLIC_URL=https://kb.example.com
docker compose up -d
```

ログに出る `http://127.0.0.1:7777/login?ticket=...` をブラウザで開くとログインできます（1 回限りで、10 分で切れます。切れたら下の `login-url`）。
`SYNAPSTOR_PUBLIC_URL` を設定していれば、ログイン URL はその URL で出ます。

`SYNAPSTOR_PUBLIC_URL` を設定して外（リバースプロキシ）から使うときは、ログイン URL で入った直後に **パスキーの登録画面** になります。
外からの人のログインはパスキーだけで、登録が済むまで Web 画面と `/api` は開きません（[§5](#5-外からの-web-とパスキー)）。

`docker compose ps` の STATUS が `healthy` になれば準備完了です（healthcheck は `/healthz` で DB に `SELECT 1` まで流します）。

## 2. `.env`（環境変数）の項目

`.env` の値は `/data/synapstor.config.json` の値より優先します。空のまま（`KEY=`）の項目は未設定として扱います。
値が誤っていると、どの項目をどう直せばよいかを日本語で表示して起動を止めます。

| 項目 | 既定 | 意味 |
| --- | --- | --- |
| `SYNAPSTOR_HUMAN_NAME` | （必須） | Web にログインする人の名前（`human:<名前>`） |
| `SYNAPSTOR_BIND` | `127.0.0.1` | ポートを公開するホスト側のアドレス（compose だけが使う） |
| `SYNAPSTOR_PORT` | `7777` | 待ち受けるポート。ホスト側・コンテナ側とも同じ番号 |
| `SYNAPSTOR_PUBLIC_URL` | なし | 利用者と Claude から届く https の URL。ログイン URL と OAuth の発行者に使い、ホスト名は自動で許可ホストに入る |
| `SYNAPSTOR_ALLOWED_HOSTS` | なし | Host ヘッダとして追加で受け付けるホスト名（カンマ区切り） |
| `SYNAPSTOR_TRUST_PROXY` | なし | `X-Forwarded-For` を信じてよいプロキシの IP（カンマ区切り。範囲指定は受けない）。空なら `X-Forwarded-*` を一切読まない |
| `SYNAPSTOR_ALLOW_INSECURE_HTTP` | `off` | 127.0.0.1 以外で http のまま待ち受ける（VPN の内側・インターネットから切り離したネットワークだけ）。on なら `SYNAPSTOR_PUBLIC_URL` に http の LAN の URL も書ける（構成 D） |
| `SYNAPSTOR_EXPOSE` | `all` | 外（`SYNAPSTOR_PUBLIC_URL` 経由）に何を見せるか。`all` は Web 画面と `/api` も（パスキーが 1 つ以上あるときだけ）、`connector` は `/mcp`・OAuth・接続の確認画面だけ（[§5](#5-外からの-web-とパスキー)） |
| `SYNAPSTOR_OAUTH_ENABLED` | 空 | Claude のカスタムコネクタ用の OAuth（[claude-connector.md](claude-connector.md)）。空なら `SYNAPSTOR_PUBLIC_URL` があるときに有効 |
| `SYNAPSTOR_OAUTH_REDIRECT_HOSTS` | `claude.ai,claude.com,oauth-redirect.googleusercontent.com,oauth-redirect-sandbox.googleusercontent.com,oauth-redirect-test.googleusercontent.com,vertexaisearch.cloud.google.com` | 認可後に戻してよい https のホスト名（カンマ区切り） |
| `SYNAPSTOR_OAUTH_ALLOW_LOOPBACK` | `on` | `http://localhost:<任意のポート>` への戻り（Claude Code）を受ける |
| `SYNAPSTOR_OAUTH_ACCESS_TOKEN_TTL_SEC` / `..._REFRESH_TOKEN_TTL_SEC` | 既定値 | OAuth のトークンの有効期間（秒） |
| `SYNAPSTOR_SESSION_MAX_AGE_DAYS` | `30` | Web のログインの最長の寿命（日、ログインした時から数え、使っても延びない）。盗まれた Cookie を使える期間の上限。`0` で上限なし（使うたびに 30 日ずつ延びる以前の動き）。ほかの端末のログインは設定画面の「ほかの端末をログアウト」で今すぐ終えられる |
| `SYNAPSTOR_TLS_CERT` / `SYNAPSTOR_TLS_KEY` | なし | serve 自身で TLS を終端する（コンテナの中のパス、例 `/tls/server.crt`） |
| `SYNAPSTOR_TLS_CLIENT_CA` | なし | 設定するとクライアント証明書を必須にする（mTLS） |
| `SYNAPSTOR_TLS_CLIENT_CN` | なし | 通すクライアント証明書の CN（カンマ区切り）。CA が人にも証明書を配っているとき（構成 C）に、プロキシの証明書だけを通す |
| `SYNAPSTOR_TLS_DIR` | `./tls` | 証明書を置くホストのディレクトリ。`/tls` に読み取り専用で入る（compose だけが使う） |
| `SYNAPSTOR_MIRROR` | `on` | ミラー（`/data/mirror/<path>.md`）の書き出し |
| `SYNAPSTOR_PROJECT_AUTO_CREATE` | `off` | `report_status` の `project`（git の remote）がどの project の `repos` にも当たらないとき、project を自動で作る。`off` なら作らずに候補を返す（[agents.md](agents.md)） |
| `SYNAPSTOR_MANUAL_SYNC` | `off` | 起動時に製品マニュアル（KB の `/manual/synapstor/`：使い方・記法・活用方法の取り決め）を同梱の版に合わせる。違うところだけ書き、人が直したノード・保管や引退にしたものには触らない。手で合わせるなら `synapstor manual sync`（decisions §44） |
| `SYNAPSTOR_LINK_CARDS` | `on` | リンクカード（本文で URL だけの段落に題名・説明を出す）のため、書き込みの後にサーバーがリンク先を読みに行く。LAN 宛て（プライベート IP・`.local` など）・IP 直書き・80/443 以外へは行かず、IPv4 だけ。投稿の写真・OGP 画像も取って `<dbdir>/link-card-images/` に（検査・Exif 除去済み、合計 512MB まで）、X の動画は `<dbdir>/link-card-videos/` に（1 本 25MB・合計 1GB まで）置く。どちらもミラー・backup には入らないが取り直せる。リンク先と画像・動画のホストには自宅の IP が見える。YouTube は ▶ を押すと youtube-nocookie.com の埋め込みで再生する（CSP の frame-src に足す。`off` なら足さない）。`off` ならドメインだけのカード（decisions §48） |
| `SYNAPSTOR_RULES_REF` | （なし） | チームの規約への入口にするノードの path（例 `/ops/agent-protocol`）。書くと MCP の `instructions` の末尾近くと onboard プロンプトに `Team rules: fetch_node <path> max_chars=1800 (start card first).` の 1 行が足され、小型モデルでも規約にたどり着ける。空なら何も足さず従来と同じ。先頭が `/` で、空白・制御文字・`..` を含まない 64 字以内。不正な値は警告して無視する（起動は止めない）。`instructions` は 1,200 字の上限があるので、足して超えるときは `describe_schema` の行など補足の文を削って収める（decisions §49）。このノードの `<!-- brief:start -->`〜`<!-- brief:end -->` は、`report_status` の開始の応答（ブリーフィング）にも載る（decisions §51） |
| `SYNAPSTOR_MCP_TEXT_ONLY` | `false` | `true` にすると、MCP のツールの成功した結果から `structuredContent`（JSON の写し）を省き、`content` の text だけを返す。`structuredContent` があるとそちらをモデルに見せるクライアント（Claude Code など）では、短く組んだ text の代わりにノードのメタ一式が毎回載るため、読むたびのトークンが減る。text だけで次の操作に進める作りなので手順は欠けない。失敗の結果は今のまま。`structuredContent` を機械で読むスクリプト・連携があるなら `false` のまま（decisions §53）。接続ごとにはヘッダー `X-Synapstor-Text-Only: 1`（または `0`）で上書きできる（stdio の中継は `synapstor mcp --text-only on\|off`、decisions §54） |
| `SYNAPSTOR_LINK_CARDS_DENY_HOSTS` | （空） | リンクカードで読みに行かないホスト名（カンマ区切り、サブドメインも）。公開 URL のホストは自動で入る。VPS・自宅の DDNS 名などを並べる |
| `SYNAPSTOR_FILE_MAX_MB` | `50` | 添付ファイル 1 つの上限（MB）の既定。Web の設定で決めた値があればそちらが効く。プロキシの `client_max_body_size` も合わせる（[§12](#12-添付ファイル)） |
| `SYNAPSTOR_FILES_QUOTA_MB` | `2048` | 添付ファイルの合計の上限（MB。同じ中身は 1 回だけ数える） |
| `SYNAPSTOR_FILES_MIN_FREE_MB` | `1024` | `/data` の空きがこれを切ったら添付を受けない（MB） |
| `SYNAPSTOR_FILES_ALLOW_DOWNLOADS` | `on` | 画像・動画・音声・PDF 以外（zip・Office・HTML など）をダウンロード専用で受ける |
| `SYNAPSTOR_LOG_LEVEL` | `info` | `debug` で要求ごとに 1 行（クエリ文字列は出さない） |
| `SYNAPSTOR_DOWNLOAD_PASSWORD` | なし | ソース一式のダウンロード（`/download`）のパスワード（12 文字以上）。空なら `/download` は 404（[§11](#11-ソース一式のダウンロード)） |
| `SYNAPSTOR_DOWNLOAD_REF` | 空 | 配るブランチかタグ。空なら `main`（ローカルと `origin/main` のうち新しいほう）。既定のブランチが `master` なら `master` と書く |
| `SYNAPSTOR_EMBED_URL` / `SYNAPSTOR_EMBED_MODEL` | なし | 内容の近さを言葉の意味で測る埋め込み API（OpenAI 互換 `/v1/embeddings`）。空なら外へ何も送らず、文字の重なりだけで測る（Ollama の導入と推奨スペックは [similarity.md](similarity.md#言葉の意味で測るollama--bge-m3)） |
| `SYNAPSTOR_EMBED_API_KEY` | なし | 埋め込み API のキー（要るときだけ） |
| `SYNAPSTOR_EMBED_ALLOW_REMOTE` | `off` | 公開のホストへ本文を送ってよいという同意。on でも送るのは active で protected でないノードだけ |
| `SYNAPSTOR_EMBED_EXCLUDE_PATHS` / `..._EXCLUDE_TAGS` | なし / `sec:private` | 埋め込み API に送らないパス（前方一致）とタグ |
| `SYNAPSTOR_EMBED_MAX_CHARS` | `4000` | 1 件で送る文字数の上限 |
| `SYNAPSTOR_EMBED_DOC_PREFIX` / `..._QUERY_PREFIX` | なし | モデルが求める接頭辞（multilingual-e5 なら `passage:` / `query:`） |
| `SYNAPSTOR_FORGES_FILE` | なし | フォージ（GitHub・GitLab・Forgejo）の設定ファイルのパス（例 `/secrets/forges.json`）。repos に入れたリポジトリの PR と CI を読み取り専用で読み、`/repos` に出す。トークンはこのファイルにだけ書く（[forges.md](forges.md)） |
| `SYNAPSTOR_FORGE_POLL_MINUTES` | `10` | フォージを読みに行く間隔（分、2〜1440） |
| `SYNAPSTOR_SECRETS_DIR` | `./secrets` | フォージの設定ファイルを置くホストのディレクトリ。`/secrets` に読み取り専用で入る（compose だけが使う） |
| `TZ` | UTC | 時刻帯（例 `Asia/Tokyo`）。エージェントがテンプレートから作るときの `{{date}}` などに使う（[テンプレートと移動](../manual/templates.md)） |
| `SYNAPSTOR_SOURCE_GIT_DIR` | `./.git` | ダウンロードが読むホストの `.git`。`/src.git` に読み取り専用で入る（compose だけが使う） |
| `SYNAPSTOR_DATA_DIR` | 名前付きボリューム | `./data` のようにするとホストのディレクトリに置く（compose だけが使う） |
| `SYNAPSTOR_VERSION` | `dev` | イメージの版の名前。更新前のバックアップの名前に使う（compose だけが使う） |
| `SYNAPSTOR_HOST` | — | 待ち受けアドレス。コンテナの中では compose が 0.0.0.0 に固定するので書かない（コンテナの外で `synapstor serve` を動かすときだけ。既定 127.0.0.1） |
| `SYNAPSTOR_PUBLISHED_HOST` | `SYNAPSTOR_BIND` | compose が serve に渡す「ホスト側で公開しているアドレス」。コンテナの中は常に 0.0.0.0 で待ち受けるので、起動時の安全確認（平文で外に出していないか）はこの値で判断する。ふつうは書かない |

`.env` には秘密の中身（証明書・鍵）を書かず、ファイルのパスだけを書きます。`.env` は git に入れません（`.gitignore` 済み）。

## 3. トークンと CLI

コンテナの中で `synapstor` コマンドが使えます（設定は `SYNAPSTOR_CONFIG=/data/synapstor.config.json` で見つかります）。

```bash
# エージェントごとにトークンを発行する（作者がトークンで決まるので使い回さない）
docker compose exec synapstor synapstor token create --actor agent:claude-code
docker compose exec synapstor synapstor token list
docker compose exec synapstor synapstor token revoke <id>

# 新しい 1 回限りのログイン URL（起動時の URL が切れた、パスキーを無くした。外から開くとパスキーの登録だけができる）
docker compose exec synapstor synapstor login-url

# 別のサーバー・PC をつなぐコード（その端末で `synapstor connect <URL> --code ...` を実行。画面の「端末をつなぐ」と同じ）
docker compose exec synapstor synapstor connect-code --host vps-1

# 既存の Markdown を取り込む（ホストのフォルダを一時的にマウントして）
docker compose run --rm -v "$PWD/docs:/import:ro" --entrypoint synapstor synapstor import /import --kind spec
```

`synapstor init` を手で流す必要はありません（初回起動で済んでいます）。ほかの端末でも init せず、`synapstor connect` でこの Synapstor につなぎます（[agents.md](agents.md) の「複数のサーバー・PC をつなぐ」）。

`docker compose exec ... login-url` には、手元のシェルでトークンを入れる必要はありません（下のファイルを読みます）。
手元で入れた `SYNAPSTOR_TOKEN` はそのままではコンテナに渡らず、渡すには `-e SYNAPSTOR_TOKEN` を付けます。
PowerShell で入れるときは `$env:SYNAPSTOR_TOKEN = "<トークン>"` です（`VAR=値 コマンド` の書きかたは使えません）。

**人のトークンの置き場（トレードオフ）**: 初回起動の `init` は、人のトークンをログに出さず `/data/.human-token`（0600、UID 10001 だけが読める）に書きます。
`login-url` は `SYNAPSTOR_TOKEN` が無ければこのファイルを読むので、`docker compose exec` できる人はそのままログイン URL を出せます。

- 利点: トークンが `docker logs` やログ収集基盤に残りません。
- 欠点: Docker を操作できる人（`docker` グループ = 実質 root）とボリュームのバックアップを読める人は、人のトークンを読めます。もともと DB と同じ場所なので守る範囲は変わりませんが、気になるなら `token create --actor human:<名前>` で控えたうえで `.human-token` を消し、`SYNAPSTOR_TOKEN=<トークン> docker compose exec -e SYNAPSTOR_TOKEN synapstor synapstor login-url` で使ってください。

## 4. ネットワーク

既定では `127.0.0.1:7777` にだけ公開します。ほかの端末から使うときは、TLS を終端するリバースプロキシの後ろに置きます。
**ポートを直接インターネットへ出さないでください。** 構成は 2 つから選びます。

| 構成 | プロキシと Synapstor の間 | 必要なもの |
| --- | --- | --- |
| A. 同じホスト・同じ私設 LAN | 平文 HTTP | `SYNAPSTOR_BIND` を私設アドレスに |
| B. プロキシが別拠点（VPS など） | インターネット | serve の TLS + クライアント証明書（mTLS）、ルーターとファイアウォールで VPS の IP だけ許可 |

### Docker の公開ポートとファイアウォール

Docker が公開したポートは iptables の DOCKER チェインで先に転送されるため、**ufw / firewalld のルールを素通りします**。
絞るときは `DOCKER-USER` チェインに書きます（例: `eth0` から入る 7777 番を、プロキシの IP `203.0.113.10` 以外から落とす）。

```bash
sudo iptables -I DOCKER-USER -i eth0 -p tcp -m conntrack --ctorigdstport 7777 ! -s 203.0.113.10 -j DROP
```

再起動後も残すには `iptables-persistent` などで保存してください。`SYNAPSTOR_BIND` をそのインターフェースのアドレスにしておくと、ほかの経路からは最初から届きません。

### 共通の設定

```dotenv
SYNAPSTOR_PUBLIC_URL=https://kb.example.com
SYNAPSTOR_TRUST_PROXY=<プロキシの IP>
```

- `SYNAPSTOR_PUBLIC_URL` のホスト名は自動で許可ホストに入ります。プロキシは `Host` をそのまま（`$host`）渡してください。
- `SYNAPSTOR_TRUST_PROXY` は Synapstor から見たプロキシの送信元 IP です。構成 A なら私設 LAN のアドレス、構成 B なら **VPS のグローバル IP** です。

### 構成 A: 同じ LAN（平文の上流）

`.env`:

```dotenv
SYNAPSTOR_BIND=192.168.1.20      # プロキシから届くこのホストの私設アドレス
SYNAPSTOR_TRUST_PROXY=192.168.1.10
```

**nginx**（TLS は Let's Encrypt などで取得済みとする）:

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name kb.example.com;
    ssl_certificate     /etc/letsencrypt/live/kb.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/kb.example.com/privkey.pem;
    add_header Strict-Transport-Security "max-age=31536000" always;

    client_max_body_size 5m;          # serve の本文上限（4MB）より少し大きく

    location / {
        proxy_pass http://192.168.1.20:7777;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        # 付け足し（$proxy_add_x_forwarded_for）ではなく上書きする。クライアントが偽の値を送っても残らないように
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }

    # SSE（画面の更新通知）: 溜めずにすぐ流し、長くつなぎっぱなしにする
    location /api/events {
        proxy_pass http://192.168.1.20:7777;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Connection "";
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
    }

    # MCP: 要求の本文を溜めずに渡す
    location /mcp {
        proxy_pass http://192.168.1.20:7777;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_request_buffering off;
        proxy_read_timeout 5m;
    }
}
```

**Caddy**（証明書は自動取得）:

```caddyfile
kb.example.com {
    header Strict-Transport-Security "max-age=31536000"
    request_body {
        max_size 5MB
    }
    reverse_proxy 192.168.1.20:7777 {
        # Caddy は trusted_proxies を設定しない限り、受け取った X-Forwarded-For を捨てて
        # 接続元の IP で上書きする（付け足さない）
        # SSE をすぐ流す
        flush_interval -1
        transport http {
            read_timeout 1h
        }
    }
}
```

### 構成 B: プロキシが別拠点のとき

プロキシ（VPS）と Synapstor（自宅など）の間がインターネットを渡るので、**上流を平文の HTTP にしてはいけません**（Bearer トークン・Cookie・OAuth のコードが経路上で読めます）。
serve 自身で TLS を終端し、さらにクライアント証明書（mTLS）を必須にして、プロキシ以外は TLS の先へ進めないようにします。

#### 私設 CA と証明書を作る

ホストで次を流します（鍵は手元から出さない。CA の鍵 `ca.key` は作ったらオフラインの場所へ移す）。

> **名前と到達範囲について。** TLS の握手はクライアント証明書の検査（403）より前に起きるので、ポートに届く相手には誰にでもサーバー証明書の名前が見えます。
> インターネットを走査するサービスは証明書の名前を索引するため、下の例の `synapstor.internal` や CA 名をそのまま使うと「Synapstor が動いている IP」として見つけられます。
> 自分の証明書では推測されにくい名前（例: `kb-7f3a9c.internal`）にし、プロキシの `proxy_ssl_name` も合わせてください。
> そのうえで、プロキシ以外の回線から `openssl s_client -connect <自宅の IP>:<SYNAPSTOR_PORT>` が**つながらない**ことを確かめてください（ルーターと `DOCKER-USER` で送信元をプロキシの IP に絞れていれば、握手まで進みません）。

```bash
mkdir -p tls && cd tls
# 1. 私設 CA（10 年）
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
  -subj "/CN=synapstor-private-ca" -keyout ca.key -out ca.crt

# 2. Synapstor のサーバー証明書。名前はプロキシが proxy_ssl_name で名乗るもの（DNS に無くてよい）
printf 'subjectAltName=DNS:synapstor.internal\nextendedKeyUsage=serverAuth\n' > server.ext
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -subj "/CN=synapstor.internal" -keyout server.key -out server.csr
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 \
  -extfile server.ext -out server.crt

# 3. プロキシのクライアント証明書
printf 'extendedKeyUsage=clientAuth\n' > client.ext
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -subj "/CN=synapstor-proxy" -keyout proxy.key -out proxy.csr
openssl x509 -req -in proxy.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 \
  -extfile client.ext -out proxy.crt

# コンテナ（UID 10001）に読ませるもの: server.crt / server.key / ca.crt
sudo chown 10001:10001 server.crt server.key ca.crt
sudo chmod 0400 server.key
```

`proxy.crt`・`proxy.key`・`ca.crt` を VPS へ安全に（scp など）運び、`ca.key`・`proxy.key` は Synapstor のホストから消します。
ここではサーバー証明書とクライアント証明書を同じ CA で署名しています。分けたい場合は CA を 2 つ作り、`SYNAPSTOR_TLS_CLIENT_CA` にクライアント用の CA を指定してください。

#### Synapstor 側（`.env`）

```dotenv
SYNAPSTOR_BIND=0.0.0.0           # ルーターから転送されるので全インターフェース。下の DOCKER-USER とルーターで絞る
SYNAPSTOR_PORT=7777
SYNAPSTOR_PUBLIC_URL=https://kb.example.com
SYNAPSTOR_TLS_DIR=./tls
SYNAPSTOR_TLS_CERT=/tls/server.crt
SYNAPSTOR_TLS_KEY=/tls/server.key
SYNAPSTOR_TLS_CLIENT_CA=/tls/ca.crt
SYNAPSTOR_TRUST_PROXY=203.0.113.10   # VPS のグローバル IP
```

起動ログに `TLS: 有効（クライアント証明書を必須にしています）` と出ます。
クライアント証明書の無い要求には 403 を返します（例外はコンテナの中からの要求だけで、healthcheck と `docker compose exec ... login-url` のため。それでも `/api`・`/mcp` にはトークンが要ります）。
`SYNAPSTOR_TRUST_PROXY` は、検証済みのクライアント証明書でつないできた VPS のグローバル IP にします。

#### 自宅のルーター・ファイアウォール

- ルーターのポート転送は **Synapstor のポート（7777）だけ** を Synapstor のホストへ向けます。ほかのポートは開けません。
- 転送元をルーター側で VPS の IP に絞れるならそうし、できなければホストの `DOCKER-USER` で絞ります（上の iptables の例）。
- VPS の IP が変わったら両方を直します。

#### nginx（VPS）

```nginx
upstream synapstor {
    server home.example.net:7777;    # 自宅のグローバル IP か DDNS 名
    keepalive 8;
}

server {
    listen 443 ssl;
    http2 on;
    server_name kb.example.com;
    ssl_certificate     /etc/letsencrypt/live/kb.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/kb.example.com/privkey.pem;
    add_header Strict-Transport-Security "max-age=31536000" always;
    client_max_body_size 5m;

    # 上流（Synapstor）の TLS: サーバー証明書を私設 CA で検証し、クライアント証明書を出す
    proxy_ssl_verify on;
    proxy_ssl_trusted_certificate /etc/nginx/synapstor/ca.crt;
    proxy_ssl_certificate         /etc/nginx/synapstor/proxy.crt;
    proxy_ssl_certificate_key     /etc/nginx/synapstor/proxy.key;
    proxy_ssl_name synapstor.internal;   # サーバー証明書の subjectAltName と合わせる
    proxy_ssl_server_name on;
    proxy_ssl_protocols TLSv1.2 TLSv1.3;
    proxy_ssl_session_reuse on;

    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;      # 上書き（付け足さない）
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;

    location / {
        proxy_pass https://synapstor;
    }
    location /api/events {
        proxy_pass https://synapstor;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
    }
    location /mcp {
        proxy_pass https://synapstor;
        proxy_request_buffering off;
        proxy_read_timeout 5m;
    }
}
```

（`proxy_set_header` は `location` に 1 つでも書くと親の分が引き継がれなくなるので、`location` の中では書かないでください。）

#### Caddy（VPS）

```caddyfile
kb.example.com {
    header Strict-Transport-Security "max-age=31536000"
    request_body {
        max_size 5MB
    }
    reverse_proxy https://home.example.net:7777 {
        header_up Host {host}
        flush_interval -1
        transport http {
            tls_server_name synapstor.internal
            tls_trust_pool file /etc/caddy/synapstor/ca.crt
            tls_client_auth /etc/caddy/synapstor/proxy.crt /etc/caddy/synapstor/proxy.key
            read_timeout 1h
        }
    }
}
```

`tls_trust_pool` は Caddy 2.8 以降の書きかたです。古い版では `tls_trusted_ca_certs /etc/caddy/synapstor/ca.crt` を使ってください。

#### 疎通の確かめかた（VPS から）

```bash
curl --cacert ca.crt --cert proxy.crt --key proxy.key \
  --resolve synapstor.internal:7777:<自宅の IP> https://synapstor.internal:7777/healthz   # → ok
curl --cacert ca.crt --resolve synapstor.internal:7777:<自宅の IP> https://synapstor.internal:7777/healthz
# → client certificate required（403）
```

#### WireGuard を使う場合

VPS と自宅の間に WireGuard を張れるなら、構成 A（私設アドレスへ平文 HTTP、`SYNAPSTOR_BIND` を WireGuard のアドレスに）にできます。
ルーターでポートを開けずに済む代わりに、トンネルの運用が増えます。どちらを選ぶかは運用する人の判断で、ここでは mTLS を標準にしています。

### 構成 C: 人のクライアント証明書も出す CA の下でプロキシをつなぐ

プロキシ（VPS）が自前の CA を持ち、**人のスマホ・PC に配るクライアント証明書と、プロキシが上流へ出す証明書を同じ CA で発行する**場合の手順です。
構成 B との違いは、Synapstor 側で「その CA の証明書なら何でも通す」と人の証明書でも直接つながってしまうため、プロキシの証明書だけを CN で絞る点です。

| 区間 | 守りかた | 証明書 |
| --- | --- | --- |
| スマホ・PC → プロキシ | 公開証明書（certbot など）。Web はプロキシの mTLS（人のクライアント証明書）とパスキーの二重 | プロキシが管理 |
| Claude などのコネクタ → プロキシ（`/mcp` など） | クライアント証明書を出せないので、プロキシの mTLS の対象から外して OAuth で守る | 同上 |
| プロキシ → Synapstor | 上流 mTLS。プロキシは自分用のクライアント証明書を出し、Synapstor のサーバー証明書を検証する | Synapstor のサーバー証明書・プロキシの CA |

Synapstor のサーバー証明書と秘密鍵は、**この最後の区間を暗号化し、プロキシに本物の Synapstor だと示すためだけ**に使います。公開側の証明書とは別物です。

プロキシ側で用意するもの:

1. プロキシが上流へ出すクライアント証明書（拡張鍵用途に clientAuth を含める）。CN（例: `proxy-kb.example.com`）を控える。
2. Synapstor のサーバー証明書。subjectAltName に `synapstor.internal` を入れ、証明書・秘密鍵・CA 証明書の 3 つを保存する。
3. 上流の接続先を `https://<自宅のグローバル IP>:<SYNAPSTOR_PORT>`、検証名を `synapstor.internal` にし、上流の証明書の検証を有効にする（nginx なら構成 B の `proxy_ssl_*` と同じ）。
4. プロキシの mTLS から `/mcp`・`/oauth/`・`/.well-known/` の 3 つのパスを外す。コネクタはクライアント証明書を出せないためです。

自宅側（Synapstor）:

```bash
mkdir -p tls
# 手順 2 で保存した 3 つを置く（名前は合わせる）
mv synapstor.internal.crt tls/server.crt
mv synapstor.internal.key tls/server.key
mv proxy-ca.crt           tls/ca.crt
sudo chown 10001 tls/server.key && chmod 600 tls/server.key
```

`.env`:

```dotenv
SYNAPSTOR_BIND=0.0.0.0
SYNAPSTOR_PORT=7777
SYNAPSTOR_PUBLIC_URL=https://kb.example.com
SYNAPSTOR_TLS_DIR=./tls
SYNAPSTOR_TLS_CERT=/tls/server.crt
SYNAPSTOR_TLS_KEY=/tls/server.key
SYNAPSTOR_TLS_CLIENT_CA=/tls/ca.crt
# 手順 1 の CN。同じ CA が人のクライアント証明書も出すので、プロキシの証明書だけを通す
SYNAPSTOR_TLS_CLIENT_CN=proxy-kb.example.com
SYNAPSTOR_TRUST_PROXY=<VPS のグローバル IP>
```

ルーターは `SYNAPSTOR_PORT` だけを転送し、ファイアウォール（DOCKER-USER）で VPS の IP だけを通します（上の「Docker の公開ポートとファイアウォール」）。

注意:

- プロキシ側で証明書を失効させても、Synapstor は CRL を読みません。漏れたときは新しく発行し、`SYNAPSTOR_TLS_CLIENT_CN` を新しい CN に変えて再起動します。
- 証明書の期限が切れる前に出し直します。Synapstor から期限の通知はまだありません。

### 構成 D: 手元・閉じたネットワークで http のまま使う

インターネットに出さない環境（自分の PC だけ、外とつながっていない LAN・検証環境）では、TLS なしの http で動かせます。

**自分の PC だけ**なら、何も設定しなくてかまいません（既定で `127.0.0.1` にだけ公開されます）。ログに出るログイン URL を開きます。

**LAN のほかの端末からも開く**なら、`.env` に次を書きます。

```dotenv
SYNAPSTOR_BIND=0.0.0.0
SYNAPSTOR_PORT=7777
SYNAPSTOR_ALLOW_INSECURE_HTTP=on
# ブラウザで開く URL（LAN の IP かホスト名）。ログイン URL がこの形で出る
SYNAPSTOR_PUBLIC_URL=http://192.168.1.10:7777
```

http の公開 URL では次のようになります。

- **ログインはログイン URL だけです。** `docker compose exec synapstor synapstor login-url` の URL を、使う端末で開きます（1 回限り、10 分）。セッションは 30 日続きます。`--qr` を付けると端末に QR コードも出るので、スマホのカメラで読めます。ログイン済みの PC があれば「設定 → パスキー」の「スマホでログイン」でも QR を出せます（http なのでパスキーは登録されず、ログインだけです）。
- **パスキーは使えません。** ブラウザは https か `localhost` でしかパスキーを使わせないためです。外への公開の関所（§5）も掛かりません。
- **Claude の OAuth（カスタムコネクタ）は使えません。** claude.ai と MCP の認可が https を求めるためです。エージェントは `synapstor token create --actor agent:<名前>` のトークンで `/mcp` に接続します。
- Cookie にもトークンにも暗号はかかりません。同じネットワークの誰でも盗み見られる前提で、信頼できるネットワークだけで使ってください。インターネットにつながるネットワークでは構成 A〜C を使います。`SYNAPSTOR_TRUST_PROXY`（リバースプロキシ）と http の公開 URL は一緒に使えません（起動を止めます）。

## 5. 外からの Web とパスキー

`SYNAPSTOR_PUBLIC_URL` を設定すると、外（リバースプロキシ経由）からの人のログインは **パスキーだけ** になります。パスワードや TOTP はありません。
ログイン URL（チケット）は経路やブラウザの履歴に残りうるので、外から開いたときはパスキーの登録にしか使えません。

### 外とホストの見分けかた

serve は、つないできた相手がループバック（127.0.0.1 / ::1）で、`X-Forwarded-*` も無く、`Host` もループバックの名前のときだけを「ホスト（ローカル）」とみなします。それ以外はすべて「外」です。

- Docker では、ホストのブラウザで `http://127.0.0.1:7777` を開いても、コンテナから見た相手は Docker のブリッジのアドレスなので **外** になります。Docker で動かすときは、ホストからも `SYNAPSTOR_PUBLIC_URL` で開いてパスキーを使ってください。
- `SYNAPSTOR_PUBLIC_URL` が無いとき（LAN や Tailscale の中だけで使うとき）は、ここに書いた閉じかたは働きません。これまでどおりログイン URL で入れます。

### 何が開いているか

| 外からの要求 | `SYNAPSTOR_EXPOSE=all`（既定） | `SYNAPSTOR_EXPOSE=connector` |
| --- | --- | --- |
| `/mcp`・`/oauth/*`・`/.well-known/*`・`/healthz` | 開く | 開く |
| パスキーでのログイン（`/api/auth/passkeys/login/*`） | 開く | 開く |
| ログイン URL（`/login?ticket=...`） | パスキーの登録だけができる | パスキーの登録だけができる |
| Web 画面と `/api/*` | パスキーが 1 つ以上あれば開く（パスキーでログイン） | 403 |

閉じているところは、日本語の 403 ページ（`/api` は JSON）で `login-url` の出しかたを案内します。
接続の確認画面（Claude のコネクタの許可）は、どちらの設定でも人のセッションが要ります。パスキーがまだ無いときは、確認画面にそう表示されます。

### 最初のパスキーを登録する

1. ホストで新しいログイン URL を出す。

   ```bash
   docker compose exec synapstor synapstor login-url --qr
   ```

2. 出た `https://kb.example.com/login?ticket=...` を、パスキーを作る端末（スマホ・PC）のブラウザで開く（10 分・1 回限り）。
   `--qr` を付けると URL の行の下に QR コードも出るので、サーバーの端末をスマホのカメラで読めば、そのままスマホで開けます。
   PC で開いたが PC では登録できない（指紋・顔の認証が無い）ときは、登録画面の「スマホで登録する」で QR コードを出し、スマホで続けられます（パスキーがまだ 1 つも無いときだけ）。
3. 「パスキーを登録」画面になるので、名前（例: iPhone）を付けて登録する。端末の指紋・顔・画面ロックの PIN などで確かめます。
4. 登録が済むと、そのまま Web 画面に入れます（`connector` のときは「登録しました」で終わり、Web 画面はホストからだけ）。

以後は、ログイン画面と接続の確認画面の「パスキーでログイン」で入ります。
**パスキーは 2 つ以上（例: スマホと PC、またはパスワードマネージャー）登録しておく** ことを勧めます。追加・名前の変更・取り消しは Web の「設定 → パスキー」でできます。
PC でログインしているなら「スマホで追加」を押すと QR コードが出ます。スマホのカメラで読み、スマホでパスキーを登録すると、一覧が 1 つ増えます。
QR コードは 10 分・1 回限りのログイン URL そのものです。人に見せたり、画面を撮って残したりしないでください。
外からは最後の 1 つを取り消せません（取り消すと外から入れなくなるため）。取り消したパスキーで入っていたセッションはその場で切れます。

### パスキーを無くしたとき（復旧）

ホストに入れる人なら、いつでも復旧できます。

1. `docker compose exec synapstor synapstor login-url --recover --qr` で新しいログイン URL（と QR コード）を出す。
2. 新しい端末でそれを開き（スマホならカメラで QR を読む）、パスキーを登録し直す。

復旧の URL で PC から入った登録画面からは、スマホ用の QR は出せません（漏れた復旧 URL 1 つから入口を増やせないように）。スマホで登録したいときは、`login-url --recover --qr` をもう一度実行してスマホで読んでください。

パスキーが 1 つでもあるあいだは、`--recover` の無いログイン URL（起動ログに出るものや、ふだんの `login-url`）を外から開いても 403 になります。
URL がログや履歴から漏れても、それだけでパスキーを足されないようにするためです。
ログイン済みの端末があるなら、「設定」から出したログイン URL でも別の端末を追加できます。
3. 「設定 → パスキー」で、無くした端末のパスキーを取り消す。

ホストに入れない状態でパスキーをすべて無くすと、外からは入れません。Docker の操作権限（`docker compose exec`）が最後の鍵です。

### Web は使わず、コネクタだけを外に出す

外からは Claude のコネクタだけを使い、Web 画面はホストからしか開かないなら、`.env` に次を書いて `docker compose up -d` し直します。

```bash
SYNAPSTOR_EXPOSE=connector
```

このときも、接続の確認画面で許可するためにパスキーは 1 つ要ります。上の手順でログイン URL から登録してください（登録だけができ、Web 画面には入りません）。

## 6. Claude・Gemini のカスタムコネクタ

Claude（claude.ai）や Gemini のカスタムコネクタは、公開された https の URL と OAuth で Synapstor の `/mcp` につなぎます。
上のどちらかの構成で `SYNAPSTOR_PUBLIC_URL` を https にすれば、OAuth は自動で有効になります（戻り先の既定は claude.ai / claude.com・Google の OAuth リダイレクトホストとループバック）。
クライアントには `${SYNAPSTOR_PUBLIC_URL}/mcp` を入れます。
接続を許可するには、先にパスキーを 1 つ登録しておいてください（[§5](#5-外からの-web-とパスキー)）。
手順は [claude-connector.md](claude-connector.md) にあります。

## 7. バックアップと復元

DB は `/data/.synapstor/synapstor.db`（WAL）です。ファイルを `cp` すると直近の書き込み（`-wal`）が欠けたり、書き込み中の壊れた複製になったりするので、`synapstor backup`（SQLite の `VACUUM INTO`）を使います。serve は止めなくてかまいません。

```bash
# 整合した複製を作り、そのまま integrity_check まで流す（ok と出れば良い）
docker compose exec synapstor synapstor backup /data/backups/$(date +%F).db
# 取り出す
docker compose cp synapstor:/data/backups/$(date +%F).db ./backups/
```

- **毎日**: 上を cron などで流し、取り出したファイルを暗号化して（`age` や `restic` など）別の場所へ置きます。中にはトークンのハッシュ・下書き・提案が入っています。`/data/backups` の古いものは消してください。
- **毎月**: 復元の練習をします。取り出したファイルを検査し、別のボリュームで起動してみます。

  ```bash
  docker compose run --rm --entrypoint synapstor -v "$PWD/backups:/restore:ro" synapstor backup --verify /restore/2026-10-29.db
  ```

- **復元**: `docker compose down` → ボリュームの `/data/.synapstor/synapstor.db` を複製で置き換え、同じ場所の `-wal` / `-shm` を消す → `docker compose up -d`。
- **添付ファイル**は DB とは別に `/data/.synapstor/files/` にあります（中身ごとに 1 ファイル、一度書いたら変わらない）。`synapstor backup` には入らないので、**先に** files を `rsync` / `restic` などで写し、**次に** `synapstor backup` を取ります（この順なら、DB が指す添付が複製に欠けません）。中身は変わらないので、2 回目からは差分だけで済みます。復元では DB と一緒に `files/` も戻します。
- 設定（`/data/synapstor.config.json`）とミラー（`/data/mirror`）はボリュームに入っています。ボリューム全体を残したいときは `docker run --rm -v synapstor_synapstor-data:/data:ro -v "$PWD:/out" busybox tar czf /out/synapstor-data.tgz -C /data .` で固めます（serve を止めてから）。

## 8. 更新

```bash
git pull
SYNAPSTOR_VERSION=$(git rev-parse --short HEAD) docker compose up -d --build
```

（`SYNAPSTOR_VERSION` は `.env` に書いてもかまいません。）

起動スクリプトは、未適用のマイグレーションがあれば **当てる前に** `/data/backups/pre-<版>.db` へ複製を取ってから当てます（同じ名前があれば時刻を付けた別名）。
マイグレーションは前へしか進まないので、戻すときはこの複製から復元してください。

## 9. コンテナの締めつけ

`compose.yaml` は次の状態で動かします。外す必要は通常ありません。

- root ではない固定のユーザー（UID / GID 10001）。データは 0700 / 0600 で作る
- ルートファイルシステムを読み取り専用（書けるのは `/data` と tmpfs の `/tmp` だけ）
- 全ケーパビリティを外し（`cap_drop: ALL`）、`no-new-privileges`
- メモリ 512MB・CPU 1・プロセス 256 まで、停止の猶予 30 秒、ログは 10MB × 5 で回す
- ベースイメージ（`node:24-bookworm-slim`）はダイジェストで固定

ホストのディレクトリ（`SYNAPSTOR_DATA_DIR=./data`）を使うときは、先に `mkdir data && sudo chown 10001:10001 data && sudo chmod 0700 data` してください。

## 10. ビルドについて

- SQLite ドライバは better-sqlite3 が第一です（bookworm 向けの配布バイナリがそのまま入る）。入らなかったときは Node 24 組み込みの `node:sqlite` に自動で落ちるので、どちらでも動きます。alpine（musl）にしていないのは、better-sqlite3 の配布バイナリが揃いにくく、ソースビルドに寄って不安定になるためです。
- apt に届かない環境では `docker compose build --build-arg BUILD_TOOLS=0` でビルドツール（python3 / make / g++）を省けます（配布バイナリが取れればそれで足ります）。
- TLS を検査する社内プロキシ越しにビルドするときは、その CA を BuildKit の secret で渡します（イメージには残りません）。

  ```bash
  docker build --secret id=extra_ca,src=/path/to/corp-ca.crt -t synapstor:dev .
  ```

## 11. ソース一式のダウンロード

vellum の `/download` と同じく、ブラウザで `<SYNAPSTOR_PUBLIC_URL>/download` を開いてパスワードを入れると、リポジトリのソース一式を ZIP で受け取れます。
ログイン（パスキー）とは別のパスワードなので、Synapstor を使わない人にもソースだけを渡せます。

```bash
# .env に書く（12 文字以上。ログインのパスキーとは関係ない）
SYNAPSTOR_DOWNLOAD_PASSWORD=$(openssl rand -base64 18)
```

`docker compose up -d` し直すと、起動ログに `ソースのダウンロード: https://.../download` と出ます。

- **配るもの**: 既定は `main` だけです（`refs/heads/main` と `refs/remotes/origin/main` のうち新しいほう。ローカルの `main` が origin より遅れているだけなら origin を、先に進んでいる・分かれているならローカルを配ります。`main` という名前のタグには惑わされません）。レビュー前の作業ブランチは、どれだけ新しくても配りません。ほかのブランチやタグを配るなら `SYNAPSTOR_DOWNLOAD_REF=release` のように書きます。**既定のブランチが `master` のリポジトリでは `SYNAPSTOR_DOWNLOAD_REF=master` が要ります**（書かないと配るものが決まらず、起動ログに警告が出て、画面は「ソースの置き場を読めません」になります）。ブランチ名・コミット・最終更新はパスワードの前には画面に出しません（ZIP のファイル名には入ります）。
- **中身**: `git archive` で作るので、コミット済みのファイルだけが入ります。`.env`・`tls/`・`data/` など手元にしか無いファイルは入りません。
- **どこを読むか**: compose はホストの `./.git` だけを `/src.git` に読み取り専用で渡します（作業ツリーは渡しません）。別の場所の clone を配るなら `SYNAPSTOR_SOURCE_GIT_DIR` に、その `.git` のパスを書きます。ホストで `git pull`（または `git fetch`）した時点の内容が配られます。`git fetch` だけで更新して HEAD が `main` から外れていても（特定のコミットを checkout する置きかた）、fetch 済みの `origin/main` が配られます。配られた版は ZIP の名前（`synapstor-main-<コミット>.zip`）と認証の記録（`download` の `main@<コミット>`）で確かめられます。コンテナ（UID 10001）が `.git` を読めることが前提です（ふつうの umask 022 で clone していれば読めます）。読めないときも Synapstor は起動し、起動ログに `SYNAPSTOR_DOWNLOAD_GIT_DIR（git のディレクトリ）を読めません: /src.git（EACCES）` と出て、`/download` だけが ZIP を配りません（`ls -ld .git` が `drwx------` なら `chmod 755 .git`）。
- **外から開けるか**: 他の画面と同じ関所に従います。外（プロキシ越し）から開けるのは `SYNAPSTOR_EXPOSE=all` でパスキーが登録済みのときだけです。ホストからはいつでも開けます。
- **守り**: パスワードは本文（POST）でだけ受け、URL のクエリでは受けません（アクセスログや履歴に残るため）。比較は timing-safe、試行は接続元 IP ごとに 10 分で 10 回まで。成功・失敗は認証の記録（`auth_events`）に `download` として残ります。
- コマンドで受け取るときは `curl -fOJ -X POST --data-urlencode 'password=<パスワード>' https://<公開 URL>/api/download-source`。


## 12. 添付ファイル

編集画面の「ファイルを添付」・ドラッグ＆ドロップ・貼り付けで、画像・動画・音声・PDF と、ダウンロード専用のファイル（zip・Office・HTML など）を本文に貼れます。エージェントは `synapstor attach <file>`（SYNAPSTOR_TOKEN か `synapstor connect` のトークン）か、MCP の `attach_file`（名前だけで呼ぶと、手元のファイルを送る `curl` の 1 行が返ります。CLI は要りません）で上げ、`fetch_attachment` で読みます。設計は decisions §22。

- **置き場**: `/data/.synapstor/files/`。上限は `SYNAPSTOR_FILE_MAX_MB`（1 ファイル、既定 50）・`SYNAPSTOR_FILES_QUOTA_MB`（合計、既定 2048）・`SYNAPSTOR_FILES_MIN_FREE_MB`（ディスクの空きの下限、既定 1024）。DB と同じボリュームなので、空きの下限は下げすぎないでください（埋まると SQLite の書き込みが止まります）。
- **上限を Web で変える**: チームのオーナーは、設定画面（`/settings`）の「アップロードの上限」で 1 ファイルの上限と、エージェントが MCP の `attach_file` で上げる大きさ（既定 1MB、20MB まで）を変えられます。再起動は要りません。ここで決めた値は `SYNAPSTOR_FILE_MAX_MB` より優先され、空欄で保存すると環境変数の値に戻ります。
- **リバースプロキシ**: 上げる入口 `/api/files`（Web と CLI）と `/oauth/upload`（MCP の `attach_file` が返す `curl`）だけ本文の上限を上げます。全体を上げると `/mcp` や `/api` の上限も緩みます。nginx なら:

  ```nginx
  location ~ ^/(api/files|oauth/upload)$ {
      client_max_body_size 50m;        # 1 ファイルの上限（Web の設定か SYNAPSTOR_FILE_MAX_MB）に合わせる
      proxy_request_buffering off;     # プロキシで全量を溜めずに流す
      proxy_read_timeout 300s;
      proxy_send_timeout 300s;
      proxy_pass https://synapstor-upstream;   # ほかの location と同じ上流（mTLS の設定も同じ）
  }
  ```

  MCP の上限を 3MB 以上に上げたときは、`/mcp` の `client_max_body_size` も「上限 × 1.4 + 1MB」以上にします（中身を base64 で送るため。10MB なら 15m）。MeshConsole を前に置いているなら、サイトの「最大ボディサイズ」（既定 50M）が両方に掛かります。

  インターネットを渡る上流 mTLS の構成では大きな動画は遅いので、1 ファイルの上限は小さめのままをおすすめします。
- **位置情報**: JPEG・PNG・WebP は上げるときに位置情報などを消します（JPEG の向きは残します）。それ以外（GIF・AVIF・動画・音声・PDF・ダウンロード専用のファイル）は上げたままの中身を保存するので、画面に注意が出ます。iPhone の HEIC は受け付けません（設定 → カメラ → フォーマット →「互換性優先」か、JPEG で書き出す）。
- **置き換え・外す**: 編集画面の「本文の添付」で、置き換え（新しいファイルを上げて本文の URL を書き換える）と、本文から外すができます。保存はふだんの「保存する」です。
- **消す**: 画面の「保管」は一覧から外すだけです。誤って上げたものを本当に消すときは、チームのオーナーが Web の「使われていない添付」（`/attachments`、木の下のリンク）から完全に消せます（どのノードの本文からも、承認待ちの提案からも指されていないものだけ。ファイル名の打ち込みと理由が要り、記録に残ります）。ホストでは:

  ```bash
  docker compose exec synapstor synapstor files unreferenced      # どのノードからも指されていない添付
  docker compose exec synapstor synapstor files purge <id>        # 元に戻せません
  ```

  消してもバックアップ・端末のキャッシュに残る複製は別に消してください。
