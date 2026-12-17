-- =============================================================================
-- 0013_files_metadata_kept: 「位置情報などが残っている」印を、剥がしたかどうかで付け直す
-- =============================================================================
-- これまでは種類ごとに手で印を付けていて、剥がす処理の無い GIF・音声・PDF の一部・ダウンロード専用が
-- metadata_kept = 0（消した扱い）になっていた。実際に剥がしているのは JPEG・PNG・WebP だけ
-- （core/src/files/strip.ts）なので、それ以外はすべて 1 にそろえる。新しく上げるものは sniff.ts が
-- 同じ規則（strip が無ければ 1）で付ける。
--
-- mime で決めてよいのは、mime がサーバーが中身から決めたもので（0008）、JPEG・PNG・WebP は
-- 上げたときに必ず剥がしてから保存している（剥がせないものは受け付けずに断る）ため。
-- 0 → 1 の向きにしか動かさない: 1 → 0 は「消えている」と言い張ることになり、間違えたときの害が大きい。
--
-- files_immutable は metadata_kept の書き換えを止めているので、この 1 回に限って外して付け直す。
-- トランザクションの中で流れる（migrate.ts）ので、トリガが無い瞬間に他の書き込みが割り込むことはない。
DROP TRIGGER files_immutable;

UPDATE files
SET metadata_kept = 1
WHERE metadata_kept = 0
  AND mime NOT IN ('image/jpeg', 'image/png', 'image/webp');

-- 0008 と同じ定義で戻す（中身と出どころは書き換えさせない）
CREATE TRIGGER files_immutable BEFORE UPDATE OF id, sha256, size, mime, kind, name, width, height, metadata_kept, created_by, created_at ON files
BEGIN
  SELECT RAISE(ABORT, 'files の中身と出どころは書き換えられません（差し替えは新しく上げる）');
END;
