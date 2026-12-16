-- =============================================================================
-- 0005_hosts: 作業がどの端末（サーバー・PC）で動いているかを持つ（decisions §13）
-- =============================================================================
-- 1 つの Synapstor に複数の端末のエージェントがつながると、ダッシュボードで「どの機械の作業か」が
-- 分からなくなる。actor（誰か）と vendor（どの製品か）とは別の軸なので、列を分けて持つ。
-- どちらも表示と絞り込みのためのラベルで、権限の判断には使わない（作者は引き続きトークンから決める）。

-- 接続トークンに結び付いた端末名。`synapstor connect` で発行したトークンに入り、
-- report_status で host を省いたときの既定値になる
ALTER TABLE api_tokens ADD COLUMN host TEXT CHECK (host IS NULL OR length(host) BETWEEN 1 AND 40);

-- セッションを始めた端末。始めたときに決め、あとから変えない（別の端末へ移ったら別のセッション）
ALTER TABLE sessions ADD COLUMN host TEXT CHECK (host IS NULL OR length(host) BETWEEN 1 AND 40);
CREATE INDEX sessions_host_seen ON sessions (host, last_seen_at);
