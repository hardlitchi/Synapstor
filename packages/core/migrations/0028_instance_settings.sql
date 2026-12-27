-- 0028_instance_settings: オーナーが Web で変えるインスタンスの設定（decisions §62、2026-12-27 利用者の依頼
-- 「MCPなどからアップロードできるファイルのサイズを、WebUI上で設定可能にしたい」）。
--
-- デザイン（/ops/design）や点検（/ops/health）のようにノードに置かなかったのは、上限はディスクとメモリを守る
-- 関所で、エージェントが書ける・提案できる場所に置くと、自分の上限を自分で緩める道になるため。
-- 環境変数にしなかったのは、変えるたびにホストに入って再起動が要るため（環境変数は「Web で決めていないときの既定」に残す）。
-- 既定に戻すときも行は消さず、値の中を null にする。いつ誰が何を変えたかは auth_events（settings.uploads）に残る。
CREATE TABLE instance_settings (
  key        TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL CHECK (json_valid(value)),
  updated_by TEXT NOT NULL CHECK (updated_by LIKE 'human:%'),
  updated_at TEXT NOT NULL
);
