// 全ツールが「読むだけ」か「書き込み」のどちらか一方に分類されていることを確かめる。
// 新しいツールの足し忘れで、読み取り専用の接続から黙って消える（または書き込みが読み取り扱いになる）のを止めるため。
import { CORE_TOOL_NAMES } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'
import { READ_ONLY_TOOLS } from './server.js'

/** 書き込みになるツール。新しいツールを足したら、ここか READ_ONLY_TOOLS のどちらかに入れる。 */
const WRITE_TOOLS = ['create_node', 'propose_mutation', 'archive_node', 'report_status', 'claim_task', 'release_task', 'attach_file']

describe('ツールの読み書き分類', () => {
  it('CORE_TOOL_NAMES の全ツールは read か write のどちらか一方だけに属する', () => {
    for (const name of CORE_TOOL_NAMES) {
      const inRead = READ_ONLY_TOOLS.has(name)
      const inWrite = WRITE_TOOLS.includes(name)
      expect(inRead !== inWrite, `${name} は READ_ONLY_TOOLS か WRITE_TOOLS のどちらか一方に入れてください`).toBe(true)
    }
  })

  it('分類表に実在しないツールは無い', () => {
    const all = new Set<string>(CORE_TOOL_NAMES)
    for (const name of [...READ_ONLY_TOOLS, ...WRITE_TOOLS]) expect(all.has(name), name).toBe(true)
  })
})
