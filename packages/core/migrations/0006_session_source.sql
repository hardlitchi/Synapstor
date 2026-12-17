-- =============================================================================
-- 0006_session_source: セッションを誰が始めたかを持つ（decisions §13）
-- =============================================================================
-- エージェントに「report_status を呼んで」と頼むだけでは、呼び忘れたセッションがダッシュボードに出ない。
-- そこで MCP のツールを呼んだだけでも自動でセッションを作り（auto）、各クライアントのフックからも作る（hook）。
-- あとからエージェントが report_status の start を呼んだら、同じ端末・同じ作業者の auto / hook の
-- セッションを引き継いで report にする。引き継ぐ相手を見分けるために、始めかたを列で持つ。
--   report: エージェントが report_status で始めた（従来どおり。既存の行もこれ）
--   auto:   report_status 以外のツールを呼んだので、サーバーが代わりに始めた
--   hook:   クライアントのフック（synapstor hook）が始めた
-- 表示のためのラベルで、権限の判断には使わない。
ALTER TABLE sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'report' CHECK (source IN ('report', 'auto', 'hook'));

-- 「この作業者のこの端末の作業中のセッション」をツール呼び出しのたびに引くため
CREATE INDEX sessions_actor_active ON sessions (actor, state, last_seen_at);
