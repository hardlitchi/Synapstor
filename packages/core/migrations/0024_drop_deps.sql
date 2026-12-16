-- 0024_drop_deps: 構成図の索引（0021_deps の dep_*）を外す（decisions §46、2026-12-03 利用者の判断「引退して mermaid だけにする」）。
--
-- dep_* は kind architecture の本文の ```deps から導いた索引で、正は本文（版に残る）にある。だから表ごと落としても
-- 失うものは無い（本文と版はそのまま）。0021 は適用済みなので書き換えず、ここで DROP する。
-- 索引は表と一緒に消えるが、明示して落とす順を読み手に見せる。
DROP INDEX IF EXISTS dep_edges_src_ref;
DROP INDEX IF EXISTS dep_edges_dst_ref;
DROP INDEX IF EXISTS dep_edges_src;
DROP INDEX IF EXISTS dep_edges_dst;
DROP INDEX IF EXISTS dep_component_repos_repo;
DROP TABLE IF EXISTS dep_edges;
DROP TABLE IF EXISTS dep_component_repos;
DROP TABLE IF EXISTS dep_ports;
DROP TABLE IF EXISTS dep_components;
