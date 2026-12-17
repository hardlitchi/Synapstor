# 内容の近さ（近いナレッジ・重複の候補・地図）

Synapstor は、リンクとは別に**ナレッジどうしの内容の近さ**を測ります。設計の理由は
[decisions §27](../design/decisions.md) と ADR 0018 にあります。

- **近いナレッジ**: /graph の「内容の近さ」で点を押すと、近いものが「とても近い・近い・少し近い」で並びます。
- **重複の候補**: /similar に、とても近いのに別々に書かれている組が並びます。「比べる」で本文の差分を見て、
  「まとめる」（残す側に相手の本文を節として足し、相手を保管する）か「別物として扱う」を選びます。
  どちらも人だけの操作です。自動でまとめることはありません。
- **地図**: 近い内容ほど近くに置いた 2D / 3D の図です。多次元を平面に写すので、**位置は目安**です。
- **エージェント**: `search_index` の `mode: "vector"`（近さだけ）・`"hybrid"`（言葉の一致と近さを合わせる）と
  `similar_to`（ノードの id かパス）。エージェントが新しく書いたノードが既存ととても近いと、結果に
  `near-duplicate` の警告が出ます（書き込みは止めません）。

## 2 つの測りかた

| | 文字の重なり（既定） | 言葉の意味（任意） |
| --- | --- | --- |
| 設定 | 要らない | `SYNAPSTOR_EMBED_URL` と `SYNAPSTOR_EMBED_MODEL` |
| 外への送信 | なし | 設定した API に本文を送る |
| 得意 | 同じ言い回し・同じ用語の重複 | 言い換え・日本語と英語の混在 |
| 苦手 | 言い換え（「ログイン」と「サインイン」） | API が止まっている間は使えない（文字の重なりに戻る） |

画面とツールの出力には、どちらで測ったかを必ず添えます。文字の重なりの近さを「意味が近い」とは言いません。

## 言葉の意味で測る（Ollama + bge-m3）

