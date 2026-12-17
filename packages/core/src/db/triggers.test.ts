// トリガの一覧と、追記のみ・物理削除なしの表で禁じた UPDATE / DELETE が本当に止まることの契約テスト。
// マイグレーションでトリガを張り直すとき（DROP → CREATE）に WHEN を緩めたり張り忘れたりしても、黙って通らないようにする。
// 行は SQL で直に入れる。core の API を通すと、止めたいのがトリガなのか core の検査なのか区別できなくなるため。
import { afterEach, describe, expect, it } from 'vitest'
import { openSynapstorDatabase } from './connection.js'
import type { SqliteDatabase } from './driver.js'

/**
 * 期待するトリガ（名前 → 張っている表）。増えても減っても失敗させる。
 * 減ったら: マイグレーションで DROP したまま張り直していないか確かめる（decisions の「物理削除しない」「追記のみ」）。
 * 増えたら: 意図したものなら、ここに足して、下の挙動のテストも足す。
 */
const EXPECTED_TRIGGERS: Record<string, string> = {
  auth_events_keep_90_days: 'auth_events',
  auth_events_no_update: 'auth_events',
  file_purge_log_no_delete: 'file_purge_log',
  file_purge_log_no_update: 'file_purge_log',
  files_immutable: 'files',
  files_no_delete: 'files',
  files_no_unpurge: 'files',
  forge_pulls_no_delete: 'forge_pulls',
  forge_repos_no_delete: 'forge_repos',
  import_origins_append_only: 'import_origins',
  import_origins_no_delete: 'import_origins',
  nodes_fts_delete: 'nodes',
  nodes_fts_insert: 'nodes',
  nodes_fts_update: 'nodes',
  nodes_no_delete: 'nodes',
  purge_log_no_delete: 'purge_log',
  purge_log_no_update: 'purge_log',
  purge_permits_match_log: 'purge_permits',
  purge_permits_retired_only: 'purge_permits',
  reviews_no_delete: 'reviews',
  reviews_no_update: 'reviews',
  revisions_append_only: 'revisions',
  revisions_no_delete: 'revisions',
  session_events_no_delete: 'session_events',
  session_events_no_update: 'session_events',
  task_leases_no_delete: 'task_leases',
  users_no_delete: 'users',
  webauthn_credentials_counter_forward: 'webauthn_credentials',
  webauthn_credentials_immutable: 'webauthn_credentials',
  webauthn_credentials_no_delete: 'webauthn_credentials',
  webauthn_credentials_no_unrevoke: 'webauthn_credentials',
  worktrees_no_delete: 'worktrees',
}

const NOW = '2026-10-29T10:00:00.000Z'
/** auth_events は 90 日を過ぎた行だけ消せる。now 基準なので、十分に古い固定の日時を使う。 */
const LONG_AGO = '2020-01-01T00:00:00.000Z'
const N1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPN0'
const N2 = '01JBQ7Z8Y6X5W4V3T2S1R0QPN9'
const R1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPN1'
const R2 = '01JBQ7Z8Y6X5W4V3T2S1R0QPN2'
const R3 = '01JBQ7Z8Y6X5W4V3T2S1R0QPN3'
const RV1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPR1'
const S1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPS1'
const E1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPE1'
const IO1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPI1'
const WA1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPW1'
const WA2 = '01JBQ7Z8Y6X5W4V3T2S1R0QPW2'
const F1 = '01JBQ7Z8Y6X5W4V3T2S1R0QPF1'
const F2 = '01JBQ7Z8Y6X5W4V3T2S1R0QPF2'
const WT1 = 'a'.repeat(32)
const SHA = 'b'.repeat(64)

const opened: SqliteDatabase[] = []
afterEach(() => {
  while (opened.length > 0) opened.pop()!.close()
})

function open(): SqliteDatabase {
  const db = openSynapstorDatabase(':memory:')
  opened.push(db)
  return db
}

