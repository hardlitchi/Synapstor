-- =============================================================================
-- 0009_dashboard_enrichment: ダッシュボードのリッチ化（一時停止・外部プロジェクト・完了集計）
-- =============================================================================
-- 1. レート制限・トークン枯渇などによるセッションの一時停止（decisions §13）
--    一時停止は版管理しない sessions テーブルに持ち、再開時刻が来るまで liveness を 'paused' にする。
ALTER TABLE sessions ADD COLUMN paused_until TEXT;
ALTER TABLE sessions ADD COLUMN pause_reason TEXT CHECK (
  pause_reason IS NULL OR pause_reason IN ('rate_limit', 'token_quota', 'manual', 'waiting_review')
);

-- 2. プロジェクト別のアクティビティ集約（リポジトリ・外部プロジェクトの逆引き）
CREATE INDEX IF NOT EXISTS sessions_project_seen ON sessions (project_ref, last_seen_at);

-- 3. 完了タスク集計およびタグ結合の高速化
CREATE INDEX IF NOT EXISTS node_tags_tag_node ON node_tags (tag, node_id);
