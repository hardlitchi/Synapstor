-- 0023_node_pins: 人が状況画面に置くピン（decisions §45、2026-12-03 利用者の判断「今回ピンも入れる」）。
--
-- ピンは「いま気にしているノード」を人ごとに状況画面へ出す目印で、ノードの中身ではない。タグ（pin:）に
-- しなかったのは、置くたびに版が積まれて rev が進み、作業中のエージェントが REVISION_CONFLICT になり、
-- 人の spec では提案になってしまうため。similarity_dismissals（0012）と同じく人の操作の記録で、
-- 派生の索引ではない（作り直しで消さない）。外す（DELETE）のは目印を外すだけで、ナレッジの削除ではない。
CREATE TABLE node_pins (
  actor      TEXT NOT NULL CHECK (actor LIKE 'human:%'),
  node_id    TEXT NOT NULL REFERENCES nodes (id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (actor, node_id)
);
CREATE INDEX node_pins_node ON node_pins (node_id);
