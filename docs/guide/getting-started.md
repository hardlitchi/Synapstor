# はじめかた

Synapstor を自分のプロジェクトに入れ、Claude Code・Gemini CLI・Antigravity からつなぎ、
スマホから状況を見るまでの手順です。クライアントごとの細かい設定（HTTP 直結、Codex CLI、MCP Inspector）は [agents.md](agents.md) にあります。

## 1. 入れる

Node.js 22.5 以上が必要です（推奨は Node 24）。

いまは npm に公開していないので、リポジトリから使います。

```bash
git clone <このリポジトリ> synapstor
cd synapstor
npm install            # npm 10 で失敗したら npx npm@11.21.2 install
npm run build
npm run build -w @synapstor/web   # Web 画面
(cd packages/cli && npm link)     # synapstor コマンドを PATH に入れる
```

`npm link` を使わない場合は、以降の `synapstor` を `node <clone 先>/packages/cli/dist/bin.js` に読み替えてください。

> `npx synapstor` は使わないでください。npm に公開するまで `synapstor` という名前は誰のものでもなく、
> npx は手もとに無いパッケージを npm から取ってきて実行するため、同名の別物にトークンを渡しかねません。

## 2. プロジェクトを初期化する（`synapstor init`）

Synapstor を動かす場所（1 か所）で実行します。サーバー・PC が複数あっても、Synapstor は 1 つだけ動かし、
ほかの端末は `synapstor connect` でそこへつなぎます（[agents.md](agents.md) の「複数のサーバー・PC をつなぐ」）。
端末やプロジェクトごとに init すると、そのたびに別の DB ができます。手元の 1 台だけで使うなら、知識を置きたいプロジェクトのディレクトリで構いません。

```bash
cd ~/work/my-project
synapstor init --name synaps
```

作られるもの:

| もの | 中身 |
| --- | --- |
| `synapstor.config.json` | DB の場所、待ち受け（`127.0.0.1:7777`）、ミラーの出力先、Web の名前（`human:synaps`）、プラグイン |
| `.synapstor/synapstor.db` | SQLite の DB。マイグレーションも当たる。`.gitignore` があれば `.synapstor/` を足す |
| `AGENTS.md` | エージェント向けの使いかた（既にあれば Synapstor の節だけを足す） |
| `CLAUDE.md` / `GEMINI.md` | あれば、AGENTS.md を読み込む 1 行（`@AGENTS.md`）を足す |

最後に **人のトークン** が 1 回だけ表示されます。DB にはハッシュしか残らないので、なくしたら
`synapstor token create --actor human:synaps` で作り直してください。

設定ファイルの例:

```json
{
  "humanName": "synaps",
  "db": ".synapstor/synapstor.db",
  "server": { "host": "127.0.0.1", "port": 7777, "allowedHosts": [] },
  "mirror": { "enabled": true, "dir": "mirror", "includeDrafts": true },
  "plugins": []
}
```

## 3. 起動する（`synapstor serve`）

```bash
synapstor serve
```

```
Synapstor: http://127.0.0.1:7777 で待ち受けています（/api, /mcp, Web）
ブラウザでログイン（1 回限り、10:42:00 まで有効）:
  http://127.0.0.1:7777/login?ticket=...
```

- 表示された **ログイン URL** をブラウザで開くと、Web 画面にログインします（HttpOnly の Cookie が付きます）。
  URL は 1 回しか使えず、10 分で切れます。ログインしていない状態で Web を開くと、この手順の案内が出ます。
- URL が切れたら、serve を止めずに新しい URL を出せます（人のトークンが要ります。エージェントのトークンでは出せません）。

  ```bash
  SYNAPSTOR_TOKEN=syn_xxxxxxxx synapstor login-url
  ```

  Windows の PowerShell では書きかたが違います（`set SYNAPSTOR_TOKEN=...` や `$SYNAPSTOR_TOKEN = ...` は
  エラーにならずに環境変数にならないので、「SYNAPSTOR_TOKEN に人のトークンを入れてください」が出続けます）。
  値はそのウィンドウの中だけで有効です。

  ```powershell
  $env:SYNAPSTOR_TOKEN = "syn_xxxxxxxx"
  synapstor login-url
  ```

