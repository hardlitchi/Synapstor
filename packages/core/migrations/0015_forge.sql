-- =============================================================================
-- 0015_forge: フォージ（GitHub・GitLab・Forgejo）の PR / MR と CI の写し（decisions §29 の第 2 段）
-- =============================================================================
-- serve が、運用者が設定したフォージだけを読み取り専用のトークンでポーリングして写す。正はフォージにあり、
-- ここは表示のための写しなので版管理しない（sessions・worktrees と同じ）。取り直したら上書きする。
-- トークンはここにも、ほかのどのテーブルにも持たない（設定のファイルから起動時に読むだけ）。
--
-- 題名・ブランチ名・作者名はフォージの他人が書ける文字列なので、ノードの本文・tldr・タグには入れない。
-- 行は消さない（閉じた PR も state を変えて残す。消すと「いつ閉じたか」が分からなくなるため）。

-- リポジトリごとの取り込みの様子（最後に成功した時刻と、最後の失敗）
CREATE TABLE forge_repos (
  repo_key   TEXT PRIMARY KEY CHECK (length(repo_key) BETWEEN 1 AND 300),
  forge_id   TEXT NOT NULL CHECK (length(forge_id) BETWEEN 1 AND 40),
  fetched_at TEXT,
  -- 画面に出す短い日本語。応答の本文・トークン・URL のクエリは入れない
  error      TEXT CHECK (error IS NULL OR length(error) <= 300),
  checked_at TEXT NOT NULL
);

CREATE TABLE forge_pulls (
  repo_key      TEXT    NOT NULL,
  number        INTEGER NOT NULL CHECK (number > 0),
  state         TEXT    NOT NULL CHECK (state IN ('open', 'merged', 'closed')),
  draft         INTEGER NOT NULL DEFAULT 0 CHECK (draft IN (0, 1)),
  title         TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  source_branch TEXT    CHECK (source_branch IS NULL OR length(source_branch) BETWEEN 1 AND 255),
  target_branch TEXT    CHECK (target_branch IS NULL OR length(target_branch) BETWEEN 1 AND 255),
  head_sha      TEXT    CHECK (head_sha IS NULL OR length(head_sha) BETWEEN 7 AND 64),
  author        TEXT    CHECK (author IS NULL OR length(author) BETWEEN 1 AND 100),
  -- head の CI をまとめたもの。CI が無い・読めないときは NULL
  ci            TEXT    CHECK (ci IS NULL OR ci IN ('success', 'failure', 'pending')),
  updated_at    TEXT    NOT NULL,
  fetched_at    TEXT    NOT NULL,
  PRIMARY KEY (repo_key, number)
);
-- 作業コピーのブランチから PR を引くため
CREATE INDEX forge_pulls_branch ON forge_pulls (repo_key, source_branch);
CREATE INDEX forge_pulls_state ON forge_pulls (state, updated_at);

CREATE TRIGGER forge_repos_no_delete BEFORE DELETE ON forge_repos
BEGIN
  SELECT RAISE(ABORT, 'forge_repos は削除できません');
END;
CREATE TRIGGER forge_pulls_no_delete BEFORE DELETE ON forge_pulls
BEGIN
  SELECT RAISE(ABORT, 'forge_pulls は削除できません。閉じた PR は state を変えてください');
END;
