// 適用済みのマイグレーションが書き換えられていないことを SHA-256 の固定表で確かめる。
// 本番 DB はファイルの版を再実行しないので、中身を変えると既存と新規で DB の形が食い違うため。
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const dir = new URL('../../migrations/', import.meta.url)

/** 新しい番号のファイルを足したら、ここへ追記だけする。既存の値は変えない。 */
const CHECKSUMS: Record<string, string> = {
  '0001_init.sql': '4ae6a0bcc7445922d4a413bb66aa196882ebbacfd804c42fc9958968ed8d1f48',
  '0002_link_targets.sql': '7f756fe96d66a50c678d91b2b939dff312ba6916b5c93043b9d8cb19d5b5f645',
  '0003_oauth.sql': 'd602a84c5a149b6bc6c22f43aa549edbd53f39519d48719e2a5d5fa8f565441b',
  '0004_webauthn.sql': 'd5dbde5481c641f87fd9822f6f4103000b933227a5eecaced9b9027509b904cb',
  '0005_hosts.sql': 'cbb16e98ecd4364b0cd85016fa52d9294dfbcdc476673add05cbc67731dd44ec',
  '0006_session_source.sql': 'ffe1dc9d44d5865385c7874042ce64025ea3b0b250f9662c6a42955270540a65',
  '0007_repos_and_leases.sql': 'eb01aff0547ff839a34ccb8631276828ac847e1ac3e13f95b584a42b3806cef1',
  '0008_files.sql': '76ef896d2ec861464d7e46cc1bfffbca4b32378e65e636682766dde83f22df4c',
  '0009_dashboard_enrichment.sql': 'd1302f87805d3da9ab4e99737eb94cc09b507d6d7a6c6271a70413d5d93be5a0',
  '0010_import_origins.sql': '520542733e1bcb402b86e77449d7de155f653c9551714c4758a09739f6744fb0',
  '0011_import_origin_tags.sql': '5b8ef95f35ca982a1947c7aa7bd20da4f02479f8084336716712c81ef2a95aaf',
  '0012_embeddings.sql': 'bf477193fa639a91aea11b7e02e378845651fb62a260dc7967f9c0e9ad5c2c1d',
  '0013_files_metadata_kept.sql': 'dc62e77325e934f93e784c780f9fed0137b3aef3e631b801a326c1f925734947',
  '0014_worktrees.sql': 'a787fe11288e5500debf73fe37a6a9ee8c1d864d5cb55954b174a7cc4e82ec61',
  '0015_forge.sql': 'e8214f27001294bfc7c4fa2586c6566cddf0bd1d732842a06c923165b84ab88e',
  '0016_remote_sessions.sql': 'a621279aa28f6c03a29601ae2df8744564263ec5e6077c69cf6c4a2b9086ef03',
  '0017_multi_user.sql': 'e274046bb6fdd3624d861b00cd5c1a2b373bdd374247489f45c3a61de37bb614',
  '0018_move_from_index.sql': '0a89b8becd0a76e37cdf73d1a5f1e8cfbf8c996fcccdc58b28c2a9b59fb7403c',
  '0019_auto_merge.sql': '2859fd03bef3b6c4726e83a06ee5e4c352199fef99ffffa0b0e46b7c4253d54a',
  '0020_purge.sql': '5c28b198495ba88362b17fea3babb1f9b52bd1523243fd5fdcfd3407137a621d',
  '0021_deps.sql': 'ea0d9567e096b430f665d6a2d76837e77e5e400325fa98a4c8b15871e2ba4119',
  '0022_file_purge_log.sql': '9a00234089b527d89c8d064b60c2a00bb067db6b56ddd194a58b841c57671cdb',
  '0023_node_pins.sql': '036b205d5d4a0e5357dd37c4bcfded204cbc5af6e03a3f6d313003a2b09e82be',
  '0024_drop_deps.sql': '59fcc201a24dad984b9613153010be7ce5517bdd0bf6932f77973876f989549c',
  '0025_link_cards.sql': 'ce67bcfbd12aa9860a64e2428b52ab102c54211fce092d6e67c7546499aa3b31',
  '0026_link_card_images.sql': '47ecf1bfedb1d4c552f1d0030baaf634a76d3b241efac53821549e4652866279',
  '0027_node_reads.sql': 'e7693db3326b17935e3af88c6d8b7673f94256a9d799143d954993512e595218',
  '0028_instance_settings.sql': '12d6283a94c1f250c72e50472de9ed1fcac8d339b35bbfcdb008d6ce72a1e80c',
}

// CRLF で checkout されても同じ値になるよう、改行を LF にそろえてから計算する
const sha256 = (file: string) => createHash('sha256').update(readFileSync(new URL(file, dir), 'utf8').replace(/\r\n/g, '\n')).digest('hex')

describe('マイグレーションの改ざん検知', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()

  it('ファイルと固定表の組が一致する（足し忘れ・消し忘れを検出）', () => {
    const expected = Object.keys(CHECKSUMS).sort()
    const missingInTable = files.filter((f) => !expected.includes(f))
    const missingOnDisk = expected.filter((f) => !files.includes(f))
    expect(
      { missingInTable, missingOnDisk },
      '新しい番号のファイルを足したら、このテストの CHECKSUMS に「ファイル名: sha256」を追記してください（`sha256sum` の値。LF 改行で計算）。表の項目だけ残っているなら、適用済みのファイルを消していないか確認してください（消さない。変更は新しい番号で足す）',
    ).toEqual({ missingInTable: [], missingOnDisk: [] })
  })

  for (const file of Object.keys(CHECKSUMS)) {
    it(`${file} は書き換えられていない`, () => {
      expect(sha256(file), '適用済みのマイグレーションは書き換えない。変更は新しい番号で足す（CLAUDE.md）').toBe(CHECKSUMS[file])
    })
  }
})
