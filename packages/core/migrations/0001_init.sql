-- =============================================================================
-- 0001_init: Synapstor の初期スキーマ（decisions §5, §6, §13, §17）
-- =============================================================================
-- このファイルは migrate.ts が 1 つのトランザクションで流す。PRAGMA（WAL・foreign_keys・
-- busy_timeout）はトランザクション内で変えられないものがあるため、接続を開くときに設定する。
--
-- 日時はすべて UTC の ISO 8601 文字列（例 2026-10-29T10:00:00.000Z）。文字列のまま
-- 比較しても順序が保たれるので、日付型の無い SQLite でも ORDER BY がそのまま使える。
-- 真偽値は 0 / 1、配列やオブジェクトは JSON 文字列で持つ。
-- id はすべて ULID（アプリ側で採番）。

-- -----------------------------------------------------------------------------
-- nodes: 各ノードの head の投影
-- -----------------------------------------------------------------------------
-- 正は revisions。nodes は「いま」を速く引くための写しで、書き込みは必ず
-- revisions への INSERT と同じトランザクションで行う。
--
-- seq を INTEGER PRIMARY KEY にしているのは、FTS5 の外部コンテンツが整数の rowid で
-- 行を指すため。TEXT の主キーだけだと暗黙の rowid は VACUUM で振り直されることがあり、
-- 索引が別の行を指してしまう。INTEGER PRIMARY KEY なら rowid として固定される。
CREATE TABLE nodes (
  seq              INTEGER PRIMARY KEY,
  id               TEXT    NOT NULL UNIQUE,
  path             TEXT    NOT NULL,
  kind             TEXT    NOT NULL,
  title            TEXT,
  tldr             TEXT    NOT NULL CHECK (length(tldr) BETWEEN 1 AND 200),
  -- JSON 配列。絞り込みは node_tags を使い、ここは出力と全文検索のために持つ
  tags             TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  status           TEXT    NOT NULL CHECK (status IN ('draft', 'active', 'deprecated', 'archived')),
  -- JSON オブジェクト {depends_on?, supersedes?, refs?}。辿るときは relations テーブルを使う
  relations        TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(relations) AND json_type(relations) = 'object'),
  body             TEXT    NOT NULL,
  rev              INTEGER NOT NULL CHECK (rev >= 1),
  -- 循環参照（revisions.node_id → nodes）になるので、トランザクションの終わりまで検査を遅らせる
  head_revision_id TEXT    NOT NULL REFERENCES revisions (id) DEFERRABLE INITIALLY DEFERRED,
  protected        INTEGER NOT NULL DEFAULT 0 CHECK (protected IN (0, 1)),
  author           TEXT    NOT NULL,
  created_by       TEXT    NOT NULL,
  created_at       TEXT    NOT NULL,
  updated_at       TEXT    NOT NULL
);

-- 同じパスに生きているノードは 1 つだけ。保管済み（archived）は木から外れるので、
-- 同じパスで作り直せるように部分インデックスにする。
CREATE UNIQUE INDEX nodes_path_live ON nodes (path) WHERE status <> 'archived';
CREATE INDEX nodes_kind_status ON nodes (kind, status);
CREATE INDEX nodes_updated_at ON nodes (updated_at);

-- 物理削除はしない（論理削除は status = 'archived'）。コードに DELETE を書かない約束を、
-- 書いてしまったときにも DB が止めるようにしておく。
CREATE TRIGGER nodes_no_delete
BEFORE DELETE ON nodes
BEGIN
  SELECT RAISE(ABORT, 'nodes は物理削除できません。archive（status = archived）を使ってください');
END;

-- -----------------------------------------------------------------------------
-- revisions: 版（全文スナップショット、追記のみ）
-- -----------------------------------------------------------------------------
-- rev はノードごとに 1 から増える整数で、楽観ロックの base_rev と照合する。
-- 提案の版も番号を取るので head の rev は飛ぶことがある。そうしておくと承認は
-- state を proposed → applied に変えるだけで済み、「state 以外は不変」のトリガと両立する。
CREATE TABLE revisions (
  id                 TEXT    PRIMARY KEY,
  node_id            TEXT    NOT NULL REFERENCES nodes (id) DEFERRABLE INITIALLY DEFERRED,
  rev                INTEGER NOT NULL CHECK (rev >= 1),
  parent_revision_id TEXT    REFERENCES revisions (id),
  state              TEXT    NOT NULL CHECK (state IN ('applied', 'proposed', 'rejected', 'conflicted')),
  -- ここから下はスナップショット（nodes と同じ意味）
  path               TEXT    NOT NULL,
  kind               TEXT    NOT NULL,
  title              TEXT,
  tldr               TEXT    NOT NULL,
  tags               TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
  status             TEXT    NOT NULL CHECK (status IN ('draft', 'active', 'deprecated', 'archived')),
  relations          TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(relations)),
  protected          INTEGER NOT NULL DEFAULT 0 CHECK (protected IN (0, 1)),
  body               TEXT    NOT NULL,
  -- 監査
  author             TEXT    NOT NULL,
  source             TEXT    NOT NULL CHECK (source IN ('mcp', 'web', 'mirror', 'cli')),
  message            TEXT,
  idempotency_key    TEXT,
  created_at         TEXT    NOT NULL,
  UNIQUE (node_id, rev)
);