function insertNode(db: SqliteDatabase, id: string, path: string, status: string, headRevision: string): void {
  db.prepare(
    `INSERT INTO nodes (id, path, kind, title, tldr, tags, status, relations, body, rev, head_revision_id, protected, author, created_by, created_at, updated_at)
     VALUES (?, ?, 'spec', 't', 'tldr', '[]', ?, '{}', '# body', 1, ?, 0, 'human:synaps', 'human:synaps', ?, ?)`,
  ).run(id, path, status, headRevision, NOW, NOW)
}

function insertRevision(db: SqliteDatabase, id: string, nodeId: string, rev: number, state: string, path: string, status = 'active'): void {
  db.prepare(
    `INSERT INTO revisions (id, node_id, rev, parent_revision_id, state, path, kind, title, tldr, tags, status, relations, protected, body, author, source, message, idempotency_key, created_at)
     VALUES (?, ?, ?, NULL, ?, ?, 'spec', 't', 'tldr', '[]', ?, '{}', 0, '# body', 'human:synaps', 'web', NULL, NULL, ?)`,
  ).run(id, nodeId, rev, state, path, status, NOW)
}

/** 各表に 1 行ずつ入れる。外部キーが有効なので、参照される側から順に入れる。 */
function seed(db: SqliteDatabase): void {
  db.transaction(() => {
    insertNode(db, N1, '/spec/a', 'active', R1)
    insertRevision(db, R1, N1, 1, 'applied', '/spec/a')
    insertRevision(db, R2, N1, 2, 'proposed', '/spec/a')
    // 完全に消す（purge）の許可を試すための、保管済みのノード
    insertNode(db, N2, '/spec/b', 'archived', R3)
    insertRevision(db, R3, N2, 1, 'applied', '/spec/b', 'archived')
  })
  db.prepare(`INSERT INTO reviews (id, revision_id, decision, outcome, reviewer, comment, created_at) VALUES (?, ?, 'approve', 'applied', 'human:synaps', NULL, ?)`).run(RV1, R1, NOW)
  db.prepare(`INSERT INTO sessions (id, actor, title, state, started_at, last_seen_at) VALUES (?, 'agent:claude-code', 's', 'active', ?, ?)`).run(S1, NOW, NOW)
  db.prepare(`INSERT INTO session_events (id, session_id, at, kind, message) VALUES (?, ?, ?, 'start', 'hello')`).run(E1, S1, NOW)
  db.prepare(`INSERT INTO task_leases (node_id, session_id, actor, lease_ms, claimed_at, renewed_at, expires_at) VALUES (?, ?, 'agent:claude-code', 60000, ?, ?, ?)`).run(N1, S1, NOW, NOW, NOW)
  db.prepare(`INSERT INTO import_origins (id, node_id, revision_id, source_name, upload_sha256, imported_by, imported_at) VALUES (?, ?, ?, 'a.md', ?, 'human:synaps', ?)`).run(IO1, N1, R1, SHA, NOW)
  db.prepare(
    `INSERT INTO purge_log (node_id, path, title, kind, status_before, revisions, purged_by, reason, purged_at) VALUES ('01JBQ7Z8Y6X5W4V3T2S1R0QPZZ', '/gone', NULL, 'spec', 'archived', 1, 'human:synaps', 'test', ?)`,
  ).run(NOW)
  db.prepare(`INSERT INTO auth_events (at, kind, outcome) VALUES (?, 'login', 'ok')`).run(NOW)
  db.prepare(`INSERT INTO auth_events (at, kind, outcome) VALUES (?, 'login', 'ok')`).run(LONG_AGO)
  const insertPasskey = db.prepare(
    `INSERT INTO webauthn_credentials (id, actor, credential_id, public_key, counter, user_handle, name, status, created_at, revoked_at) VALUES (?, 'human:synaps', ?, 'AA', 5, 'AA', 'k', ?, ?, ?)`,
  )
  insertPasskey.run(WA1, 'cred-1', 'active', NOW, null)
  insertPasskey.run(WA2, 'cred-2', 'revoked', NOW, NOW)
  const insertFile = db.prepare(`INSERT INTO files (id, sha256, size, mime, kind, name, created_by, created_at, status) VALUES (?, ?, 1, 'image/png', 'image', 'a.png', 'agent:claude-code', ?, ?)`)
  insertFile.run(F1, SHA, NOW, 'active')
  insertFile.run(F2, SHA, NOW, 'purged')
  db.prepare(`INSERT INTO worktrees (id, label, last_actor, first_seen_at, last_seen_at) VALUES (?, 'wt', 'agent:claude-code', ?, ?)`).run(WT1, NOW, NOW)
  db.prepare(`INSERT INTO forge_repos (repo_key, forge_id, checked_at) VALUES ('github.com/x/y', 'gh', ?)`).run(NOW)
  db.prepare(`INSERT INTO forge_pulls (repo_key, number, state, title, updated_at, fetched_at) VALUES ('github.com/x/y', 1, 'open', 'pr', ?, ?)`).run(NOW, NOW)
  db.prepare(`INSERT INTO users (actor, display_name, role, status, created_at, created_by) VALUES ('human:member', 'm', 'member', 'active', ?, 'human:synaps')`).run(NOW)
}

