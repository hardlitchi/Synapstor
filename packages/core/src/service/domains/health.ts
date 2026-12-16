// 整理の点検（KB の健康診断、decisions §50）: 規則を当てて違反を返す。読むだけで、ノードも結果も書かない。
// 判定と設定の読み方は shared の runHealth（mock と同じ関数）。ここは DB から入力を集め、本文の秘密の形を数える。
import {
  HealthQuery,
  extractRequirements,
  HEALTH_SETTINGS_PATH,
  resolveActiveHealthSettings,
  runHealth,
  summarizeHealth,
  DOC_STRUCTURE_KINDS,
  type HealthFinding,
  type HealthHeadingsInput,
  type HealthResponse,
  type HealthSecretInput,
  type HealthSpecInput,
  type Principal,
  type ResolvedHealthSettings,
} from '@synapstor/shared'
import type { z } from 'zod'
import { parseInput } from '../errors.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { assertPrincipal } from '../helpers.js'
import { findSecrets } from '../secrets.js'

/** 書き込みが無い間に使い回す長さ。REVIEW_STALE は日の単位なので 1 分ずれても困らない。 */
const CACHE_MS = 60_000
/**
 * 書き込みがあっても、前の計算からこの間は使い回す。計算は同期で、その間は MCP の呼び出しも待たされる。
 * エージェントが書き続ける間に画面や CI が読むたびに全件を数え直さないよう、下限を置く（数秒の古さは点検には困らない）。
 */
const MIN_RECOMPUTE_MS = 5_000

interface Computed {
  seq: number
  at: number
  generated_at: string
  nodes: number
  settings: HealthResponse['settings']
  findings: HealthFinding[]
}

// kernel に状態を足さず、ここで kernel ごとに持つ（テストで core を作り直しても混ざらないように）
const cache = new WeakMap<CoreKernel, Computed>()
/**
 * 秘密の形の判定をノードの (id, rev) で覚えておく。本文を読んで正規表現を当てるのが点検でいちばん重いので、
 * 書き込みの後は rev の変わったノードの本文だけを読む。
 */
const secretMemo = new WeakMap<CoreKernel, Map<string, { rev: number; hits: HealthSecretInput[]; spec: HealthSpecInput | null; headings: HealthHeadingsInput | null }>>()

/**
 * GET /api/health。読み取りは誰でもできる（§30 の単一の信頼境界。Read ACL はない）。
 * メタデータは毎回 1 回の SQL、本文は変わったノードだけを読む。規則ごとに読み直さない。
 */
export function healthReport(k: CoreKernel, principal: Principal, query: z.input<typeof HealthQuery> = {}): HealthResponse {
  assertPrincipal(principal)
  const parsed = parseInput(HealthQuery, query, 'health')
  const computed = compute(k)
  return summarizeHealth(computed.findings, parsed, { generated_at: computed.generated_at, nodes: computed.nodes, settings: computed.settings })
}

/**
 * 設定ノード（active）を読んで解決した設定を返す。無い・壊れているときは null（既定のまま）。
 * 書き込み時の warning（write-kernel）と describe_schema が、点検と同じ読みかたを共用するための入口。
 */
const settingsCache = new WeakMap<CoreKernel, { seq: number; value: ResolvedHealthSettings | null }>()
export function loadResolvedHealthSettings(k: CoreKernel): ResolvedHealthSettings | null {
  // 書き込みのたびに読むので、zod のパースまで含めて change_log の seq でキャッシュする（書き込みがあれば seq が進む）
  const seq = k.repos.changeLog.latestSeq()
  const hit = settingsCache.get(k)
  if (hit && hit.seq === seq) return hit.value
  const value = readSettings(k)
  settingsCache.set(k, { seq, value })
  return value
}

function readSettings(k: CoreKernel): ResolvedHealthSettings | null {
  const node = k.repos.nodes.findByPath(HEALTH_SETTINGS_PATH)
  if (!node || node.status === 'archived') return null
  return resolveActiveHealthSettings({ id: node.id, status: node.status, body: node.body })
}

function compute(k: CoreKernel): Computed {
  const seq = k.repos.changeLog.latestSeq()
  const nowMs = k.clock.now().getTime()
  const hit = cache.get(k)
  if (hit && nowMs - hit.at < (hit.seq === seq ? CACHE_MS : MIN_RECOMPUTE_MS)) return hit

  const metas = k.repos.nodes.listHealthNodes()
  const { secrets, specs, headings } = scanBodies(k, metas)
  const proposals = k.repos.revisions.countPendingByNode()
  const settingsMeta = metas.find((node) => node.path === HEALTH_SETTINGS_PATH)
  const settingsBody = settingsMeta ? k.repos.nodes.findById(settingsMeta.id)?.body : undefined
  const settingsNode = settingsMeta && settingsBody !== undefined ? { id: settingsMeta.id, status: settingsMeta.status, body: settingsBody } : null

  const links = k.repos.nodes.loadHealthLinks()
  const nodes = metas.map(({ rev: _rev, ...node }) => node)
  const result = runHealth({ nodes, edges: links.edges, linkTargets: links.linkTargets, secrets, specs, headings, proposals }, settingsNode, k.clock.now())
  const computed: Computed = { seq, at: nowMs, generated_at: nowIso(k), nodes: nodes.length, settings: result.settings, findings: result.findings }
  cache.set(k, computed)
  return computed
}

