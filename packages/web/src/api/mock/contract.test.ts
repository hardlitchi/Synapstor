// 見本の API（mock）の返り値が shared の zod スキーマに通ること、投げるエラーの code が正本にあることを確かめる。
// 見本だけ緑で本物で壊れる、を防ぐ。web から core は import しない（shared だけを見る）。
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DEFAULT_DESIGN_NAME, ERROR_CODES, USAGE_LISTS, HEALTH_RULES, HEALTH_SETTINGS_PATH, NodeMetaSchema, designNameFromPath, parseDesign, RevisionSchema, SessionSchema, StoredUploadSettings, UserRecordSchema } from '@synapstor/shared'
import { ApiError } from '../client'
import { createMockApi } from './index'

describe('mock API は shared のスキーマに従う', () => {
  const api = createMockApi()

  it('getNode の node は NodeMetaSchema に通る', async () => {
    const { items } = await api.listNodes({ status: ['draft', 'active', 'deprecated'], limit: 100 })
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) {
      const { node } = await api.getNode(item.id)
      expect(NodeMetaSchema.safeParse(node).success, `${item.path}`).toBe(true)
    }
  })

  it('listRevisions の版と getRevision は RevisionSchema に通る', async () => {
    const { items } = await api.listNodes({ limit: 5 })
    for (const item of items) {
      const { items: revisions } = await api.listRevisions(item.id)
      for (const summary of revisions) {
        const { revision } = await api.getRevision(summary.id)
        expect(RevisionSchema.safeParse(revision).success, `${item.path} r${summary.rev}`).toBe(true)
      }
    }
  })

  it('提案一覧の版は RevisionSchema に通る', async () => {
    const { items } = await api.listProposals()
    for (const proposal of items) {
      const { revision } = await api.getRevision(proposal.revision.id)
      expect(RevisionSchema.safeParse(revision).success).toBe(true)
    }
  })

  it('ダッシュボードの sessions は SessionSchema、users は UserRecordSchema に通る', async () => {
    const dashboard = await api.dashboard()
    expect(dashboard.sessions.length).toBeGreaterThan(0)
    for (const session of dashboard.sessions) expect(SessionSchema.safeParse(session).success, session.title).toBe(true)
    const { items: users } = await api.listUsers()
    for (const user of users) expect(UserRecordSchema.safeParse(user).success, user.actor).toBe(true)
  })
})

describe('mock のアップロードの上限（GET / POST /api/settings/uploads）', () => {
  it('変えると効いている値も変わり、null で既定に戻る。MCP が 1 ファイルを超えると断る', async () => {
    const api = createMockApi()
    const before = await api.uploadSettings()
    expect(StoredUploadSettings.safeParse({ file_max_mb: before.file_max_mb, tool_max_mb: before.tool_max_mb }).success).toBe(true)
    const saved = await api.updateUploadSettings({ file_max_mb: 100, tool_max_mb: 5 })
    expect(saved.effective).toEqual({ file_max_bytes: 100 * 1024 * 1024, tool_max_bytes: 5 * 1024 * 1024 })
    await expect(api.updateUploadSettings({ file_max_mb: 2, tool_max_mb: 5 })).rejects.toBeInstanceOf(ApiError)
    expect((await api.updateUploadSettings({ file_max_mb: null, tool_max_mb: null })).effective).toEqual(before.effective)
  })
})

