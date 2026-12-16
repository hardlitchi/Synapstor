-- =============================================================================
-- 0012_embeddings: 内容の近さ（decisions §27、adr 0018）
-- =============================================================================
-- node_embeddings: 埋め込み API（semantic）で計算したベクトル。head から導く派生の索引で、捨てて作り直せる
-- （relations / node_tags と同じ扱い。DELETE してよい）。外へ出ない文字 n-gram（lexical）は安いので保存せず、
-- serve のメモリで毎回作る。保存するのは API を呼ぶ分だけ（時間もお金もかかり、本文を外へ送る回数も減らしたいため）。
--
-- vector は L2 正規化済みの Float32（リトルエンディアン）。正規化しておけば内積がそのままコサインになる。
-- content_hash は「モデル名 + 送った文字列」の SHA-256。本文が変わってもハッシュが同じなら呼び直さない。
-- model が違う行は混ぜない（目盛りが違う）。モデルを替えたら古い行は使われず、作り直しで置き換わる。
CREATE TABLE node_embeddings (
  node_id      TEXT    NOT NULL PRIMARY KEY REFERENCES nodes (id),
  model        TEXT    NOT NULL,
  dims         INTEGER NOT NULL CHECK (dims BETWEEN 1 AND 8192),
  content_hash TEXT    NOT NULL,
  vector       BLOB    NOT NULL CHECK (length(vector) = dims * 4),
  updated_at   TEXT    NOT NULL
);
CREATE INDEX node_embeddings_model ON node_embeddings (model);

-- similarity_dismissals: 人が「別物として扱う」とした組。派生ではなく人の判断の記録なので、索引を作り直しても消さない。
-- a_id < b_id にそろえて 1 組 1 行。取り消し（undo）は行を消す（判断の取り消しで、ナレッジの削除ではない）。
CREATE TABLE similarity_dismissals (
  a_id       TEXT NOT NULL REFERENCES nodes (id),
  b_id       TEXT NOT NULL REFERENCES nodes (id),
  actor      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (a_id, b_id),
  CHECK (a_id < b_id)
);
