-- 0020_purge: 引退・保管済みのノードを「完全に消す」（decisions §35）。
--
-- §6 と §23 は「物理削除はしない」と決めていた。2026-11-26 に利用者が「引退ノードを物理削除する機能が欲しい」と
-- はっきり求めたので、その 1 つの操作にだけ例外を作る。例外を広げないため、DB の側で次を守る。
--
-- * 消せるのは「許可」（purge_permits）があるノードだけ。許可は墓標（purge_log）の行と対でしか入れられない
--   （FK と下のトリガ）。墓標は追記のみで消せないので、どの経路で消しても「誰が・いつ・なぜ・何を」が必ず残る。
-- * 許可はトランザクションの中で入れて、消し終えたら同じトランザクションで外す（core の purge が確かめる）。
--   残っていると、そのノードが後から別の経路でも消せてしまうため。
-- * 墓標は中身（本文・題の版ごとの写し）を持たない。持つと消したことにならない。パス・題・種類・版の数だけ。
--
-- 既存のトリガは DROP して、同じ文言に「許可があれば通す」条件を付けて作り直す。表は作り直さない
-- （0019 のような作り直しは要らず、foreign_keys を切る必要も無い）。
--
-- 許可の判定を TEMP 表にしないのは、TEMP でないトリガは TEMP 表を参照できないため。

CREATE TABLE purge_log (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  -- 消したノードの id。nodes を参照しない（もう無いので）
  node_id       TEXT    NOT NULL,
  path          TEXT    NOT NULL,
  title         TEXT,
  kind          TEXT    NOT NULL,
  -- 消す直前の状態。引退（deprecated）か保管済み（archived）だけ
  status_before TEXT    NOT NULL CHECK (status_before IN ('deprecated', 'archived')),
  -- 消した版の数（提案を含む）。どれだけの経緯が無くなったかを後から見積もれるように
  revisions     INTEGER NOT NULL CHECK (revisions >= 1),
  purged_by     TEXT    NOT NULL CHECK (purged_by LIKE 'human:%'),
  reason        TEXT    NOT NULL CHECK (length(trim(reason)) > 0),
  purged_at     TEXT    NOT NULL
);
CREATE INDEX purge_log_path ON purge_log (path, seq);
CREATE INDEX purge_log_node ON purge_log (node_id);

CREATE TRIGGER purge_log_no_update BEFORE UPDATE ON purge_log
BEGIN
  SELECT RAISE(ABORT, 'purge_log は追記のみです');
END;

CREATE TRIGGER purge_log_no_delete BEFORE DELETE ON purge_log
BEGIN
  SELECT RAISE(ABORT, 'purge_log は削除できません');
END;

-- 消している最中だけ 1 行ある。墓標の行と同じノードでなければ入れられない
CREATE TABLE purge_permits (
  node_id TEXT    PRIMARY KEY,
  log_seq INTEGER NOT NULL REFERENCES purge_log (seq)
);

CREATE TRIGGER purge_permits_match_log BEFORE INSERT ON purge_permits
WHEN NOT EXISTS (SELECT 1 FROM purge_log l WHERE l.seq = NEW.log_seq AND l.node_id = NEW.node_id)
BEGIN
  SELECT RAISE(ABORT, 'purge_permits は同じノードの purge_log の行と対でしか入れられません');
END;

-- 消す許可は、消す直前の状態が引退・保管済みのノードにだけ出す（現役・下書きをこの経路で消さない）
CREATE TRIGGER purge_permits_retired_only BEFORE INSERT ON purge_permits
WHEN NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = NEW.node_id AND n.status IN ('deprecated', 'archived'))
BEGIN
  SELECT RAISE(ABORT, '完全に消せるのは引退・保管済みのノードだけです');
END;

-- --- 既存の削除禁止トリガに「許可があれば通す」を付ける ------------------------------------

DROP TRIGGER nodes_no_delete;
CREATE TRIGGER nodes_no_delete
BEFORE DELETE ON nodes
WHEN NOT EXISTS (SELECT 1 FROM purge_permits p WHERE p.node_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'nodes は物理削除できません。archive（status = archived）を使ってください');
END;

DROP TRIGGER revisions_no_delete;
CREATE TRIGGER revisions_no_delete
BEFORE DELETE ON revisions
WHEN NOT EXISTS (SELECT 1 FROM purge_permits p WHERE p.node_id = OLD.node_id)
BEGIN
  SELECT RAISE(ABORT, 'revisions は削除できません');
END;

-- reviews は node_id を持たないので、版から辿る。消すときは reviews を revisions より先に消す
DROP TRIGGER reviews_no_delete;
CREATE TRIGGER reviews_no_delete
BEFORE DELETE ON reviews
WHEN NOT EXISTS (
  SELECT 1 FROM purge_permits p JOIN revisions r ON r.node_id = p.node_id WHERE r.id = OLD.revision_id
)
BEGIN
  SELECT RAISE(ABORT, 'reviews は削除できません');
END;

DROP TRIGGER task_leases_no_delete;
CREATE TRIGGER task_leases_no_delete
BEFORE DELETE ON task_leases
WHEN NOT EXISTS (SELECT 1 FROM purge_permits p WHERE p.node_id = OLD.node_id)
BEGIN
  SELECT RAISE(ABORT, 'task_leases は削除できません。解放は released_at を入れてください');
END;

DROP TRIGGER import_origins_no_delete;
CREATE TRIGGER import_origins_no_delete
BEFORE DELETE ON import_origins
WHEN NOT EXISTS (SELECT 1 FROM purge_permits p WHERE p.node_id = OLD.node_id)
BEGIN
  SELECT RAISE(ABORT, 'import_origins は削除できません');
END;