/**
 * 本文を読む規則（秘密の形 §50・仕様の要件 §55・spec / adr の見出し §56）の入力を作る。どちらも本文が要るので 1 回の読みに相乗りし、(id, rev) で覚える。
 * 要件は kind spec だけを抜く（レベルの判定は shared の evaluateHealth。ここではレベルを見ずに抜いておき、タグだけの変更で読み直さない）。
 */
function scanBodies(k: CoreKernel, metas: ReadonlyArray<{ id: string; rev: number }>): { secrets: HealthSecretInput[]; specs: HealthSpecInput[]; headings: HealthHeadingsInput[] } {
  let memo = secretMemo.get(k)
  if (!memo) secretMemo.set(k, (memo = new Map()))
  const stale = metas.filter((meta) => memo.get(meta.id)?.rev !== meta.rev)
  const scan = (node: { id: string; rev: number; kind: string; title?: string | null; tldr: string; body: string }) => {
    const hits: HealthSecretInput[] = []
    for (const field of ['title', 'tldr', 'body'] as const) {
      const text = node[field]
      if (!text) continue
      // 値は持ち出さない（応答・ログに残さない）。種類だけ
      for (const found of findSecrets(text)) hits.push({ node_id: node.id, field, kind: found.kind })
    }
    const extract = node.kind === 'spec' ? extractRequirements(node.body) : null
    const spec = extract && extract.requirements.length > 0 ? { node_id: node.id, requirements: extract.requirements, duplicates: extract.duplicates } : null
    // 見出しは文字列のまま持つ（どれが記録の見出しかは設定で変わるので、判定は shared で毎回する）
    const headings = DOC_STRUCTURE_KINDS.includes(node.kind) ? { node_id: node.id, headings: k.analyzer.outline(node.body).map((item) => item.text) } : null
    memo.set(node.id, { rev: node.rev, hits, spec, headings })
  }
  if (stale.length > 200) {
    // 初回や大きな取り込みの後は 1 件ずつ引くより、seq で区切って流すほうが速い
    for (const node of k.repos.nodes.iterateLive()) if (memo.get(node.id)?.rev !== node.rev) scan(node)
  } else {
    for (const meta of stale) {
      const node = k.repos.nodes.findById(meta.id)
      if (node) scan(node)
    }
  }
  // 保管したノードの分は捨てる（覚えたままにすると、消えたノードの分だけ増え続ける）
  const live = new Set(metas.map((meta) => meta.id))
  for (const id of memo.keys()) if (!live.has(id)) memo.delete(id)
  return {
    secrets: metas.flatMap((meta) => memo.get(meta.id)?.hits ?? []),
    specs: metas.flatMap((meta) => memo.get(meta.id)?.spec ?? []),
    headings: metas.flatMap((meta) => memo.get(meta.id)?.headings ?? []),
  }
}

/** 開始時のブリーフィングが古い計算を使ってよい長さ。書き込みのたびに数千件を読み直して開始を遅らせないため。 */
const BRIEFING_STALE_MS = 10 * 60_000

/**
 * 開始時のブリーフィング（decisions §51）に載せる、あるプロジェクトの error / warn。
 * 既にある計算（画面・REST・CLI が点検したときのもの）だけを使い、ここでは計算しない: 全件の本文を読む計算を
 * セッションの開始のたびに走らせないため。10 分以内のものなら、その後に書き込みがあっても使う（知らせとしては数件のずれで困らない）。
 * 使える計算が無ければ null（ブリーフィングの点検の部分を出さない）。
 */
export function healthForBriefing(k: CoreKernel, slug: string, top: number): { error: number; warn: number; top: HealthFinding[] } | null {
  const hit = cache.get(k)
  if (!hit || k.clock.now().getTime() - hit.at >= BRIEFING_STALE_MS) return null
  let error = 0
  let warn = 0
  const picked: HealthFinding[] = []
  // findings は重さ順に並んでいるので、前から拾えば上位になる
  for (const finding of hit.findings) {
    if (finding.project !== slug || finding.severity === 'info') continue
    if (finding.severity === 'error') error++
    else warn++
    if (picked.length < top) picked.push(finding)
  }
  return { error, warn, top: picked }
}