CREATE INDEX revisions_node_state ON revisions (node_id, state);
-- 受信箱（未処理の提案）を新しい順に引くため
CREATE INDEX revisions_proposed ON revisions (created_at) WHERE state = 'proposed';
-- 同じ作者が同じ key で二重に書いたら DB が弾く（アプリの検査をすり抜けたときの保険）
CREATE UNIQUE INDEX revisions_idempotency ON revisions (author, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 変えてよいのは提案の state だけ（proposed → applied / rejected / conflicted）。
-- それ以外の列が 1 つでも変わる UPDATE、決着済みの版の state を動かす UPDATE は止める。
-- 比較に IS を使うのは、NULL 同士を「等しい」と扱うため（= だと NULL で素通りする）。
CREATE TRIGGER revisions_append_only
BEFORE UPDATE ON revisions
WHEN NOT (
  OLD.state = 'proposed'
  AND NEW.state IN ('applied', 'rejected', 'conflicted')
  AND NEW.id IS OLD.id
  AND NEW.node_id IS OLD.node_id
  AND NEW.rev IS OLD.rev
  AND NEW.parent_revision_id IS OLD.parent_revision_id
  AND NEW.path IS OLD.path
  AND NEW.kind IS OLD.kind
  AND NEW.title IS OLD.title
  AND NEW.tldr IS OLD.tldr
  AND NEW.tags IS OLD.tags
  AND NEW.status IS OLD.status
  AND NEW.relations IS OLD.relations
  AND NEW.protected IS OLD.protected
  AND NEW.body IS OLD.body
  AND NEW.author IS OLD.author
  AND NEW.source IS OLD.source
  AND NEW.message IS OLD.message
  AND NEW.idempotency_key IS OLD.idempotency_key
  AND NEW.created_at IS OLD.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'revisions は追記のみです（変えてよいのは提案の state 遷移だけ）');
END;

CREATE TRIGGER revisions_no_delete
BEFORE DELETE ON revisions
BEGIN
  SELECT RAISE(ABORT, 'revisions は削除できません');
END;

-- -----------------------------------------------------------------------------
-- relations / node_tags: head から導く索引
-- -----------------------------------------------------------------------------
-- nodes.relations / nodes.tags と同じ内容を、辿る・絞るための形で持つ。
-- head が変わるたびに core が作り直す（版ではないので消してよい）。
CREATE TABLE relations (
  src_node_id TEXT NOT NULL REFERENCES nodes (id),
  dst_node_id TEXT NOT NULL REFERENCES nodes (id),
  -- link は本文中のリンクから自動で拾ったもの（被リンク表示用）
  type        TEXT NOT NULL CHECK (type IN ('depends_on', 'supersedes', 'refs', 'link')),
  PRIMARY KEY (src_node_id, dst_node_id, type)
);
CREATE INDEX relations_dst ON relations (dst_node_id);

CREATE TABLE node_tags (
  node_id TEXT NOT NULL REFERENCES nodes (id),
  tag     TEXT NOT NULL,
  PRIMARY KEY (node_id, tag)
);
CREATE INDEX node_tags_tag ON node_tags (tag);

-- -----------------------------------------------------------------------------
-- nodes_fts: 全文検索（FTS5 外部コンテンツ、trigram）
-- -----------------------------------------------------------------------------
-- trigram は分かち書き無しで日本語を引ける。代わりに 3 文字未満の語は索引に乗らないので、
-- 2 文字以下の検索は core が LIKE に切り替える（decisions §17）。
-- 外部コンテンツにして本文を二重に持たないようにし、同期は下のトリガで行う。
CREATE VIRTUAL TABLE nodes_fts USING fts5 (
  path, title, tldr, tags, body,
  content = 'nodes',
  content_rowid = 'seq',
  tokenize = 'trigram'
);

CREATE TRIGGER nodes_fts_insert AFTER INSERT ON nodes
BEGIN
  INSERT INTO nodes_fts (rowid, path, title, tldr, tags, body)
  VALUES (NEW.seq, NEW.path, NEW.title, NEW.tldr, NEW.tags, NEW.body);
END;

-- 外部コンテンツの FTS5 は、消すときに「古い値」を渡さないと索引から抜けない
CREATE TRIGGER nodes_fts_delete AFTER DELETE ON nodes
BEGIN
  INSERT INTO nodes_fts (nodes_fts, rowid, path, title, tldr, tags, body)
  VALUES ('delete', OLD.seq, OLD.path, OLD.title, OLD.tldr, OLD.tags, OLD.body);
END;

CREATE TRIGGER nodes_fts_update AFTER UPDATE ON nodes
BEGIN
  INSERT INTO nodes_fts (nodes_fts, rowid, path, title, tldr, tags, body)
  VALUES ('delete', OLD.seq, OLD.path, OLD.title, OLD.tldr, OLD.tags, OLD.body);
  INSERT INTO nodes_fts (rowid, path, title, tldr, tags, body)
  VALUES (NEW.seq, NEW.path, NEW.title, NEW.tldr, NEW.tags, NEW.body);
END;

-- -----------------------------------------------------------------------------
-- change_log: 変更の通し番号（outbox）
-- -----------------------------------------------------------------------------
-- SSE の配信とミラーの書き出しが「どこまで処理したか」を seq で覚えるためのもの。
-- AUTOINCREMENT にしているのは、seq を再利用させず、読み手の位置がずれないようにするため。
CREATE TABLE change_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('created', 'updated', 'moved', 'archived', 'proposed', 'approved', 'rejected', 'conflicted')),
  node_id     TEXT NOT NULL REFERENCES nodes (id),
  revision_id TEXT REFERENCES revisions (id),
  path        TEXT NOT NULL,
  actor       TEXT NOT NULL,
  payload     TEXT CHECK (payload IS NULL OR json_valid(payload))
);
CREATE INDEX change_log_node ON change_log (node_id, seq);

