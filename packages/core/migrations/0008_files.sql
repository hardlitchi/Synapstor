-- =============================================================================
-- 0008_files: 添付ファイル（decisions §22）
-- =============================================================================
-- 画像・動画・音声・PDF などを本文から指せるようにする。本体は DB に入れず、
-- /data/.synapstor/files/<sha256 の先頭 2 字>/<sha256> に内容アドレスで置く。
-- DB に BLOB で持つと、VACUUM INTO のバックアップが毎回全量になり、WAL とメモリも膨らむため。
-- ここには「どれが、誰に、いつ上げられ、いま見せてよいか」だけを持つ。

-- -----------------------------------------------------------------------------
-- files: 添付の行（1 回のアップロード = 1 行。中身は変えない）
-- -----------------------------------------------------------------------------
-- 同じ中身を別々に上げると、行は 2 つ・実体は 1 つ（sha256 が同じ）になる。行を分けるのは、
-- 名前・上げた人・保管の状態がアップロードごとに違うため。
-- mime と kind はサーバーが中身（先頭のバイト列）から決めたもの。上げた人の申告は残さない。
CREATE TABLE files (
  id             TEXT PRIMARY KEY,
  sha256         TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size           INTEGER NOT NULL CHECK (size >= 0),
  mime           TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'pdf', 'download')),
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  width          INTEGER,
  height         INTEGER,
  -- 位置情報などを剥がせない種類（AVIF・動画など）。画面で注意を出すための印
  metadata_kept  INTEGER NOT NULL DEFAULT 0 CHECK (metadata_kept IN (0, 1)),
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  -- archived: 一覧から外す（本文からは引き続き見える）。purged: ホストの CLI で実体ごと消した
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'purged')),
  status_changed_at TEXT
);
CREATE INDEX files_sha256 ON files (sha256);
CREATE INDEX files_created_at ON files (created_at);

-- 行は消さない（§6）。誤って上げたものを本当に消すときも、実体だけを消して行は purged で残す
-- （いつ・誰が上げたものを消したかを辿れるように）。
CREATE TRIGGER files_no_delete BEFORE DELETE ON files
BEGIN
  SELECT RAISE(ABORT, 'files は物理削除できません（保管は status = archived、実体の削除は synapstor files purge）');
END;

-- 中身と出どころは書き換えさせない。変わってよいのは状態だけ
CREATE TRIGGER files_immutable BEFORE UPDATE OF id, sha256, size, mime, kind, name, width, height, metadata_kept, created_by, created_at ON files
BEGIN
  SELECT RAISE(ABORT, 'files の中身と出どころは書き換えられません（差し替えは新しく上げる）');
END;

-- purged は戻さない。実体がもう無いので、戻すと「あるはずのファイルが無い」行ができる
CREATE TRIGGER files_no_unpurge BEFORE UPDATE OF status ON files
WHEN old.status = 'purged' AND new.status <> 'purged'
BEGIN
  SELECT RAISE(ABORT, '実体を消した添付は戻せません');
END;

-- -----------------------------------------------------------------------------
-- node_files: head の本文が指している添付（relations と同じく head から導く索引）
-- -----------------------------------------------------------------------------
-- 「このノードの添付」はここから引く。上げたときに指定したノードを正にしないのは、
-- エージェントが人の spec や保護されたノードの横に任意のファイルを並べられてしまうため
-- （本文を変えるには、そのノードのガバナンス＝提案と承認を通る）。
-- file_id に外部キーを張らないのは、本文がまだ無い id（他の Synapstor からの写しなど）を指すこともあるため。
CREATE TABLE node_files (
  node_id TEXT NOT NULL REFERENCES nodes (id),
  file_id TEXT NOT NULL,
  PRIMARY KEY (node_id, file_id)
);
CREATE INDEX node_files_file ON node_files (file_id);

-- 既存のノードの索引は作らない。添付はこの版から始まるので、これまでの本文が /files/<id> を指していることは無い。
