// ピン（decisions §45）: 人が状況画面に「いま気にしているノード」を置く・外す。ノードの版には触れない。
// エージェントの道は作らない（MCP ツールを足さない §10、エージェントが人の棚を埋めると目印の意味が無くなるため）。
import { lifecycleOf, PIN_LIMIT, type NodeMeta, type PinsResponse, type PinView, type Principal, type TodoState } from '@synapstor/shared'
import { forbidden, validationFailed } from '../errors.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { resolveNode } from '../resolve.js'
import { assertPrincipal } from '../helpers.js'

function assertHuman(principal: Principal): void {
  if (principal.role !== 'human') throw forbidden('ピンを置けるのは人だけです', 'Pins are a human-only marker on the web dashboard. To ask a human for something, create a task with assignee:human.')
}

function taskState(node: NodeMeta): TodoState | null {
  if (node.kind !== 'task') return null
  const tag = node.tags.find((t) => t.startsWith('state:'))?.slice('state:'.length)
  return tag === 'blocked' || tag === 'doing' || tag === 'done' ? tag : 'todo'
}

/** 見ている人のピン。エージェントには常に空（ピンは人の棚）。 */
export function pinViews(k: CoreKernel, principal: Principal): PinView[] {
  if (principal.role !== 'human') return []
  const out: PinView[] = []
  for (const row of k.repos.pins.list(principal.actor)) {
    const node = k.repos.nodes.findById(row.node_id)
    if (!node) continue
    out.push({
      id: node.id,
      path: node.path,
      kind: node.kind,
      title: node.title ?? null,
      tldr: node.tldr,
      status: node.status,
      lifecycle: node.status === 'deprecated' ? lifecycleOf(node.tags) : null,
      state: taskState(node),
      updated_at: node.updated_at,
      pinned_at: row.created_at,
    })
  }
  return out
}

export function listPins(k: CoreKernel, principal: Principal): PinsResponse {
  assertPrincipal(principal)
  return { items: pinViews(k, principal), limit: PIN_LIMIT }
}

/** ピンを置く。もう置いてあれば何もしない（二度押しを失敗にしない）。上限を超えるなら断る。 */
export function pinNode(k: CoreKernel, principal: Principal, ref: string): PinsResponse {
  assertPrincipal(principal)
  assertHuman(principal)
  const node = resolveNode(k, ref)
  if (node.status === 'archived') {
    throw validationFailed('保管（削除）したノードにはピンを置けません', [{ path: 'ref', message: 'archived' }], 'Restore the node first, or pin its successor.')
  }
  k.repos.transaction((repos) => {
    if (repos.pins.has(principal.actor, node.id)) return
    if (repos.pins.count(principal.actor) >= PIN_LIMIT) {
      throw validationFailed(
        `ピンは ${PIN_LIMIT} 件までです。どれかを外してから置いてください`,
        [{ path: 'ref', message: `pin limit ${PIN_LIMIT} reached` }],
        `Unpin one of your ${PIN_LIMIT} pins first.`,
      )
    }
    repos.pins.add(principal.actor, node.id, nowIso(k))
  })
  return listPins(k, principal)
}

/** ピンを外す。置いていなければ何もしない。 */
export function unpinNode(k: CoreKernel, principal: Principal, ref: string): PinsResponse {
  assertPrincipal(principal)
  assertHuman(principal)
  const node = k.repos.nodes.findByRef(ref) ?? resolveNode(k, ref)
  k.repos.pins.remove(principal.actor, node.id)
  return listPins(k, principal)
}
