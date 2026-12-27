// インスタンスの設定（0028_instance_settings、decisions §62）の読み書き。値は JSON の文字列で、形は使う側が確かめる。
import type { InstanceSettingRow, SettingsRepository } from '../repositories.js'
import type { StatementCache } from './rows.js'

export class SqliteSettingsRepository implements SettingsRepository {
  constructor(private readonly sql: StatementCache) {}

  get(key: string): InstanceSettingRow | null {
    return (this.sql.get('SELECT key, value, updated_by, updated_at FROM instance_settings WHERE key = ?').get(key) as InstanceSettingRow | undefined) ?? null
  }

  set(row: InstanceSettingRow): void {
    this.sql
      .get(
        `INSERT INTO instance_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .run(row.key, row.value, row.updated_by, row.updated_at)
  }
}