/** 止まること（RAISE の文言の一部まで見る。別の制約で落ちたのを「止まった」と取り違えないため）。 */
const blocked = (db: SqliteDatabase, sql: string, message: RegExp, ...params: unknown[]) => expect(() => db.prepare(sql).run(...params)).toThrow(message)
/** 通ること（WHEN の条件が広がりすぎて、許している操作まで止めていないか）。 */
const allowed = (db: SqliteDatabase, sql: string, ...params: unknown[]) => expect(Number(db.prepare(sql).run(...params).changes)).toBeGreaterThan(0)

/** revisions_append_only の RAISE の文言。`no such column` など別のエラーを「止まった」と取り違えないよう、文言で照合する。 */
const REVISIONS_RAISE = /revisions は追記のみです/

/** 表の全列（PRAGMA table_info）。新しい列が増えたら、下の列ごとの検査に自動で入る。 */
function columnsOf(db: SqliteDatabase, table: string): string[] {
  return columnInfo(db, table).map((c) => c.name)
}

function columnInfo(db: SqliteDatabase, table: string): Array<{ name: string; type: string }> {
  return db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string }>
}

/**
 * 列ごとに「その列だけを書き換える UPDATE」がトリガの RAISE で止まることを確かめる。
 * 値は元と必ず違うものにする（IS の比較を抜けられないように）: INTEGER の列は +1、ほかは 'x' を連結（NULL なら 0 / 'x'）。
 * INTEGER PRIMARY KEY（rowid の別名）に文字列を入れるとトリガより先に datatype mismatch になるため、型で分ける。
 * BEFORE トリガは CHECK・NOT NULL・外部キーより先に走るので、型に合わない値でもトリガの文言で落ちる。
 * mutable に挙げた列だけは検査の外（書き換えてよい列。表の定義と食い違ったら別の it で落とす）。
 * also は同じ UPDATE に足す SET（revisions では許された state の遷移と抱き合わせて、遷移に紛れた書き換えを止めるか見る）。
 */
function expectColumnsFrozen(
  db: SqliteDatabase,
  table: string,
  where: { sql: string; params: unknown[] },
  message: RegExp,
  options: { mutable?: readonly string[]; also?: string } = {},
): string[] {
  const checked: string[] = []
  for (const { name: column, type } of columnInfo(db, table)) {
    if (options.mutable?.includes(column)) continue
    const changed = type.toUpperCase() === 'INTEGER' ? `coalesce("${column}", 0) + 1` : `coalesce("${column}", '') || 'x'`
    const set = `${options.also ? `${options.also}, ` : ''}"${column}" = ${changed}`
    expect(() => db.prepare(`UPDATE ${table} SET ${set} WHERE ${where.sql}`).run(...where.params), `${table}.${column} を書き換えられてしまう（トリガの WHEN / UPDATE OF の列が欠けていないか）`).toThrow(message)
    checked.push(column)
  }
  return checked
}

