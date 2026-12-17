-- =============================================================================
-- 0007_repos_and_leases: プロジェクトのリポジトリと、タスクのリース（decisions §13, §21）
-- =============================================================================
-- 複数のエージェントが同じ Synapstor でタスクを取り合うようになり、次の 2 つが足りなくなった。
--   1. report_status の project（git の remote）を、人が作った project ノードへ確実に寄せる手がかり。
--      これまでは `repo:` タグと `/projects/<slug>` の推測だけで、外れると別の project が自動で作られた。
--   2. 担当していたエージェントが落ちたタスクを、別のエージェントが引き継ぐ手段。
--      task は agent_owned なので、作成者以外の変更は提案になり、誰も解放できなかった。

-- -----------------------------------------------------------------------------
-- repos: project / app が持つリポジトリ（正規化したキーの JSON 配列）
-- -----------------------------------------------------------------------------
-- 版で管理する項目にする（誰がいつどのリポジトリを足したかを履歴に残すため）。
-- 既存の行は '[]' になり、これまでどおりタグと slug で引かれる。
ALTER TABLE nodes ADD COLUMN repos TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(repos) AND json_type(repos) = 'array');
ALTER TABLE revisions ADD COLUMN repos TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(repos));

-- 追記のみのトリガに repos を足す。列を足しただけでは、トリガが repos の書き換えを見逃すため
-- （ここで比べていない列は UPDATE で自由に変えられてしまう）。中身は 0001 と同じで、repos の行だけが増える。
DROP TRIGGER revisions_append_only;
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
  AND NEW.repos IS OLD.repos
  AND NEW.author IS OLD.author
  AND NEW.source IS OLD.source
  AND NEW.message IS OLD.message
  AND NEW.idempotency_key IS OLD.idempotency_key
  AND NEW.created_at IS OLD.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'revisions は追記のみです（変えてよいのは提案の state 遷移だけ）');
END;

-- node_repos: head から導く索引（relations / node_tags と同じく、head が変わるたびに作り直す）。
-- repo_key を主キーにして、1 つのリポジトリが生きている 2 つのノードに属さないことを DB で保証する
-- （属していると report_status がどちらへ寄せるか決められない）。保管済みのノードの行は消す。
CREATE TABLE node_repos (
  repo_key TEXT PRIMARY KEY,
  node_id  TEXT NOT NULL REFERENCES nodes (id)
);
CREATE INDEX node_repos_node ON node_repos (node_id);

-- -----------------------------------------------------------------------------
-- task_leases: タスクの担当（どのセッションが、いつまで）
-- -----------------------------------------------------------------------------
-- 版にはしない。延長は数分おきに来るので、全文スナップショットで積むと revisions が無意味に膨らむ
-- （sessions と同じ理由）。担当が替わったとき（取得・引き継ぎ・解放）だけ、core がノードに版を 1 つ積む。
--
-- 1 タスク 1 行で、取得のたびに上書きする。解放は released_at を入れるだけで行は消さない
-- （物理削除をしない約束。誰が最後に持っていたかも残る）。
-- 「空いている」は released_at がある・expires_at を過ぎた・担当セッションが ended のどれか。
-- 判定を列に持たず毎回 sessions と突き合わせるのは、セッションの終了（end と、2 時間の無報告での
-- 自動終了）のたびにリースを書き換えずに済ませるため。
CREATE TABLE task_leases (
  node_id     TEXT    PRIMARY KEY REFERENCES nodes (id),
  session_id  TEXT    NOT NULL REFERENCES sessions (id),
  actor       TEXT    NOT NULL,
  -- 延長するときに、取得したときと同じ長さだけ伸ばすため
  lease_ms    INTEGER NOT NULL CHECK (lease_ms > 0),
  claimed_at  TEXT    NOT NULL,
  renewed_at  TEXT    NOT NULL,
  expires_at  TEXT    NOT NULL,
  released_at TEXT,
  released_by TEXT
);
-- report_status の update で、そのセッションが持つリースをまとめて延長するため
CREATE INDEX task_leases_session ON task_leases (session_id);

CREATE TRIGGER task_leases_no_delete
BEFORE DELETE ON task_leases
BEGIN
  SELECT RAISE(ABORT, 'task_leases は削除できません。解放は released_at を入れてください');
END;
