-- =============================================================================
-- 0004_webauthn: 人のログインをパスキー（WebAuthn）にする（decisions §14）
-- =============================================================================
-- Web を外（リバースプロキシ越しのインターネット）に出すと、1 回限りのログイン URL だけでは
-- 「URL を出せるのはホストにいる人だけ」という前提で守るしかない。外からのログインはパスキーに限り、
-- チケットは初期設定と復旧（パスキーを無くした）にだけ使う。パスワードと TOTP は持たない
-- （総当たりとフィッシングの的を増やさないため）。

-- -----------------------------------------------------------------------------
-- webauthn_credentials: 登録したパスキー
-- -----------------------------------------------------------------------------
-- 公開鍵だけを持つ。漏れてもそこからログインはできないが、取り消し（status = 'revoked'）の記録と
-- 「いつ・どれで入ったか」を後から辿れるよう、行は消さない（物理削除はトリガで止める）。
-- public_key は COSE 形式を base64url の文字列で持つ。BLOB にしないのは、better-sqlite3（Buffer）と
-- node:sqlite（Uint8Array）で読み出しの型が変わり、比較や JSON 化で取り違えやすいため。
CREATE TABLE webauthn_credentials (
  id            TEXT PRIMARY KEY,
  actor         TEXT NOT NULL CHECK (actor LIKE 'human:%'),
  -- 認証器が決める ID（base64url）。ログインの応答はこれで行を引く
  credential_id TEXT NOT NULL UNIQUE CHECK (length(credential_id) BETWEEN 1 AND 1366),
  public_key    TEXT NOT NULL,
  -- 署名カウンタ。増えなかったら複製された認証器を疑う（0 のままの認証器もある）
  counter       INTEGER NOT NULL DEFAULT 0 CHECK (counter >= 0),
  -- JSON 配列（internal / hybrid / usb など）。ログインのときにブラウザへの手がかりとして返す
  transports    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(transports) AND json_type(transports) = 'array'),
  -- WebAuthn の user.id（base64url）。同じ人の 2 本目以降も同じ値にし、認証器の中で別人に見えないようにする
  user_handle   TEXT NOT NULL,
  -- 人が付ける名前（「iPhone」「仕事の PC」）。取り消すときに見分けるため
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  -- 同期されるパスキー（iCloud キーチェーン・Google パスワードマネージャー）か。画面の表示だけに使う
  backed_up     INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at    TEXT NOT NULL,
  last_used_at  TEXT,
  revoked_at    TEXT,
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE INDEX webauthn_credentials_status ON webauthn_credentials (status, created_at);

CREATE TRIGGER webauthn_credentials_no_delete BEFORE DELETE ON webauthn_credentials
BEGIN
  SELECT RAISE(ABORT, 'webauthn_credentials は消せません（取り消しは status = revoked）');
END;

-- 鍵そのものと持ち主は後から変えさせない。変わってよいのは名前・カウンタ・使った日時・取り消しだけ
CREATE TRIGGER webauthn_credentials_immutable BEFORE UPDATE OF id, actor, credential_id, public_key, user_handle, created_at ON webauthn_credentials
BEGIN
  SELECT RAISE(ABORT, 'webauthn_credentials の鍵と持ち主は書き換えられません');
END;

-- 取り消したパスキーを生き返らせない。無くした端末が後で見つかっても、登録し直してもらう
CREATE TRIGGER webauthn_credentials_no_unrevoke BEFORE UPDATE OF status ON webauthn_credentials
WHEN old.status = 'revoked'
BEGIN
  SELECT RAISE(ABORT, '取り消したパスキーは戻せません');
END;

-- カウンタは戻さない。戻せると、複製の検知（カウンタが増えない応答を拒む）をすり抜けられるため
CREATE TRIGGER webauthn_credentials_counter_forward BEFORE UPDATE OF counter ON webauthn_credentials
WHEN new.counter < old.counter
BEGIN
  SELECT RAISE(ABORT, 'パスキーの署名カウンタは減らせません');
END;

-- -----------------------------------------------------------------------------
-- web_sessions: 用途と、どのパスキーで入ったか
-- -----------------------------------------------------------------------------
-- scope = 'enroll' は、外からチケットで入った直後のセッション。パスキーの登録しかできない。
-- チケットの URL は経路やブラウザの履歴に残りうるので、外から使えたとしても、それだけでナレッジや
-- 承認には届かないようにする。登録を終えたら 'full' に上げる。
-- credential_id はパスキーで入ったセッションの、そのパスキー（webauthn_credentials.id）。
-- パスキーを取り消したとき、それで入ったセッションも一緒に終わらせるため。
ALTER TABLE web_sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('full', 'enroll'));
ALTER TABLE web_sessions ADD COLUMN credential_id TEXT REFERENCES webauthn_credentials (id);
CREATE INDEX web_sessions_credential ON web_sessions (credential_id);