- `publicUrl`（`SYNAPSTOR_PUBLIC_URL`）を設定してリバースプロキシ経由で外から使うときは、外からの人のログインは
  **パスキーだけ** です。ログイン URL を外から開くと「パスキーを登録」画面になり、登録するまでほかの画面は開きません。
  以後はログイン画面の「パスキーでログイン」で入り、パスキーは Web の「設定 → パスキー」で追加・取り消しできます。
  最初のパスキーは、ホストで `login-url --qr` を実行すると URL と一緒に QR コードが端末に出るので、スマホのカメラで読んでスマホに登録できます。
  PC で登録画面を開いたときも「スマホで登録する」で QR を出せ、ログイン後は「設定 → パスキー」の「スマホで追加」で 2 つ目を足せます。
  パスキーを無くしたら、ホストで `login-url --recover`（スマホなら `--qr` も）を出して登録し直します。外に何を見せるか（`SYNAPSTOR_EXPOSE`）と
  外・ホストの見分けかたは [docker.md §5](docker.md#5-外からの-web-とパスキー) にあります。

- serve は DB の唯一の書き手です。エージェントの書き込みも Web の書き込みもここを通ります。
- 書き込みのたびに `mirror/<path>.md` へ書き出します（DB → ファイルの一方向。ミラーを手で直しても取り込みません）。
  `--no-mirror` で止められます。全量を書き直すときは `synapstor export --full`。

## 4. エージェントをつなぐ

Web 画面の **「エージェントをつなぐ」（`/connect`。設定の画面からも開ける）** に、Claude・Claude Code・Gemini CLI・
Antigravity・VS Code（GitHub Copilot）・GitHub Copilot CLI・Cursor・Codex の登録の手順を、このサーバーの URL を埋めて出しています。
細かい説明は [agents.md](agents.md) にあります。

**エージェントごとにトークンを発行します。** 版の作者はトークンで決まるので、使い回すと
「誰が書いたか」が分からなくなります。

```bash
synapstor token create --actor agent:claude-code
synapstor token create --actor agent:gemini-cli --label laptop
synapstor token create --actor agent:antigravity
synapstor token list
synapstor token revoke <id>      # 漏れた・使わなくなったトークンを止める
```

どのクライアントも、`synapstor mcp`（stdio）を起動し、それが serve へ HTTP で中継します。
`synapstor mcp` は DB を開かないので、**先に `synapstor serve` を起動しておいてください。**

### Claude Code

```bash
claude mcp add --transport stdio synapstor \
  --env SYNAPSTOR_URL=http://127.0.0.1:7777 \
  --env SYNAPSTOR_TOKEN=syn_xxxxxxxx \
  -- synapstor mcp
```

Claude Code は HTTP の MCP にも直接つなげます（中継が要りません）。

```bash
claude mcp add --transport http synapstor http://127.0.0.1:7777/mcp \
  --header "Authorization: Bearer syn_xxxxxxxx"
```

### Gemini CLI

`~/.gemini/settings.json`（そのプロジェクトだけなら `.gemini/settings.json`）:

```json
{
  "mcpServers": {
    "synapstor": {
      "command": "synapstor",
      "args": ["mcp"],
      "env": {
        "SYNAPSTOR_URL": "http://127.0.0.1:7777",
        "SYNAPSTOR_TOKEN": "syn_xxxxxxxx"
      }
    }
  }
}
```

### Antigravity

エージェントパネルの「MCP サーバー」→「設定を編集」で開く `mcp_config.json`:

```json
{
  "mcpServers": {
    "synapstor": {
      "command": "synapstor",
      "args": ["mcp"],
      "env": {
        "SYNAPSTOR_URL": "http://127.0.0.1:7777",
        "SYNAPSTOR_TOKEN": "syn_xxxxxxxx"
      }
    }
  }
}
```

MCP クライアントから `synapstor` が見つからない（PATH が違う）環境では、`"command": "node"`、`"args": ["<clone 先>/packages/cli/dist/bin.js", "mcp"]` にしてください。

### つながったかの確かめかた

エージェントに「Synapstor の describe_schema を呼んで」と頼み、kind の一覧が返れば成功です。
Web 画面のダッシュボードには、エージェントが `report_status` で報告した作業が並びます。

### つながらないとき

まず `synapstor doctor` を実行してください（`--url` を省くと、`SYNAPSTOR_URL`・設定ファイル・`synapstor connect` の記録の順でつなぎ先を決めます）。
プロキシの環境変数（資格情報は伏せて表示）、serve の `/healthz`、`/mcp` の応答、止まっているフックを順に調べ、
どこで止まっているかを示します。**トークンは送りません**（`/mcp` にはトークン無しで送り、Synapstor の 401 が返れば入口まで届いています）。

doctor が見るのは synapstor（Node）から見た到達性です。エージェントは自分の HTTP 実装とプロキシ設定で通信するので、
doctor が通ってもエージェントだけ失敗することがあります。そのときは下の表の「プロキシ」の行を疑ってください。

| 症状（エージェントや CLI に出る文） | よくある原因 | 直しかた |
| --- | --- | --- |
| `ECONNREFUSED` / `is not running` | serve が止まっている・ポート違い。URL が `localhost` で、クライアントが `::1`（IPv6）に解決している | `synapstor serve` を起動する。URL は `http://127.0.0.1:<port>` にする（画面の手順も 127.0.0.1 で出します） |
| `HTTP 407`、`Synapstor ではないものが答えました`、`most likely an HTTP proxy`、HTML のエラーページ、タイムアウト | `HTTPS_PROXY` などが設定され、`NO_PROXY` にループバックが無いため、エージェントが 127.0.0.1 への通信をプロキシへ送っている | `NO_PROXY=localhost,127.0.0.1,::1`（`no_proxy` も使っているなら同じ値）をシェルの起動ファイルに足し、**エージェントをそのシェルから起動し直す**。`localhost` だけでは 127.0.0.1 を外さない実装があるので 3 つとも書く |
| 上の行を直してもエージェントの HTTP 直結だけが通らない | クライアントによっては HTTP の MCP で `NO_PROXY` が効かない不具合がある | 手元の serve なら stdio（`synapstor mcp`）でつなぐ。クライアントは子プロセスを起動するだけで自分では HTTP を話さず、中継（Node）は既定でプロキシを使わないため、クライアントのプロキシ設定に左右されない |
| `証明書を検証できません` / `unable to get local issuer certificate` / `self-signed certificate` | 自前の CA の serve、または社内の TLS 検査プロキシ | その CA の証明書（PEM）を `NODE_EXTRA_CA_CERTS=<パス>` で渡す（Node 22.19 以降なら `--use-system-ca` で OS の証明書ストアも使えます）。**`NODE_TLS_REJECT_UNAUTHORIZED=0` など検証を外す設定は使わないでください** |
| `Host の許可リスト` / `refused the host name` / 403 | serve が待ち受けていない名前（PC 名・LAN の IP・`host.docker.internal`）で来ている | serve を起動した名前（127.0.0.1 など）か公開 URL でつなぐ。`--allow-host` で足すのは、その名前で届くべきだと確かめてからにする |
| `トークンを断りました` / `rejected the connection token` / 401 | トークンの打ち間違い・取り消し・別の端末名でつなぎ直した | `synapstor token create` で出し直すか、`synapstor connect` をやり直す |
| フックの記録だけが止まった | トークンを断られてフックが止まった（doctor が「フックが止まっています」と出す） | 画面でコードを出し直して `synapstor connect` をやり直す。通信の失敗やプロキシの 403 では止まらず、次のフックで送り直します |
| Gemini CLI の OAuth で `EADDRINUSE` | Gemini CLI は OAuth の戻りを 7777 番で待つので、同じ端末の serve（既定 7777）とぶつかる | serve を別のポート（`--port 7778`）で起動するか、トークンでつなぐ |

`synapstor serve` は起動時に、プロキシの設定があるのに `NO_PROXY` にループバックが無ければ 1 行の注意を出します。

## 5. スマホから見る（Tailscale）

serve は既定で `127.0.0.1` だけで待ち受けます。LAN に公開すると、同じ Wi-Fi の誰でも
ログイン画面やトークンの総当たりを試せるからです。スマホからは **Tailscale などの VPN の内側** で
つなぎます。

1. PC とスマホの両方に Tailscale を入れ、同じ tailnet にログインします。
2. PC の Tailscale の IP を調べます。

   ```bash
   tailscale ip -4      # 例: 100.101.102.103
   ```

3. その IP で待ち受けます。待ち受けたホスト名は自動で Host の許可リストに入ります。
   MagicDNS 名（`mypc.tailnet-xxxx.ts.net`）で開くなら `--allow-host` で足します。

   ```bash
   synapstor serve --host 100.101.102.103 --allow-host mypc.tailnet-xxxx.ts.net
   ```

   毎回指定しないなら `synapstor.config.json` に書きます。

   ```json
   "server": { "host": "100.101.102.103", "port": 7777, "allowedHosts": ["mypc.tailnet-xxxx.ts.net"] }
   ```

4. スマホ用のログイン URL を作ります。起動時に表示される URL をスマホで開くか、PC で
   `SYNAPSTOR_TOKEN=<人のトークン> synapstor login-url --url http://100.101.102.103:7777`
   （PowerShell なら `$env:SYNAPSTOR_TOKEN = "<人のトークン>"` のあとに `synapstor login-url --url ...`）を実行すると、
   新しい 1 回限りの URL が出ます（Tailscale の IP で待ち受けているときは `--url` でその URL を指定します）。

> **注意**
>
> - `--host 0.0.0.0` や LAN の IP では待ち受けないでください。Tailscale の IP なら、届くのは tailnet の端末だけです。
> - tailnet を他人と共有している場合、その人たちの端末からも serve に届きます（トークンか Cookie がなければ何も読めませんが、ログイン URL を見せないでください）。
> - 通信は Tailscale（WireGuard）で暗号化されますが、serve 自体は http です。Tailscale Funnel などでインターネットに公開しないでください。
> - Host / Origin が許可リストにない要求は 403 で拒みます（DNS rebinding 対策）。別の名前で開くときは `allowedHosts` に足してください。
> - `publicUrl` を設定していなければ、パスキーの登録は求められません（ログイン URL でそのまま入れます）。パスキーと外向けの閉じかたは、`publicUrl` でインターネットから届くようにしたときだけ働きます。

## 6. 既存の Markdown を取り込む（`synapstor import`）

手元の設計書のフォルダを、使い始めに 1 回だけ取り込めます（継続的な同期ではありません）。

```bash
synapstor import docs --kind spec --prefix docs --dry-run   # 何をするかだけ表示
synapstor import docs --kind spec --prefix docs             # 取り込む
synapstor import docs --kind spec --prefix docs --update    # 変わったものを差し替える
```

- 作者は設定の人（`human:<humanName>`）です。人が書いた spec になるので、エージェントの変更は提案になります。
- frontmatter に `path` / `kind` / `title` / `tldr` / `tags` / `status` があれば使います（ミラーの `id` があれば同じノードに当てます）。
  無ければ、パスはファイルの場所から（小文字にし、使えない文字は `-`）、kind は `--kind`（既定 spec）、
  status は `--status`（既定 active）、title は最初の `#` 見出し、tldr は本文の最初の段落（200 字で切る）から作ります。
  自動で作った tldr の件数を最後に表示するので、Web で見直してください。
- パスで冪等です。既にあるパスは飛ばし、`--update` のときだけ base_rev 付きで差し替えます（変わっていなければ版を増やしません）。
- serve が動いていても実行できます（Web と SSE には反映されます）。ミラーは import が書き出します。
- これは自分の Markdown 用です。**他人から共有された** `.md` / `.synapstor.zip` は `synapstor import <file>...`、
  受け取った `.md` のフォルダは `synapstor import <dir> --shared` で取り込みます（id の振り直し・タグの読み替え・非信頼の印。
  取り込み先の既定は `/shared/<送り手の表示名>`、`--prefix /` で付けない。[sharing.md](../design/sharing.md) §3）。
  `--shared` を付けずに共有の書き出しらしい `.md`（frontmatter に `id` と `rev` があり `author` が無い）があると、注意を表示します。

## コマンド一覧

| コマンド | 役割 |
| --- | --- |
| `synapstor init [dir] [--name <n>] [--port <p>] [--token-file <f>]` | 設定・DB・人のトークン・AGENTS.md を作る（やり直しても上書きしない）。`--token-file` は人のトークンを表示せず 0600 のファイルに書く |
| `synapstor serve [--host] [--port] [--allow-host]... [--no-mirror]` | 常駐サーバー。ログイン URL を表示する |
| `synapstor mcp [--url]` | stdio の MCP を serve へ中継する（`SYNAPSTOR_URL` / `SYNAPSTOR_TOKEN`） |
| `synapstor login-url [--url] [--recover] [--qr]` | 動いている serve に新しい 1 回限りのログイン URL を出してもらう（`SYNAPSTOR_TOKEN` に人のトークン。無ければ `SYNAPSTOR_TOKEN_FILE` を読む）。外から開くとパスキーの登録だけができる。パスキーがすでにあるときは `--recover` を付けた URL だけが外から通る（無くしたときの復旧）。`--qr` は URL の行に加えて QR コードを端末に出す（スマホのカメラで読む。QR は手元で組み、外へは送らない） |
| `synapstor token create --actor <actor> [--label]` / `list` / `revoke <id>` | 接続トークンの管理 |
| `synapstor doctor [--url]` | つながらないときの切り分け（プロキシの環境変数・serve と `/mcp` の応答・フック）。トークンは送らない。問題があれば終了コード 1 |
| `synapstor import <dir> [--kind] [--status] [--prefix] [--update] [--dry-run]` | 既存の Markdown フォルダを人の名前で取り込む（パスで冪等。下記） |
| `synapstor export [--full]` | ミラーの書き出し |
| `synapstor migrate [--check]` | DB のマイグレーション（serve や init も開くときに当てる）。`--check` は当てずに調べ、未適用があれば終了コード 3 |
| `synapstor backup <file>` / `backup --verify <file>` | DB の整合した複製（`VACUUM INTO`、serve は止めなくてよい）と `integrity_check` |

どのコマンドも `--config <path>` で設定ファイルを指定できます（既定は環境変数 `SYNAPSTOR_CONFIG`、無ければカレントから上へ探した `synapstor.config.json`）。
`SYNAPSTOR_PORT`・`SYNAPSTOR_PUBLIC_URL` などの環境変数は設定ファイルの値を上書きします（一覧は [docker.md](docker.md) の「`.env` の項目」）。

Docker（compose）で動かすときは [docker.md](docker.md) を見てください。

kind・記法・ツールを足すプラグインの書きかたは [plugins.md](plugins.md) にあります。

## 開発者向け: e2e

本物の serve・MCP（Streamable HTTP）・ブラウザを通しで動かす確認です（`npm test` には入っていません）。

```bash
npx playwright install chromium   # 初回だけ
npm run e2e                       # build → web の build → scripts/e2e.mjs
```

一時ディレクトリに init し、serve を空いているポートで起動し、ログイン URL で入り、エージェントが MCP で
作った変更提案を画面で承認し、ダッシュボードにセッションが SSE で届くことまでを確かめます。
続けて、`publicUrl` を付けた serve に外（`X-Forwarded-For` 付き）のスマホ幅のブラウザでつなぎ、Chrome の仮想認証器（CDP）で
閉じた画面 → ログイン URL → パスキーの登録 → 設定 → ログアウト → パスキーでログイン → OAuth の確認画面でのパスキーログインと許可 →
発行されたトークンで MCP の `tools/list`、までを通します。
スクリーンショットは `e2e-screenshots/`（`E2E_SCREENSHOT_DIR` で変更可）に残ります。
