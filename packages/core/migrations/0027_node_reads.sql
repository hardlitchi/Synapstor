-- 0027_node_reads: ノードが誰に何回読まれたか（decisions §57、2026-12-15 利用者の依頼「参照・変更回数を
-- ユーザーやエージェント毎にカウントし、忘れられたノードを明らかに」）。
--
-- 変更の回数は revisions（author・created_at）から数えられるので持たない。読んだことはどこにも残らないので、
-- ここに日ごとの集計で持つ。1 回ごとの行にしなかったのは、エージェントが同じノードを何度も読むと行が際限なく
-- 増えるのと、知りたいのは「いつ・何回」くらいで、どの節を読んだかではないため。
-- 同じ人・同じノードを 30 分以内に読み直しても数えない（last_at で判定）。続きのページ（offset）や
-- 画面の開き直しで水増しされると、「よく読まれる」の順位が意味を失うため。
-- ノードの中身でも版でもなく、change_log にも載せない（ミラー・同期・バンドルの対象外で、インスタンスの中だけ）。
-- 派生の索引ではないので作り直しでは消さない。消えるのは完全に消す（0020）ときだけ。
CREATE TABLE node_reads (
  node_id  TEXT    NOT NULL REFERENCES nodes (id),
  actor    TEXT    NOT NULL,
  day      TEXT    NOT NULL CHECK (length(day) = 10),
  count    INTEGER NOT NULL CHECK (count >= 1),
  first_at TEXT    NOT NULL,
  last_at  TEXT    NOT NULL,
  PRIMARY KEY (node_id, actor, day)
);
-- 期間での集計（GET /api/usage）は日付で絞る
CREATE INDEX node_reads_day ON node_reads (day);
