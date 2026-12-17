-- 0022_file_purge_log: 添付の実体を Web から完全に消した記録（decisions §38）。
--
-- §22 では、添付の実体を消すのはホストの CLI（synapstor files purge）だけだった。2026-11-27 に利用者が
-- 「添付の削除」を求め、オーナーだけが Web から消せる形を選んだ。files の行は purged として残るが、
-- 行には「誰が・なぜ」が無く、認証の記録（auth_events）は 90 日で消える。ノードの「完全に消す」（0020 の purge_log）と
-- 同じ重さで後から辿れるよう、追記のみの墓標を足す。中身（バイト列）は持たない。持つと消したことにならない。
CREATE TABLE file_purge_log (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  -- files の行は消さないので参照できる。ただし墓標は files の行より長く残る前提で、名前などは写して持つ
  file_id         TEXT    NOT NULL REFERENCES files (id),
  name            TEXT    NOT NULL,
  sha256          TEXT    NOT NULL,
  size            INTEGER NOT NULL CHECK (size >= 0),
  kind            TEXT    NOT NULL,
  created_by      TEXT    NOT NULL,
  -- 同じ中身の別の行がまだ使っていれば実体は残る（0 = 残した）。消したつもりで残っていることを後から見分けるため
  removed_content INTEGER NOT NULL CHECK (removed_content IN (0, 1)),
  purged_by       TEXT    NOT NULL CHECK (purged_by LIKE 'human:%'),
  reason          TEXT    NOT NULL CHECK (length(trim(reason)) > 0),
  purged_at       TEXT    NOT NULL
);
CREATE INDEX file_purge_log_file ON file_purge_log (file_id);

CREATE TRIGGER file_purge_log_no_update BEFORE UPDATE ON file_purge_log
BEGIN
  SELECT RAISE(ABORT, 'file_purge_log は追記のみです');
END;

CREATE TRIGGER file_purge_log_no_delete BEFORE DELETE ON file_purge_log
BEGIN
  SELECT RAISE(ABORT, 'file_purge_log は削除できません');
END;
