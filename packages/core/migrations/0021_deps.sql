-- 0021_deps: 構成図の索引（decisions §36、ADR 0023）。
--
-- 構成図（kind architecture）の本文の ```deps から導く索引。正は本文（版に残る）で、ここは head から
-- いつでも作り直せる。だから DELETE してよい（relations・node_tags と同じ扱い。CLAUDE.md「物理削除をしない」の例外）。
-- 部品・辺を版つきの表にしなかったのは、版・提案・差分・ミラー・共有をすでに本文が持っているため
-- （表にすると、その全部を部品ごとに作り直すことになる。検討記録 /projects/synapstor/handoff/review-dependency-map）。
--
-- 別のノードを指す端は *_node_id に解決した id、*_ref に書かれたままの参照（パスか ULID）を持つ。
-- 宛先がまだ無ければ *_node_id は NULL（未登録）で、そのパスにノードができたときに解決する。
-- *_node_id に FK を付けないのは、相手が完全に消された（§35）ときに辺の行ごと失わず未登録に戻すため。

CREATE TABLE dep_components (
  node_id  TEXT    NOT NULL REFERENCES nodes (id),
  key      TEXT    NOT NULL,
  type     TEXT    NOT NULL CHECK (type IN ('service', 'process', 'db', 'file', 'queue', 'saas', 'library', 'host', 'other')),
  label    TEXT,
  tech     TEXT,
  state    TEXT    NOT NULL DEFAULT 'active' CHECK (state IN ('planned', 'active', 'retired')),
  note     TEXT,
  -- 'confirmed' か、推定の節の出所（github.com/x/y など）
  section  TEXT    NOT NULL,
  -- 本文の行（1 始まり）。画面から本文のその行へ飛ぶため
  line     INTEGER NOT NULL,
  PRIMARY KEY (node_id, key)
);

CREATE TABLE dep_ports (
  node_id   TEXT NOT NULL REFERENCES nodes (id),
  comp_key  TEXT NOT NULL,
  port      TEXT NOT NULL,
  medium    TEXT NOT NULL CHECK (medium IN ('api', 'db', 'file', 'process', 'event', 'code')),
  protocol  TEXT,
  endpoint  TEXT,
  PRIMARY KEY (node_id, comp_key, port)
);

-- 部品の repo=。逆引き（このリポジトリはどの部品か）と表示にだけ使う。node_repos と違い一意にしない
-- （1 つのリポジトリが複数の部品を持つのはふつうのため）。フォージの読み取りの対象にもしない
CREATE TABLE dep_component_repos (
  node_id   TEXT NOT NULL REFERENCES nodes (id),
  comp_key  TEXT NOT NULL,
  repo_key  TEXT NOT NULL,
  PRIMARY KEY (node_id, comp_key, repo_key)
);
CREATE INDEX dep_component_repos_repo ON dep_component_repos (repo_key);

CREATE TABLE dep_edges (
  -- 辺を書いたノード（持ち主）。版の rev はこのノードのもの
  node_id      TEXT    NOT NULL REFERENCES nodes (id),
  key          TEXT    NOT NULL,
  section      TEXT    NOT NULL,
  src_node_id  TEXT,
  src_key      TEXT,
  src_port     TEXT,
  src_ref      TEXT,
  dst_node_id  TEXT,
  dst_key      TEXT,
  dst_port     TEXT,
  dst_ref      TEXT,
  medium       TEXT    NOT NULL CHECK (medium IN ('api', 'db', 'file', 'process', 'event', 'code')),
  protocol     TEXT,
  name         TEXT,
  endpoint     TEXT,
  data         TEXT,
  mode         TEXT    CHECK (mode IS NULL OR mode IN ('sync', 'async')),
  state        TEXT    NOT NULL DEFAULT 'active' CHECK (state IN ('planned', 'active', 'retired')),
  confidence   TEXT    CHECK (confidence IS NULL OR confidence IN ('high', 'medium', 'low')),
  evidence     TEXT,
  note         TEXT,
  impact       TEXT    CHECK (impact IS NULL OR impact IN ('down', 'degraded', 'delayed')),
  line         INTEGER NOT NULL,
  PRIMARY KEY (node_id, key)
);
CREATE INDEX dep_edges_dst ON dep_edges (dst_node_id, dst_key);
CREATE INDEX dep_edges_src ON dep_edges (src_node_id, src_key);
-- 未登録の参照を、宛先のノードができたときに引くため（パスで書いた参照だけが後から解決しうる）
CREATE INDEX dep_edges_dst_ref ON dep_edges (dst_ref) WHERE dst_node_id IS NULL AND dst_ref IS NOT NULL;
CREATE INDEX dep_edges_src_ref ON dep_edges (src_ref) WHERE src_node_id IS NULL AND src_ref IS NOT NULL;