埋め込み API は OpenAI 互換の `POST /v1/embeddings` なら何でも使えます（Ollama・LM Studio・llama.cpp server・
vLLM・各社のクラウド）。おすすめは、ナレッジを外へ出さずに済む**同じホストか LAN の [Ollama](https://ollama.com)** と、
日本語と英語を同じ物差しで扱える **`bge-m3`** です。

Ollama は Synapstor の `compose.yaml` には入れていません（数 GB のイメージとモデルを、使わない人にまで背負わせないため）。
下の 3 通りから、手元の構成に合うものを 1 つ選んでください。

| 置きかた | 向いている場合 | `SYNAPSTOR_EMBED_URL` |
| --- | --- | --- |
| A. 同じ compose に足す（おすすめ） | Synapstor を Docker で動かしていて、同じ機械に余裕がある | `http://ollama:11434/v1/embeddings` |
| B. 同じホストに直接入れる | GPU のドライバをホストで使いたい、Ollama を他の用途にも使う | `http://host.docker.internal:11434/v1/embeddings` |
| C. LAN の別の機械 | Synapstor の機械が小さい（2GB 以下の VPS・ラズパイ）、GPU のある PC がある | `http://192.168.1.20:11434/v1/embeddings` など |

### 推奨スペック

`bge-m3` は約 5.7 億パラメータ、ダウンロードは約 1.2GB、ベクトルは 1024 次元、一度に読めるのは約 8,000 トークンです。
数字は目安です（計算の速さは CPU の世代と本文の長さで大きく変わります）。

| | 最小 | 推奨 |
| --- | --- | --- |
| メモリ（Ollama が使う分） | 空き 2GB | 空き 4GB 以上（Synapstor 本体と OS の分は別） |
| CPU | 64 bit の 2 コア（AVX2 があると速い） | 4 コア以上 |
| GPU | 要らない | あれば数倍速い（NVIDIA は VRAM 2GB 以上、Apple シリコンは自動で使う） |
| ディスク | 2GB（モデル） | 5GB（Ollama のイメージを含む） |

- **最初の 1 回**は全件を計算します（1 回に 16 件ずつ、裏で順に）。CPU だけなら 1 件あたりおよそ 0.2〜1 秒なので、
  500 件で数分〜十分ほどです。その間も画面と書き込みはふつうに使え、終わるまでは文字の重なりで測ります。
- **その後**は、書き換わったノードだけを数秒後に送り直します。ふだんの負荷はほとんどありません。
- Ollama は 5 分使われないとモデルをメモリから降ろし、次に呼ばれたときに数秒かけて読み直します
  （常に載せておきたいときは Ollama 側の `OLLAMA_KEEP_ALIVE=-1`）。
- **軽くしたいとき**: `granite-embedding:278m`（約 560MB、多言語）に替えられます。精度は少し落ちます。
  英語だけのナレッジなら `nomic-embed-text` も使えますが、日本語には向きません。
  モデルを替えると全件を計算し直します（違うモデルのベクトルは混ぜません）。
- Synapstor の機械がメモリ 2GB 以下なら、同じ機械に載せず C（LAN の別の機械）にしてください。

### A. 同じ compose に足す（おすすめ）

`compose.yaml` は変えずに、同じディレクトリに `compose.override.yaml` を置きます（`docker compose` が自動で重ねます）。
Ollama は Synapstor と同じ内部ネットワークにだけつながり、ホストの外には開きません。

```yaml
# compose.override.yaml
services:
  ollama:
    image: ollama/ollama:latest   # 固定したいときは latest を版に替える
    restart: unless-stopped
    volumes:
      - ollama:/root/.ollama      # モデルを残す（作り直しても再ダウンロードしない）
    # ports は書かない（外から 11434 番に届かないようにする。Ollama には認証が無い）
    # NVIDIA の GPU を使うときだけ（NVIDIA Container Toolkit が要る）
    # deploy:
    #   resources:
    #     reservations:
    #       devices:
    #         - driver: nvidia
    #           count: all
    #           capabilities: [gpu]
  synapstor:
    depends_on:
      - ollama

volumes:
  ollama:
```

```dotenv
# .env
SYNAPSTOR_EMBED_URL=http://ollama:11434/v1/embeddings
SYNAPSTOR_EMBED_MODEL=bge-m3
```

```bash
docker compose up -d
docker compose exec ollama ollama pull bge-m3     # 初回だけ（約 1.2GB）
docker compose restart synapstor                  # .env を読み直す
```

### B. 同じホストに直接入れる

```bash
# Linux（公式のインストーラ。systemd のサービスとして入る）
curl -fsSL https://ollama.com/install.sh | sh
ollama pull bge-m3
# macOS / Windows は https://ollama.com/download のアプリを入れてから ollama pull bge-m3
```

Synapstor をコンテナで動かしているなら、コンテナの中の `localhost` はコンテナ自身なので、ホストの Ollama は
`host.docker.internal` で指します。Linux では名前を足す上書きファイルが要ります。

```yaml
# compose.override.yaml
services:
  synapstor:
    extra_hosts:
      - "host.docker.internal:host-gateway"
```

Linux の Ollama は既定で 127.0.0.1 だけで待つので、コンテナからは届きません。docker のブリッジの IP で待たせます
（`0.0.0.0` にすると LAN 全体に認証の無い API が開くので避けてください）。

```bash
sudo systemctl edit ollama
#   [Service]
#   Environment="OLLAMA_HOST=172.17.0.1"
sudo systemctl restart ollama
```

```dotenv
SYNAPSTOR_EMBED_URL=http://host.docker.internal:11434/v1/embeddings
SYNAPSTOR_EMBED_MODEL=bge-m3
```

Synapstor をコンテナでなく `synapstor serve` で直接動かしているなら、上の手当ては要らず
`SYNAPSTOR_EMBED_URL=http://127.0.0.1:11434/v1/embeddings` で届きます。

### C. LAN の別の機械で動かす

```bash
# Ollama を入れた機械で（入れかたは B と同じ）
ollama pull bge-m3
# LAN から受けるように待ち受けを広げる（Linux は B と同じく systemctl edit で OLLAMA_HOST=0.0.0.0）
```

```dotenv
# Synapstor の .env
SYNAPSTOR_EMBED_URL=http://192.168.1.20:11434/v1/embeddings
SYNAPSTOR_EMBED_MODEL=bge-m3
```

Ollama の 11434 番は**認証がありません**。ファイアウォールで Synapstor の機械からだけ受けるようにしてください
（例 `sudo ufw allow from <Synapstor の IP> to any port 11434 proto tcp`）。本文は LAN を平文で流れます。
LAN の外（別拠点・VPS）に置くなら、TLS を終端するリバースプロキシを前に立てて https にし、
`SYNAPSTOR_EMBED_ALLOW_REMOTE=on` と `SYNAPSTOR_EMBED_API_KEY`（プロキシで確かめる鍵）を設定します。
このときは公開済みで保護されていないノードだけが送られます（下の「送るもの・送らないもの」）。

### 確かめる

Ollama が答えるかを、**Synapstor のコンテナの中から**確かめます（Synapstor のイメージには curl が無いので node で呼びます）。

```bash
docker compose exec synapstor node -e '
fetch(process.env.SYNAPSTOR_EMBED_URL, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: process.env.SYNAPSTOR_EMBED_MODEL, input: ["テスト"] }) })
  .then(async (r) => console.log(r.status, (await r.text()).slice(0, 120)))
  .catch((e) => console.log("届きません:", e.cause?.code ?? e.message))'
# 200 {"object":"list","data":[{"object":"embedding","embedding":[... と出れば届いています
```

コンテナでなく直接動かしているなら、同じことを `curl -s <URL> -H 'content-type: application/json' -d '{"model":"bge-m3","input":["テスト"]}'` で確かめられます。

serve のログに `内容の近さ: 埋め込み API <ホスト>（<モデル>）で計算します` が出て、裏で全件を少しずつ計算します。
/graph の「内容の近さ」の情報欄に進み具合（n / 全件）が出て、終わると「文字 / 意味」の切り替えが現れます。
API が落ちていても書き込みは止まりません（1〜30 分の間隔で再試行し、それまでは文字の重なりで測ります）。

うまくいかないとき:

- serve が起動しない: `SYNAPSTOR_EMBED_URL` の形が断られています（http を公開のホストに向けた、`ALLOW_REMOTE` が無い など）。
  ログの 1 行に理由が出ます。
- 進み具合が 0 のまま: URL に届いていません。上の確かめかたを試してください。`届きません: ECONNREFUSED` は待ち受けの場所（B の `OLLAMA_HOST`、ホストのファイアウォール）、`404` はモデルを `pull` していないのが多い原因です。
- 「意味」に切り替えても結果が変だ: `SYNAPSTOR_EMBED_MODEL` が `pull` したモデルの名前と一字一句同じか確かめてください。
  multilingual-e5 系のモデルを使うときだけ、`SYNAPSTOR_EMBED_DOC_PREFIX=passage:` と `SYNAPSTOR_EMBED_QUERY_PREFIX=query:` が要ります（bge-m3 は空のまま）。

## 送るもの・送らないもの

- 送るのは表題・tldr・タグ・本文の先頭（既定 4,000 字、`SYNAPSTOR_EMBED_MAX_CHARS`）。コードブロックは外します。
- メモ（scratchpad）、`sec:private` タグ（`SYNAPSTOR_EMBED_EXCLUDE_TAGS` で替えられます）、
  `SYNAPSTOR_EMBED_EXCLUDE_PATHS` の下は送りません。
- **公開のホスト（クラウドの API）に送るのは、`https` で、`SYNAPSTOR_EMBED_ALLOW_REMOTE=on` のときだけ**です。
  そのときは公開済み（active）で保護されていないノードだけを送り、下書きは送りません。
  `http` はこのホスト・LAN（私設 IP、`.local` `.lan` `.internal`）・compose のサービス名だけに使えます。
- 送り先の URL は env だけで決まり、画面やエージェントからは変えられません。API キーはログ・DB・画面に出しません。

## 保存されるもの

- 文字の重なりはメモリで毎回組み、保存しません。
- 言葉の意味のベクトルは DB の `node_embeddings` に入ります。ベクトルからは本文の内容をある程度推し量れるので、
  **DB のバックアップは本文と同じ扱い**で守ってください。REST・MCP・画面はベクトルを返しません（座標・点数・id だけ）。
- `node_embeddings` は消しても困りません。次に serve が動くと計算し直します。
- 「別物として扱う」とした組は `similarity_dismissals` に残り、/similar の「別物として扱った組も出す」から戻せます。

## 目安の数字

文字の重なりは、ナレッジ 500 件で全組の計算が 1 秒ほど、2,000 件で数秒です（serve の起動と書き込みの数秒後に裏で組み直します）。
それより大きくなったら、専用の索引（sqlite-vec など）を検討する段階です（decisions「後回し」）。
