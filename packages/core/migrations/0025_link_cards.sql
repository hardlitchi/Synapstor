-- 0025_link_cards: リンクカード（decisions §48）の中身の控え。本文で URL だけの段落に出すサイト名・題名・説明。
--
-- 本文には焼き込まない（原文が正。取得のたびに版が積まれ、作者がサーバーの版ができ、人の spec では提案になるため）。
-- 版の外の表示用の控えで、forge_pulls（0015）と同じ扱い。キーは URL（フラグメントを落としたもの）で、
-- ノードには結び付けない（同じ URL を何か所に書いても取得は 1 回）。
--
-- 行を消すのは期限切れから日が経った控えだけ（期限切れの冪等キー・認証情報と同じ「時間で失効する控え」。
-- URL には秘密が混ざりうるので、ノードを完全に消した後に控えだけがいつまでも残らないようにする）。
-- 中身は外のページの文字で、信用しない。画面は文字だけで描く。
CREATE TABLE link_cards (
  url_key     TEXT PRIMARY KEY,
  url         TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('ok', 'failed', 'blocked')),
  provider    TEXT NOT NULL CHECK (provider IN ('og', 'x', 'youtube')),
  site_name   TEXT,
  title       TEXT,
  description TEXT,
  author      TEXT,
  error_code  TEXT,
  fetched_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE INDEX link_cards_expires ON link_cards (expires_at);