-- -----------------------------------------------------------------------------
-- reviews: 提案への人の判断
-- -----------------------------------------------------------------------------
-- 版そのものには判断者を書けない（state 以外は不変）ので、別の追記表に残す。
CREATE TABLE reviews (
  id          TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES revisions (id),
  decision    TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  -- approve しても土台が head でなければ conflicted になる
  outcome     TEXT NOT NULL CHECK (outcome IN ('applied', 'rejected', 'conflicted')),
  reviewer    TEXT NOT NULL CHECK (reviewer LIKE 'human:%'),
  comment     TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX reviews_revision ON reviews (revision_id);

CREATE TRIGGER reviews_no_update BEFORE UPDATE ON reviews
BEGIN
  SELECT RAISE(ABORT, 'reviews は追記のみです');
END;
CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews
BEGIN
  SELECT RAISE(ABORT, 'reviews は削除できません');
END;

-- -----------------------------------------------------------------------------
-- idempotency_keys: 同じ key の再送に最初の結果を返す
-- -----------------------------------------------------------------------------
-- revisions.idempotency_key だけでは、版を作らない結果（検証エラー、create の採番結果など）を
-- 返し直せないので、応答そのものを保存する。古い行は core が期限で掃除してよい（版ではない）。
CREATE TABLE idempotency_keys (
  actor          TEXT NOT NULL,
  key            TEXT NOT NULL,
  tool           TEXT NOT NULL,
  -- 同じ key で中身の違う要求が来たら VALIDATION_FAILED にするため、要求のハッシュも持つ
  request_sha256 TEXT NOT NULL,
  response       TEXT NOT NULL CHECK (json_valid(response)),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (actor, key)
);

-- -----------------------------------------------------------------------------
-- api_tokens / web_sessions: 認証（decisions §8, §14）
-- -----------------------------------------------------------------------------
-- トークン・セッション ID は SHA-256 のハッシュだけを持つ。DB が漏れても、
-- そこから接続には使えない。照合はアプリ側で timing-safe に行う。
CREATE TABLE api_tokens (
  id            TEXT PRIMARY KEY,
  token_sha256  TEXT NOT NULL UNIQUE,
  actor         TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('human', 'agent')),
  label         TEXT,
  created_at    TEXT NOT NULL,
  last_used_at  TEXT,
  revoked_at    TEXT,
  -- 役割は actor の接頭辞と食い違ってはいけない（agent のトークンが人として承認できないように）
  CHECK (actor LIKE role || ':%')
);

CREATE TABLE web_sessions (
  id_sha256    TEXT PRIMARY KEY,
  actor        TEXT NOT NULL CHECK (actor LIKE 'human:%'),
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL
);
CREATE INDEX web_sessions_expires ON web_sessions (expires_at);

-- -----------------------------------------------------------------------------
-- sessions / session_events: 状況ダッシュボード（decisions §13）
-- -----------------------------------------------------------------------------
-- 版管理しない軽量テーブル。last_seen_at は数分おきに上書きされる。
CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  actor        TEXT NOT NULL,
  vendor       TEXT,
  project_ref  TEXT REFERENCES nodes (id),
  title        TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('active', 'ended')),
  started_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  ended_at     TEXT,
  summary      TEXT
);
CREATE INDEX sessions_state_seen ON sessions (state, last_seen_at);
CREATE INDEX sessions_project ON sessions (project_ref);

CREATE TABLE session_events (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id),
  at         TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('start', 'update', 'end')),
  message    TEXT NOT NULL
);
CREATE INDEX session_events_session ON session_events (session_id, at);

CREATE TRIGGER session_events_no_update BEFORE UPDATE ON session_events
BEGIN
  SELECT RAISE(ABORT, 'session_events は追記のみです');
END;
CREATE TRIGGER session_events_no_delete BEFORE DELETE ON session_events
BEGIN
  SELECT RAISE(ABORT, 'session_events は削除できません');
END;
