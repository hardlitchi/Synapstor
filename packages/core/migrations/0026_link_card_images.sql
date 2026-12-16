-- 0026_link_card_images: リンクカードの画像（decisions §48 の 2026-12-07 の追記、利用者の要望「投稿に添付されている写真や動画も一緒に表示」）。
--
-- images は置き場（link-card-images/<sha256>）に置いた画像の JSON 配列 [{sha256, mime, width, height}]（最大 4 枚）。
-- 画像そのものは DB に入れない（控えの表を軽く保ち、配るときはファイルから読む）。media は投稿の中身の種類で、
-- video のときは画像が動画の表紙で、画面は ▶ を重ねて元のサイトへ送る（動画そのものは保存しない）。
-- どちらも NULL 許容（今ある行・画像の無いページ）。
ALTER TABLE link_cards ADD COLUMN images TEXT;
ALTER TABLE link_cards ADD COLUMN media TEXT CHECK (media IS NULL OR media IN ('photo', 'video'));
