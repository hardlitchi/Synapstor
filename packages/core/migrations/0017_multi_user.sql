-- =============================================================================
-- 0017_multi_user: マルチユーザーとチームのナレッジベース（decisions §30）
-- =============================================================================
-- 1 インスタンスを複数の人間メンバーと各自のエージェント群で共有するための最小の拡張。
--
-- 1. users: 人間メンバーの台帳。パスワードや TOTP は持たず（パスキー主義 §14）、
--    招待・停止（一括失効）・メンバー絞り込みの根として使う。物理削除はトリガで止める。
-- 2. api_tokens.issued_by: エージェントトークンをどの人間が発行したか（oauth_grants.approved_by と対称）。
-- 3. nodes.sponsor / revisions.sponsor: 誰の配下の書き込みか（human:<name>）。
--    Actor 文字列を `.` で分割してオーナーを推測すると、既存の agent:claude-code.macbook や
--    `.` を含む名前で破綻するため、所有権の正本は列として持つ。

-- -----------------------------------------------------------------------------
-- users: 人間メンバーの台帳
-- -----------------------------------------------------------------------------
CREATE TABLE users (
  actor        TEXT PRIMARY KEY CHECK (actor LIKE 'human:%'),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 64),
  role         TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at   TEXT NOT NULL,
  created_by   TEXT NOT NULL CHECK (created_by LIKE 'human:%'),
  suspended_at TEXT,
  CHECK ((status = 'suspended') = (suspended_at IS NOT NULL))
);
CREATE INDEX users_status_role ON users (status, role);

CREATE TRIGGER users_no_delete
BEFORE DELETE ON users
BEGIN
  SELECT RAISE(ABORT, 'users は物理削除できません。停止は status = suspended を使ってください');
END;

-- 既存の DB に記録されている human:<name> を初期オーナーとして台帳へ引き継ぐ
INSERT OR IGNORE INTO users (actor, display_name, role, status, created_at, created_by, suspended_at)
SELECT actor, substr(actor, 7), 'owner', 'active', MIN(at), actor, NULL
FROM (
  SELECT actor, created_at AS at FROM webauthn_credentials WHERE actor LIKE 'human:%'
  UNION ALL
  SELECT actor, created_at AS at FROM web_sessions WHERE actor LIKE 'human:%'
  UNION ALL
  SELECT actor, created_at AS at FROM api_tokens WHERE actor LIKE 'human:%'
  UNION ALL
  SELECT author AS actor, created_at AS at FROM revisions WHERE author LIKE 'human:%'
)
WHERE length(substr(actor, 7)) BETWEEN 1 AND 64
GROUP BY actor;

-- -----------------------------------------------------------------------------
-- api_tokens.issued_by: トークンを発行した人間（oauth_grants.approved_by と対称）
-- -----------------------------------------------------------------------------
ALTER TABLE api_tokens ADD COLUMN issued_by TEXT CHECK (issued_by IS NULL OR issued_by LIKE 'human:%');
CREATE INDEX api_tokens_issued_by ON api_tokens (issued_by);

UPDATE api_tokens SET issued_by = actor WHERE role = 'human' AND issued_by IS NULL;

-- -----------------------------------------------------------------------------
-- nodes.sponsor / revisions.sponsor: 責任主体（スポンサーの人間）
-- -----------------------------------------------------------------------------
ALTER TABLE nodes ADD COLUMN sponsor TEXT CHECK (sponsor IS NULL OR sponsor LIKE 'human:%');
ALTER TABLE revisions ADD COLUMN sponsor TEXT CHECK (sponsor IS NULL OR sponsor LIKE 'human:%');
CREATE INDEX nodes_sponsor ON nodes (sponsor);

UPDATE nodes SET sponsor = created_by WHERE sponsor IS NULL AND created_by LIKE 'human:%';

-- 既存の revisions 行（state = 'applied' 等）に sponsor を埋めるため、先にトリガを外してから UPDATE し、
-- 直後に sponsor の不変検査を加えたトリガを張り直す。
DROP TRIGGER revisions_append_only;

UPDATE revisions SET sponsor = author WHERE sponsor IS NULL AND author LIKE 'human:%';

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
  AND NEW.sponsor IS OLD.sponsor
  AND NEW.source IS OLD.source
  AND NEW.message IS OLD.message
  AND NEW.idempotency_key IS OLD.idempotency_key
  AND NEW.created_at IS OLD.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'revisions は追記のみです（変えてよいのは提案の state 遷移だけ）');
END;
