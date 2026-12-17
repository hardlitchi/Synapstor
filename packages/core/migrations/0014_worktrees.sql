-- =============================================================================
-- 0014_worktrees: 端末上の作業コピーと、セッションとの結び付き（decisions §29）
-- =============================================================================
-- 「どの端末のどのフォルダで、どのリポジトリのどのブランチを触っているか」はフォージには無く、
-- 端末の git にしか無い。そこで synapstor hook が git から読んだ状態を report_status に添えて送り、
-- ここに上書きで持つ。sessions と同じく版管理しない（数分おきに変わる値を全文スナップショットで積むと
-- revisions が無意味に膨らむため。正は端末の git にあり、ここは写しにすぎない）。
--
-- 送ってくるのは数と名前だけ。絶対パス・ファイル名・差分・コミットメッセージは持たない。
-- id は端末が作る salt 付きのパスのハッシュに端末名を混ぜたもので、パスを割り出せない。
--
-- リポジトリの軸は node_repos.repo_key（0007）と同じ normalizeRepoKey のキー。ここから project を
-- 自動で決めて repos に足すことはしない（repos は人が決める、decisions §21）。
CREATE TABLE worktrees (
  id            TEXT    PRIMARY KEY CHECK (length(id) = 32),
  host          TEXT    CHECK (host IS NULL OR length(host) BETWEEN 1 AND 40),
  -- remote の無いリポジトリは NULL
  repo_key      TEXT    CHECK (repo_key IS NULL OR length(repo_key) BETWEEN 1 AND 300),
  label         TEXT    NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  -- detached HEAD なら NULL
  branch        TEXT    CHECK (branch IS NULL OR length(branch) BETWEEN 1 AND 255),
  head          TEXT    CHECK (head IS NULL OR length(head) BETWEEN 7 AND 64),
  upstream      TEXT    CHECK (upstream IS NULL OR length(upstream) BETWEEN 1 AND 255),
  -- upstream と比べた数。端末は fetch しないので、behind は「最後に fetch した時点の」遅れ
  ahead         INTEGER CHECK (ahead IS NULL OR ahead >= 0),
  behind        INTEGER CHECK (behind IS NULL OR behind >= 0),
  -- 変更のある追跡中のファイルの数。読めなかった（リポジトリの設定が外部コマンドを起動しうる）ときは NULL
  dirty         INTEGER CHECK (dirty IS NULL OR dirty >= 0),
  last_actor    TEXT    NOT NULL,
  first_seen_at TEXT    NOT NULL,
  last_seen_at  TEXT    NOT NULL,
  -- 人が「片付け済み」にした時刻。物理削除の代わり。また報告が来たら NULL に戻す（使われている作業コピーを隠さない）
  gone_at       TEXT
);
CREATE INDEX worktrees_repo_seen ON worktrees (repo_key, last_seen_at);
CREATE INDEX worktrees_host_seen ON worktrees (host, last_seen_at);

CREATE TRIGGER worktrees_no_delete
BEFORE DELETE ON worktrees
BEGIN
  SELECT RAISE(ABORT, 'worktrees は削除できません。片付けは gone_at を入れてください');
END;

-- セッションがどの作業コピーでの作業か。表示と、タスク（task_leases.session_id）から作業コピーを引くために使う
ALTER TABLE sessions ADD COLUMN worktree_id TEXT REFERENCES worktrees (id);
CREATE INDEX sessions_worktree ON sessions (worktree_id, state);