describe('列ごとの書き換え止め', () => {
  it('revisions: state の遷移と抱き合わせても、ほかのどの列も書き換えられない', () => {
    const db = open()
    seed(db)
    const checked = expectColumnsFrozen(db, 'revisions', { sql: 'id = ?', params: [R2] }, REVISIONS_RAISE, { mutable: ['state'], also: "state = 'applied'" })
    expect(checked.length).toBe(columnsOf(db, 'revisions').length - 1)
    // 遷移だけなら通る（止めすぎていない）
    allowed(db, `UPDATE revisions SET state = 'applied' WHERE id = ?`, R2)
  })

  it('reviews・session_events・import_origins・purge_log・auth_events: どの列も書き換えられない', () => {
    const db = open()
    seed(db)
    expectColumnsFrozen(db, 'reviews', { sql: 'id = ?', params: [RV1] }, /reviews は追記のみです/)
    expectColumnsFrozen(db, 'session_events', { sql: 'id = ?', params: [E1] }, /session_events は追記のみです/)
    expectColumnsFrozen(db, 'import_origins', { sql: 'id = ?', params: [IO1] }, /import_origins は追記のみです/)
    expectColumnsFrozen(db, 'purge_log', { sql: '1 = 1', params: [] }, /purge_log は追記のみです/)
    expectColumnsFrozen(db, 'auth_events', { sql: 'at = ?', params: [NOW] }, /auth_events は追記のみです/)
  })

  // 書き換えてよい列を名指しする。表に列が増えたら、ここに足すか（書き換えてよい）、トリガの UPDATE OF に足すか（止める）を決める
  const WEBAUTHN_MUTABLE = ['counter', 'transports', 'name', 'backed_up', 'status', 'last_used_at', 'revoked_at']
  const FILES_MUTABLE = ['status', 'status_changed_at']

  it('webauthn_credentials: 鍵と持ち主の列はどれも書き換えられない', () => {
    const db = open()
    seed(db)
    const checked = expectColumnsFrozen(db, 'webauthn_credentials', { sql: 'id = ?', params: [WA1] }, /鍵と持ち主は書き換えられません/, { mutable: WEBAUTHN_MUTABLE })
    expect(checked.sort()).toEqual(['actor', 'created_at', 'credential_id', 'id', 'public_key', 'user_handle'])
  })

  it('files: 中身と出どころの列はどれも書き換えられない', () => {
    const db = open()
    seed(db)
    const checked = expectColumnsFrozen(db, 'files', { sql: 'id = ?', params: [F1] }, /中身と出どころは書き換えられません/, { mutable: FILES_MUTABLE })
    expect(checked.sort()).toEqual(['created_at', 'created_by', 'height', 'id', 'kind', 'metadata_kept', 'mime', 'name', 'sha256', 'size', 'width'])
  })
})