describe('mock のデザイン一覧（GET /api/designs）', () => {
  it('default が先頭で、どれも designSchema に通り、名前はパスの末尾と同じ', async () => {
    const api = createMockApi()
    const { designs, invalid } = await api.listDesigns()
    expect(designs[0]?.name).toBe(DEFAULT_DESIGN_NAME)
    expect(designs.length).toBeGreaterThan(1)
    expect(invalid).toEqual([])
    for (const view of designs) {
      expect(parseDesign(view.design).ok, view.name).toBe(true)
      expect(designNameFromPath(view.path)).toBe(view.name)
      expect(view.status).toBe('active')
    }
  })

  it('コントラストが 3:1 未満のデザインは書き込みで断る', async () => {
    const api = createMockApi()
    const body = '```synapstor-design\n{"version":1,"body":{"color":"#eeeeee","paper":"#ffffff"}}\n```\n'
    const error = await api.createNode({ path: '/ops/design/pale', kind: 'spec', title: 't', tldr: 't', body, status: 'active' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe('VALIDATION_FAILED')
  })
})

describe('mock が投げるエラー', () => {
  it('実際に投げた ApiError の code は ERROR_CODES にある', async () => {
    const api = createMockApi()
    const error = await api.getNode('01ARZ3NDEKTSV4RRFFQ69G5FAV').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(ERROR_CODES).toContain((error as ApiError).code)
  })

  it('ソースに書かれた code（fail の引数）はすべて ERROR_CODES にある', () => {
    // 実行では通らない分岐（衝突・TLDR_STALE など）も、書かれている code を静的に拾って確かめる
    // sharing.ts など mock 配下の他のファイルも見る（index.ts だけだと、分けた先の code が漏れる）
    const dir = new URL('./', import.meta.url)
    const source = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => readFileSync(new URL(f, dir), 'utf8'))
      .join('\n')
    const codes = new Set([...source.matchAll(/code: '([A-Z][A-Z_]+)'/g)].map((m) => m[1]!))
    expect(codes.size).toBeGreaterThan(2)
    for (const code of codes) expect(ERROR_CODES as readonly string[], code).toContain(code)
  })
})

describe('mock の整理の点検（GET /api/health）', () => {
  it('本物と同じ形で返し、規則で絞っても counts は全体のまま', async () => {
    const api = createMockApi()
    const all = await api.healthReport()
    expect(all.nodes).toBeGreaterThan(0)
    expect(all.settings.path).toBe(HEALTH_SETTINGS_PATH)
    expect(all.total).toBe(all.counts.reduce((sum, c) => sum + c.count, 0))
    for (const finding of all.findings) expect(HEALTH_RULES).toContain(finding.rule)
    const first = all.counts[0]
    if (first) {
      const one = await api.healthReport({ rules: [first.rule] })
      expect(one.counts).toEqual(all.counts)
      expect(one.findings.every((f) => f.rule === first.rule)).toBe(true)
    }
  })
})

describe('mock の読まれ方（GET /api/usage、decisions §57）', () => {
  it('一覧の名前がそろい、開いたノードは自分の読みとして数え、30 分以内は数え直さない', async () => {
    const api = createMockApi()
    const report = await api.usage()
    expect(Object.keys(report.lists).sort()).toEqual([...USAGE_LISTS].sort())
    const first = report.lists.unconfirmed.items[0]
    expect(first).toBeDefined()
    await api.recordRead(first!.id)
    await api.recordRead(first!.id)
    const usage = await api.nodeUsage(first!.id)
    expect(usage.actors.find((a) => a.actor.startsWith('human:'))?.reads).toBe(1)
    expect((await api.usage()).lists.unconfirmed.items.some((i) => i.id === first!.id)).toBe(false)
  })
})

describe('mock の接続トークン（GET /api/tokens・POST /api/tokens/:id/owner）', () => {
  it('エージェントトークンの所有者を設定・変更でき、メンバーのトークン数も更新される', async () => {
    const api = createMockApi()
    const { items } = await api.listTokens()
    const unassigned = items.find((t) => t.role === 'agent' && t.issued_by === null)
    const humanToken = items.find((t) => t.role === 'human')
    expect(unassigned).toBeDefined()
    expect(humanToken).toBeDefined()

    const updated = await api.updateTokenOwner(unassigned!.id, 'human:bob')
    expect(updated.token.issued_by).toBe('human:bob')
    const bob = (await api.listUsers()).items.find((u) => u.actor === 'human:bob')
    expect(bob?.active_tokens).toBe(2)

    const error = await api.updateTokenOwner(humanToken!.id, 'human:bob').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).code).toBe('VALIDATION_FAILED')
  })
})

describe('mock の人での絞り込み（decisions §61）', () => {
  it('最近の更新とつながりを member で絞ると、その人のものだけになる', async () => {
    const api = createMockApi()
    const all = await api.listActivity({ view: 'all', limit: 100 })
    const mine = await api.listActivity({ view: 'all', limit: 100, member: 'human:synaps' })
    expect(mine.items.length).toBeGreaterThan(0)
    expect(mine.items.length).toBeLessThan(all.items.length)
    const graphAll = await api.graph({})
    const graphBob = await api.graph({ member: 'human:bob' })
    expect(graphBob.nodes.length).toBeGreaterThan(0)
    expect(graphBob.nodes.length).toBeLessThan(graphAll.nodes.length)
  })
})
