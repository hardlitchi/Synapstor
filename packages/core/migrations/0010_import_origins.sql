-- =============================================================================
-- 0010_import_origins: 取り込んだノードの出所（decisions §26、docs/design/sharing.md §3）
-- =============================================================================
-- 共有のバンドル（.synapstor.zip）や .md から取り込むと、id は受け手が振り直す（送り手の ULID を
-- そのまま使うと「同じ id なら同じノード」が DB をまたいで崩れるため）。それでも同じバンドルを
-- 取り込み直したときに「そのノードの更新」と分かるよう、送り手の id と rev をここに残す。
--
-- 取り込み 1 回で書いた版 1 つにつき 1 行。追記のみ（版と同じく、いつ・誰が・どのファイルから
-- 入れたかを後から辿れるようにする）。再取り込みの照合は origin_id の最新の行を見る。
-- 行があるノードは「取り込んだノード」で、MCP の fetch_node は本文を非信頼データとして示す。
CREATE TABLE import_origins (
  id             TEXT PRIMARY KEY,
  node_id        TEXT NOT NULL REFERENCES nodes (id),
  -- この取り込みで書いた版（作成なら rev 1 の版）
  revision_id    TEXT NOT NULL REFERENCES revisions (id),
  -- 送り手のノードの id。frontmatter に id の無い .md から入れたときは NULL（照合はパスだけになる）
  origin_id      TEXT,
  origin_rev     INTEGER CHECK (origin_rev IS NULL OR origin_rev >= 1),
  origin_path    TEXT,
  -- 取り込んだファイルの名前（`foo.synapstor.zip` / `a.md`）。中のエントリ名は入れない
  source_name    TEXT NOT NULL CHECK (length(source_name) BETWEEN 1 AND 300),
  -- 送り手が書いた表示名（bundle.json の exported_by）。本人確認ではない
  exported_by    TEXT,
  -- アップロードと選択の sha256（ImportPlan.sha256）。同じ取り込みでまとめて入った行を束ねる
  upload_sha256  TEXT NOT NULL CHECK (length(upload_sha256) = 64),
  imported_by    TEXT NOT NULL,
  imported_at    TEXT NOT NULL
);
CREATE INDEX import_origins_origin ON import_origins (origin_id, imported_at);
CREATE INDEX import_origins_node ON import_origins (node_id);

CREATE TRIGGER import_origins_append_only
BEFORE UPDATE ON import_origins
BEGIN
  SELECT RAISE(ABORT, 'import_origins は追記のみです（取り込み直しは新しい行で記録する）');
END;

CREATE TRIGGER import_origins_no_delete
BEFORE DELETE ON import_origins
BEGIN
  SELECT RAISE(ABORT, 'import_origins は削除できません');
END;
