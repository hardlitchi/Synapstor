-- synapstor:foreign-keys-off
-- =============================================================================
-- 0019_auto_merge: 承認時の自動マージ（decisions §33、adr 0021）
-- =============================================================================
-- 土台が古い提案でも、head と重ならなければ承認時に 3 方向マージして新しい版 M を積む。
-- このとき提案の版 P を applied にすると「applied の版はどれも一度は head だった」が崩れ、
-- 履歴の上では M の前の head が P を消したように見える（先祖返り）。そこで P には新しい state
-- `merged` を与え、reviews にはマージの結果の版（result_revision_id = M）を残す。
--
-- revisions.state と reviews.outcome の CHECK は列の定義の一部で、SQLite では ALTER で変えられない。
-- そのため SQLite の 12 手順（新しい表を作る → 全行を写す → 古い表を消す → 名前を替える →
-- 索引とトリガを張り直す）で作り直す。
--
-- 1 行目の指示で migrate.ts はトランザクションの外で foreign_keys を OFF にする。ON のままだと
-- DROP TABLE revisions が暗黙の DELETE を走らせ、nodes.head_revision_id・change_log・reviews・
-- import_origins からの参照で失敗する（トランザクションの中では PRAGMA foreign_keys が効かない）。
-- 参照の正しさはコミット前に migrate.ts が PRAGMA foreign_key_check で確かめ、1 行でも出たら戻す。
--
-- DROP TABLE は表に付いた索引とトリガも消すので、既存の索引（revisions_node_state・
-- revisions_proposed・revisions_idempotency・reviews_revision）とトリガ（revisions_append_only・
-- revisions_no_delete・reviews_no_update・reviews_no_delete）をこのファイルの中で全部張り直す。
-- 列は 0007（repos）と 0017（sponsor）で後から足したものも含め、元の表と同じ並びにする。

-- -----------------------------------------------------------------------------
-- revisions
-- -----------------------------------------------------------------------------
CREATE TABLE revisions_new (
  id                 TEXT    PRIMARY KEY,
  node_id            TEXT    NOT NULL REFERENCES nodes (id) DEFERRABLE INITIALLY DEFERRED,
  rev                INTEGER NOT NULL CHECK (rev >= 1),
  parent_revision_id TEXT    REFERENCES revisions (id),
  -- merged: 承認時に head へ 3 方向マージされた提案。中身は別の版（reviews.result_revision_id）に入る
  state              TEXT    NOT NULL CHECK (state IN ('applied', 'proposed', 'rejected', 'conflicted', 'merged')),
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
  repos              TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(repos)),
  sponsor            TEXT    CHECK (sponsor IS NULL OR sponsor LIKE 'human:%'),
  UNIQUE (node_id, rev)
);

INSERT INTO revisions_new (id, node_id, rev, parent_revision_id, state, path, kind, title, tldr, tags, status, relations,
                           protected, body, author, source, message, idempotency_key, created_at, repos, sponsor)
SELECT id, node_id, rev, parent_revision_id, state, path, kind, title, tldr, tags, status, relations,
       protected, body, author, source, message, idempotency_key, created_at, repos, sponsor
FROM revisions;

DROP TABLE revisions;
ALTER TABLE revisions_new RENAME TO revisions;

CREATE INDEX revisions_node_state ON revisions (node_id, state);
-- 受信箱（未処理の提案）を新しい順に引くため
CREATE INDEX revisions_proposed ON revisions (created_at) WHERE state = 'proposed';
-- 同じ作者が同じ key で二重に書いたら DB が弾く（アプリの検査をすり抜けたときの保険）
CREATE UNIQUE INDEX revisions_idempotency ON revisions (author, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 0017 と同じ全列比較。遷移先に merged を足しただけで、比べる列は 1 つも減らさない
-- （schema.test.ts が 0017 の列と照合する）。
CREATE TRIGGER revisions_append_only
BEFORE UPDATE ON revisions
WHEN NOT (
  OLD.state = 'proposed'
  AND NEW.state IN ('applied', 'rejected', 'conflicted', 'merged')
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

CREATE TRIGGER revisions_no_delete
BEFORE DELETE ON revisions
BEGIN
  SELECT RAISE(ABORT, 'revisions は削除できません');
END;

-- -----------------------------------------------------------------------------
-- reviews
-- -----------------------------------------------------------------------------
CREATE TABLE reviews_new (
  id                 TEXT PRIMARY KEY,
  revision_id        TEXT NOT NULL REFERENCES revisions (id),
  decision           TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  -- approve しても土台が head でなく、マージもできなければ conflicted になる
  outcome            TEXT NOT NULL CHECK (outcome IN ('applied', 'rejected', 'conflicted', 'merged')),
  reviewer           TEXT NOT NULL CHECK (reviewer LIKE 'human:%'),
  comment            TEXT,
  created_at         TEXT NOT NULL,
  -- merged のときだけ、マージで新しく積んだ版 M。人が承認した中身がどの版に入ったかを辿るため。
  -- 中身が既に head と同じで版を積まなかったときは NULL（当時の head を入れると、別メンバーのエージェントが
  -- 書いて誰もレビューしていない head まで、出所の注意書き（decisions §30）の上で「レビュー済み」に化けるため）
  result_revision_id TEXT REFERENCES revisions (id),
  CHECK (result_revision_id IS NULL OR outcome = 'merged')
);

INSERT INTO reviews_new (id, revision_id, decision, outcome, reviewer, comment, created_at, result_revision_id)
SELECT id, revision_id, decision, outcome, reviewer, comment, created_at, NULL
FROM reviews;

DROP TABLE reviews;
ALTER TABLE reviews_new RENAME TO reviews;

CREATE INDEX reviews_revision ON reviews (revision_id);
-- 「この版は人が承認した中身か」を result_revision_id からも引くため
CREATE INDEX reviews_result ON reviews (result_revision_id) WHERE result_revision_id IS NOT NULL;

CREATE TRIGGER reviews_no_update BEFORE UPDATE ON reviews
BEGIN
  SELECT RAISE(ABORT, 'reviews は追記のみです');
END;
CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews
BEGIN
  SELECT RAISE(ABORT, 'reviews は削除できません');
END;
