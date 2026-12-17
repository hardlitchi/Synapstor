-- =============================================================================
-- 0018_move_from_index: 古いパスから「どこへ移ったか」を引く索引（decisions §31）
-- =============================================================================
-- パスの転送は持たない（§23 の「同じパスに作り直す」問題と絡むため）。代わりに、古いパスで引いて
-- 見つからなかったときの NOT_FOUND に移動先を添える。移動は moved（直接の書き込み）と approved
-- （提案の承認、payload に from_path が入る）の 2 つの kind で記録されるので、両方を部分索引に入れる。
-- 式は core/src/db/change-log.ts の findLastMoveFrom の WHERE と一字一句同じにする（違うと索引が使われない）。
CREATE INDEX change_log_moved_from ON change_log (json_extract(payload, '$.from_path'), seq)
  WHERE kind IN ('moved', 'approved') AND payload IS NOT NULL;
