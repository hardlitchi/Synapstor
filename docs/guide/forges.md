# フォージ（GitHub・GitLab・Forgejo）の PR と検査を出す

Web の「リポジトリ」（`/repos`）に、各端末の作業コピーと並べて、フォージの PR（GitHub の pull request・GitLab の merge request）と
その検査（CI）の結果を出します。サーバーが読み取り専用のトークンで定期に読みに行くだけで、フォージへは何も書きません。
Webhook も受けません（外からの新しい入口を作らないため。設計の理由は `docs/design/decisions.md` §29）。

設定しなくても、作業コピーの様子（ブランチ・未コミット・未 push）は端末のフックから届きます。PR も見たいときだけ設定します。

## 1. 読み取り専用のトークンを作る

トークンは**読むだけ**の権限にしてください。書ける権限を持たせる理由はありません。

| フォージ | 作りかた | 権限 |
| --- | --- | --- |
| GitHub | Settings → Developer settings → Fine-grained tokens。対象のリポジトリだけを選ぶ | Metadata・Pull requests・Checks・Commit statuses を Read-only |
| GitLab | プロジェクトかグループの Access Tokens（役割は Reporter） | `read_api` |
| Forgejo / Gitea | 設定 → アプリケーション → アクセストークン | `read:repository` |

期限を付け、期限が来たら作り直してください。期限切れや権限の不足は `/repos` に「トークンが断られました」と出ます。

## 2. 設定ファイルを書く

JSON の配列で、フォージごとに 1 つ書きます。

```json
[
  { "type": "github", "url": "https://github.com", "token": "github_pat_..." },
  { "id": "gitlab", "type": "gitlab", "url": "https://gitlab.com", "token": "glpat-..." },
  { "id": "home-forgejo", "type": "forgejo", "url": "http://192.168.1.5:3000", "token": "...", "allow_private": true }
]
```

| 項目 | 意味 |
| --- | --- |
| `type` | `github` / `gitlab` / `forgejo`（Gitea も `forgejo`） |
| `url` | Web のベース URL。PR へのリンクはここと番号から組み立てます。repo_key（`github.com/owner/repo`）のホストと照らします |
| `token` | 読み取り専用のトークン |
| `id` | 画面に出す名前（英小文字・数字・`-`）。省けば `type` |
| `api_url` | API のベース URL。省けば `type` から決めます（github.com は `https://api.github.com`、GitHub Enterprise は `<url>/api/v3`、GitLab は `<url>/api/v4`、Forgejo は `<url>/api/v1`） |
| `allow_private` | LAN の内側のフォージ（プライベートなアドレス・http）を読むときだけ `true` |

公開のフォージは https だけで、名前がプライベートなアドレスを指していたら読みません（`allow_private` を明示したときだけ通します）。
リダイレクトは追いません。

## 3. サーバーに渡す

**トークンは `.env` に書かず、このファイルにだけ書きます。** compose では `./secrets` を `/secrets` に読み取り専用で渡すので、

```bash
mkdir -p secrets
vi secrets/forges.json
sudo chown 10001:10001 secrets/forges.json && chmod 600 secrets/forges.json
```

として、`.env` にパスだけを書きます。

```bash
SYNAPSTOR_FORGES_FILE=/secrets/forges.json
# 読みに行く間隔（分、2〜1440）。空なら 10
SYNAPSTOR_FORGE_POLL_MINUTES=
```

`docker compose up -d` で起動し直すと、ログに「フォージ: github（github.com）の PR を 10 分ごとに読みます」と出ます。
設定ファイルに誤りがあれば、どこをどう直すかを出して起動を止めます（トークンはログに出しません）。
コンテナの外で `synapstor serve` するときは、`SYNAPSTOR_FORGES_FILE` にホストのパスを書きます。

## 4. どのリポジトリを読むか決める

読むのは、**project / app の `repos` に入れたリポジトリだけ**です。端末から報告されただけのリポジトリには問い合わせません
（どこにトークン付きで問い合わせるかを人が決めるため）。

`/repos` で「どのプロジェクトにも結び付いていません」と出ているリポジトリは、プロジェクトの編集画面で `repos` に
その repo_key（例 `github.com/owner/repo`）を足すと、次の取り込みから PR が出ます。すぐ見たいときは `/repos` の「PR を読み直す」（1 分に 1 回まで）。

## 5. 画面での見えかた

- リポジトリごとに、開いている PR（番号・状態・検査・題名・ブランチ）と、畳んだ「最近閉じた・取り込み済みの PR」（14 日まで）。
- 作業コピーの行に、同じブランチの PR の 1 行。
- 絞り込み「開いている PR」。作業コピーの報告が無いリポジトリも、開いた PR があるときと、PR を読めなかったとき（理由つき）はここに出ます。
- 状況画面の「手もとだけの変更」に、検査の落ちた PR の数を添えます。
- 状態の語: 開いている / 準備中（フォージの draft）/ 取り込み済み / 閉じた。検査: 成功 / 失敗 / 検査中。
- 読めなかったときは理由と、最後に読めた時刻を出します（その時点の写しが下に残ります）。

題名・ブランチ名・作者名はフォージで誰でも書ける文字列なので、ナレッジのノードには入れず、画面では文字として出すだけにしています。