describe('トリガの一覧', () => {
  it('sqlite_master のトリガが期待の一覧と一致する', () => {
    const db = open()
    const rows = db.prepare(`SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).all() as Array<{ name: string; tbl_name: string }>
    const actual = Object.fromEntries(rows.map((r) => [r.name, r.tbl_name]))
    const missing = Object.keys(EXPECTED_TRIGGERS).filter((name) => !(name in actual))
    const extra = Object.keys(actual).filter((name) => !(name in EXPECTED_TRIGGERS))
    expect(
      missing,
      `消えたトリガがあります: ${missing.join(', ')}。マイグレーションで DROP TRIGGER したあと張り直しているか確かめてください（トリガを弱めない、CLAUDE.md）`,
    ).toEqual([])
    expect(extra, `新しいトリガがあります: ${extra.join(', ')}。意図したものなら triggers.test.ts の EXPECTED_TRIGGERS に足し、挙動のテストも足してください`).toEqual([])
    expect(actual, '張っている表が変わったトリガがあります（triggers.test.ts の EXPECTED_TRIGGERS を確かめる）').toEqual(EXPECTED_TRIGGERS)
  })
})

describe('追記のみ・物理削除なしの表', () => {
  it('nodes: DELETE は止まる（purge の許可が無いかぎり）', () => {
    const db = open()
    seed(db)
    blocked(db, 'DELETE FROM nodes WHERE id = ?', /物理削除できません/, N1)
  })

  it('revisions: 中身の UPDATE と DELETE は止まり、提案の state 遷移だけ通る', () => {
    const db = open()
    seed(db)
    blocked(db, `UPDATE revisions SET body = 'x' WHERE id = ?`, REVISIONS_RAISE, R1)
    blocked(db, `UPDATE revisions SET state = 'proposed' WHERE id = ?`, REVISIONS_RAISE, R1)
    // state と一緒に中身を変えるのも止まる
    blocked(db, `UPDATE revisions SET state = 'applied', body = 'x' WHERE id = ?`, REVISIONS_RAISE, R2)
    blocked(db, 'DELETE FROM revisions WHERE id = ?', /revisions は削除できません/, R2)
    allowed(db, `UPDATE revisions SET state = 'rejected' WHERE id = ?`, R2)
    // 決着したあとは動かせない
    blocked(db, `UPDATE revisions SET state = 'applied' WHERE id = ?`, REVISIONS_RAISE, R2)
  })

  it('reviews: UPDATE と DELETE は止まる', () => {
    const db = open()
    seed(db)
    blocked(db, `UPDATE reviews SET comment = 'x' WHERE id = ?`, /reviews は追記のみです/, RV1)
    blocked(db, 'DELETE FROM reviews WHERE id = ?', /reviews は削除できません/, RV1)
  })

  it('session_events: UPDATE と DELETE は止まる', () => {
    const db = open()
    seed(db)
    blocked(db, `UPDATE session_events SET message = 'x' WHERE id = ?`, /session_events は追記のみです/, E1)
    blocked(db, 'DELETE FROM session_events WHERE id = ?', /session_events は削除できません/, E1)
  })

  it('task_leases: DELETE は止まる。UPDATE（延長・解放）は通る', () => {
    const db = open()
    seed(db)
    blocked(db, 'DELETE FROM task_leases WHERE node_id = ?', /task_leases は削除できません/, N1)
    allowed(db, `UPDATE task_leases SET released_at = ?, released_by = 'agent:claude-code' WHERE node_id = ?`, NOW, N1)
  })

  it('import_origins: UPDATE と DELETE は止まる', () => {
    const db = open()
    seed(db)
    blocked(db, `UPDATE import_origins SET source_name = 'b.md' WHERE id = ?`, /import_origins は追記のみです/, IO1)
    blocked(db, 'DELETE FROM import_origins WHERE id = ?', /import_origins は削除できません/, IO1)
  })

  it('purge_log: UPDATE と DELETE は止まる', () => {
    const db = open()
    seed(db)
    blocked(db, `UPDATE purge_log SET reason = 'x'`, /purge_log は追記のみです/)
    blocked(db, 'DELETE FROM purge_log', /purge_log は削除できません/)
  })

  it('auth_events: UPDATE は止まり、DELETE は 90 日を過ぎた行だけ通る', () => {
    const db = open()
    seed(db)
    blocked(db, `UPDATE auth_events SET detail = 'x'`, /auth_events は追記のみです/)
    blocked(db, 'DELETE FROM auth_events WHERE at = ?', /90 日を過ぎるまで消せません/, NOW)
    allowed(db, 'DELETE FROM auth_events WHERE at = ?', LONG_AGO)
  })

  it('webauthn_credentials: DELETE・鍵と持ち主の書き換え・取り消しの取り消し・カウンタの後退は止まる', () => {
    const db = open()
    seed(db)
    blocked(db, 'DELETE FROM webauthn_credentials WHERE id = ?', /webauthn_credentials は消せません/, WA1)
    blocked(db, `UPDATE webauthn_credentials SET public_key = 'BB' WHERE id = ?`, /鍵と持ち主は書き換えられません/, WA1)
    blocked(db, `UPDATE webauthn_credentials SET actor = 'human:other' WHERE id = ?`, /鍵と持ち主は書き換えられません/, WA1)
    blocked(db, `UPDATE webauthn_credentials SET status = 'active', revoked_at = NULL WHERE id = ?`, /取り消したパスキーは戻せません/, WA2)
    blocked(db, 'UPDATE webauthn_credentials SET counter = 4 WHERE id = ?', /署名カウンタは減らせません/, WA1)
    // 名前の変更・カウンタの前進・取り消しは通る
    allowed(db, `UPDATE webauthn_credentials SET name = 'k2', counter = 6 WHERE id = ?`, WA1)
    allowed(db, `UPDATE webauthn_credentials SET status = 'revoked', revoked_at = ? WHERE id = ?`, NOW, WA1)
  })

  it('files: DELETE・中身の書き換え・purged からの復帰は止まる', () => {
    const db = open()
    seed(db)
    blocked(db, 'DELETE FROM files WHERE id = ?', /files は物理削除できません/, F1)
    blocked(db, `UPDATE files SET sha256 = ? WHERE id = ?`, /中身と出どころは書き換えられません/, 'c'.repeat(64), F1)
    blocked(db, `UPDATE files SET created_by = 'agent:x' WHERE id = ?`, /中身と出どころは書き換えられません/, F1)
    blocked(db, `UPDATE files SET status = 'active' WHERE id = ?`, /実体を消した添付は戻せません/, F2)
    allowed(db, `UPDATE files SET status = 'archived', status_changed_at = ? WHERE id = ?`, NOW, F1)
  })

  it('worktrees・forge_repos・forge_pulls・users: DELETE は止まる', () => {
    const db = open()
    seed(db)
    blocked(db, 'DELETE FROM worktrees WHERE id = ?', /worktrees は削除できません/, WT1)
    blocked(db, 'DELETE FROM forge_pulls', /forge_pulls は削除できません/)
    blocked(db, 'DELETE FROM forge_repos', /forge_repos は削除できません/)
    blocked(db, `DELETE FROM users WHERE actor = 'human:member'`, /users は物理削除できません/)
  })
})

describe('完全に消す（purge）の許可', () => {
  const logFor = (db: SqliteDatabase, nodeId: string): number => {
    db.prepare(
      `INSERT INTO purge_log (node_id, path, title, kind, status_before, revisions, purged_by, reason, purged_at) VALUES (?, '/spec/x', NULL, 'spec', 'archived', 1, 'human:synaps', 'test', ?)`,
    ).run(nodeId, NOW)
    return Number((db.prepare('SELECT max(seq) AS seq FROM purge_log').get() as { seq: number }).seq)
  }

  it('現役のノードには許可を出せない（purge_permits_retired_only）', () => {
    const db = open()
    seed(db)
    const seq = logFor(db, N1)
    blocked(db, 'INSERT INTO purge_permits (node_id, log_seq) VALUES (?, ?)', /引退・保管済みのノードだけ/, N1, seq)
  })

  it('同じノードの墓標が無い許可は出せない（purge_permits_match_log）', () => {
    const db = open()
    seed(db)
    const seq = logFor(db, N1)
    blocked(db, 'INSERT INTO purge_permits (node_id, log_seq) VALUES (?, ?)', /purge_log の行と対でしか/, N2, seq)
  })

  it('墓標と対の許可があれば、保管済みのノードと版を消せる。許可の無いノードは引き続き止まる', () => {
    const db = open()
    seed(db)
    const seq = logFor(db, N2)
    db.transaction(() => {
      db.prepare('INSERT INTO purge_permits (node_id, log_seq) VALUES (?, ?)').run(N2, seq)
      db.prepare('DELETE FROM revisions WHERE node_id = ?').run(N2)
      db.prepare('DELETE FROM nodes WHERE id = ?').run(N2)
    })
    expect(db.prepare('SELECT count(*) AS n FROM nodes WHERE id = ?').get(N2)).toEqual({ n: 0 })
    blocked(db, 'DELETE FROM nodes WHERE id = ?', /物理削除できません/, N1)
    blocked(db, 'DELETE FROM revisions WHERE node_id = ?', /revisions は削除できません/, N1)
  })
})
