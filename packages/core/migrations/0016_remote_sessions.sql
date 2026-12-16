-- =============================================================================
-- 0016_remote_sessions: クラウドのセッション（Claude Code on the web）の id（decisions §29）
-- =============================================================================
-- claude.ai のクラウドのセッションは使い捨てのコンテナで動き、Synapstor の CLI もフックの資格情報も持たない。
-- 報告は claude.ai のコネクタ（OAuth の 1 主体）から届くので、並行するクラウドのセッションも、同じコネクタを使う
-- ふつうのチャットも、同じ actor・同じ端末名になる。端末名だけで行を拾うと別の作業が 1 行に混ざるため、
-- エージェントが自分のセッション id（session_...）を添え、それで行を見分ける。
-- 画面のリンク（https://claude.ai/code/<id>）はこの id からサーバー側の固定の形で組む（URL そのものは受けない）。
ALTER TABLE sessions ADD COLUMN remote_session_id TEXT
  CHECK (remote_session_id IS NULL OR (remote_session_id LIKE 'session\_%' ESCAPE '\' AND length(remote_session_id) BETWEEN 24 AND 72));
CREATE INDEX sessions_remote ON sessions (actor, remote_session_id, state);
