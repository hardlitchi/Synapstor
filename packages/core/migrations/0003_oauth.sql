-- =============================================================================
-- 0003_oauth: MCP の OAuth 2.1（Synapstor 自身が認可サーバーになる、decisions §14）
-- =============================================================================
-- Claude のカスタムコネクタのように、URL だけを渡されたクライアントが人の同意画面を経て
-- トークンを受け取れるようにする。静的な接続トークン（api_tokens）とは表を分ける。
-- 寿命・ローテーション・再利用の検知（同じ refresh token が 2 回来たら盗まれたとみなす）など、
-- 静的トークンには無い状態を持つため、api_tokens に列を足すより混ざらない方が読み違えにくい。
--
-- 秘密（認可コード・アクセストークン・リフレッシュトークン）は api_tokens と同じく SHA-256 だけを持つ。
-- 照合はアプリ側で timing-safe に行う。ここにある行（auth_events を除く）は版ではなく認証情報なので、
-- 期限切れのものは purge で消してよい（CLAUDE.md）。

-- -----------------------------------------------------------------------------
-- oauth_clients: 動的登録（RFC 7591）されたクライアント
-- -----------------------------------------------------------------------------
-- 公開クライアント（token_endpoint_auth_method = none）だけを受け付けるので、シークレットの列は持たない。
-- 秘密を持たないクライアントの身元は redirect_uri（許可リストと完全一致）と PKCE で担保する。
-- Client ID Metadata Document（client_id が URL）は、サーバーから任意の URL を取りに行くこと（SSRF）を
-- 避けるため、まだ受け付けない。後で許可リストのホストだけ取りに行く形で足すときのために、
-- 登録の種類（registration_type）の列だけ先に持っておく。
-- client_name は登録者の自己申告。同意画面ではそう明示する。
CREATE TABLE oauth_clients (
  client_id         TEXT PRIMARY KEY,
  registration_type TEXT NOT NULL DEFAULT 'dcr' CHECK (registration_type IN ('dcr')),
  client_name       TEXT,
  -- JSON 配列。登録時に許可リストと突き合わせ済みのものだけが入る
  redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris) AND json_type(redirect_uris) = 'array'),
  created_at    TEXT NOT NULL,
  -- 登録元の IP（信頼するプロキシを考慮した値）。登録の乱用を後から追えるように
  created_ip    TEXT
);
CREATE INDEX oauth_clients_created ON oauth_clients (created_at);

-- -----------------------------------------------------------------------------
-- oauth_grants: 認可コード 1 つの交換から始まるトークンの系列（family）
-- -----------------------------------------------------------------------------
-- リフレッシュトークンを入れ替えても、同じ系列の grant にぶら下げ続ける。Web の「接続中のアプリ」で
-- 取り消すとき、コードやリフレッシュトークンの再利用（盗用の兆候）を検知したときは grant ごと止め、
-- ぶら下がる全トークンを無効にする。
-- actor は同意画面で人が決めたエージェント名。人の役割にはしない（同意で人の権限を渡さない）。
CREATE TABLE oauth_grants (
  id             TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES oauth_clients (client_id),
  actor          TEXT NOT NULL CHECK (actor LIKE 'agent:%'),
  -- 空白区切り（synapstor.read synapstor.write）
  scope          TEXT NOT NULL,
  resource       TEXT NOT NULL,
  -- 同意した人。誰が許したかを後から辿れるように
  approved_by    TEXT NOT NULL CHECK (approved_by LIKE 'human:%'),
  created_at     TEXT NOT NULL,
  -- 系列の絶対期限。リフレッシュで延びるのはこれを超えない範囲だけ
  expires_at     TEXT NOT NULL,
  last_used_at   TEXT,
  revoked_at     TEXT,
  revoked_reason TEXT
);
CREATE INDEX oauth_grants_client ON oauth_grants (client_id);

-- -----------------------------------------------------------------------------
-- oauth_codes: 認可コード（1 回限り、寿命 60 秒）
-- -----------------------------------------------------------------------------
-- 交換に使われたら used_at と、そのとき作った grant_id を入れる。行をすぐ消さずに残すのは、
-- 同じコードがもう一度来たときに「どの grant を止めればよいか」を引くため（RFC 6749 §4.1.2）。
CREATE TABLE oauth_codes (
  code_sha256    TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES oauth_clients (client_id),
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource       TEXT NOT NULL,
  scope          TEXT NOT NULL,
  actor          TEXT NOT NULL CHECK (actor LIKE 'agent:%'),
  approved_by    TEXT NOT NULL CHECK (approved_by LIKE 'human:%'),
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  used_at        TEXT,
  grant_id       TEXT REFERENCES oauth_grants (id)
);
CREATE INDEX oauth_codes_expires ON oauth_codes (expires_at);

-- -----------------------------------------------------------------------------
-- oauth_tokens: アクセストークン（syn_at_）・リフレッシュトークン（syn_rt_）
-- -----------------------------------------------------------------------------
-- refresh は使うたびに新しいものへ入れ替える（ローテーション）。使ったものは used_at を入れて残し、
-- 期限までにもう一度来たら再利用とみなして grant ごと止める。access は期限まで使える。
CREATE TABLE oauth_tokens (
  token_sha256 TEXT PRIMARY KEY,
  grant_id     TEXT NOT NULL REFERENCES oauth_grants (id),
  kind         TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT,
  revoked_at   TEXT
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_expires ON oauth_tokens (expires_at);

-- -----------------------------------------------------------------------------
-- auth_events: 認証まわりの出来事（追記のみ）
-- -----------------------------------------------------------------------------
-- ログイン・同意・トークンの発行と再利用の検知などを残す。公開した serve は誰からでも叩かれうるので、
-- 「いつ・どこから・何が起きたか」を人が Web で確かめられるようにする。秘密（トークン・コード・チケット）は
-- 平文でもハッシュでも入れない（ハッシュでも、漏れた値との突き合わせに使えてしまうため）。
-- 監査記録なので書き換えはトリガで止める。削除は 90 日より古いものだけ許す（物理削除禁止の例外として
-- チームで決めたもの。公開した serve への総当たりで際限なく膨らませないため）。日時の比較は
-- 行と同じ ISO 8601（...T...Z）の文字列で行う。
CREATE TABLE auth_events (
  seq        INTEGER PRIMARY KEY,
  at         TEXT NOT NULL,
  kind       TEXT NOT NULL,
  -- ok / fail / warn（warn は盗用の兆候など、人に見てほしいもの）
  outcome    TEXT NOT NULL CHECK (outcome IN ('ok', 'fail', 'warn')),
  actor      TEXT,
  client_id  TEXT,
  ip         TEXT,
  user_agent TEXT,
  detail     TEXT
);
CREATE INDEX auth_events_at ON auth_events (at);

CREATE TRIGGER auth_events_no_update BEFORE UPDATE ON auth_events
BEGIN
  SELECT RAISE(ABORT, 'auth_events は追記のみです');
END;

CREATE TRIGGER auth_events_keep_90_days BEFORE DELETE ON auth_events
WHEN old.at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
BEGIN
  SELECT RAISE(ABORT, 'auth_events は 90 日を過ぎるまで消せません');
END;
