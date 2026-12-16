// 製品マニュアルの同期（KB の /manual/synapstor/、decisions §44）。同梱の版（manual/pages.generated.ts）と違うノードだけを書き、
// 人が手を入れたノード・保管や引退にしたノード・完全に消したパスには触らない（明示の reset のときだけ上書き・作り直す）。
import { parseActor, type Actor, type Principal, type RevisionSnapshot } from '@synapstor/shared'
import { MANUAL_ACTOR, MANUAL_TAG, type ManualPage } from '../../manual/build.js'
import { MANUAL_PAGES, MANUAL_VERSION } from '../../manual/pages.generated.js'
import { sameSnapshot } from '../helpers.js'
import { nowIso, type CoreKernel } from '../kernel.js'
import { commit, validateSnapshot } from '../write-kernel.js'
import { createNode } from './write.js'

export type ManualSyncMode = 'sync' | 'check' | 'reset'

/**
 * 1 ページの結果。created / updated / unchanged は書いた（check では書く予定の）もの。
 * customized = 人やほかのエージェントの版が head にあるので飛ばした。archived / retired / purged = 持ち主が片付けたので飛ばした。
 */
export type ManualItemAction = 'created' | 'updated' | 'unchanged' | 'customized' | 'archived' | 'retired' | 'purged'

export interface ManualSyncReport {
  version: string
  mode: ManualSyncMode
  items: Array<{ path: string; action: ManualItemAction }>
}

/**
 * 同期の作者。sponsor はオーナー（版の一覧で「誰の責任で入ったか」が辿れるように）。役割は agent のままにして、
 * 新しい種類の作者（system など）を足さない。足すとガバナンス・画面・承認の判定に例外が広がるため。
 */
function manualPrincipal(k: CoreKernel): Principal {
  const owner = k.repos.users.list().find((user) => user.role === 'owner' && user.status === 'active')
  return parseActor(MANUAL_ACTOR, { sponsor: (owner?.actor as Actor | undefined) ?? null })
}

function snapshotOf(page: ManualPage, base?: RevisionSnapshot): RevisionSnapshot {
  return {
    path: page.path,
    kind: 'spec',
    tldr: page.tldr,
    tags: [MANUAL_TAG],
    status: 'active',
    relations: base?.relations ?? {},
    protected: base?.protected ?? false,
    body: page.body,
    title: page.title,
  }
}

export function syncManual(k: CoreKernel, mode: ManualSyncMode = 'sync', pages: readonly ManualPage[] = MANUAL_PAGES): ManualSyncReport {
  const principal = manualPrincipal(k)
  const items: ManualSyncReport['items'] = []
  for (const page of pages) {
    items.push({ path: page.path, action: syncPage(k, principal, page, mode) })
  }
  return { version: MANUAL_VERSION, mode, items }
}

function syncPage(k: CoreKernel, principal: Principal, page: ManualPage, mode: ManualSyncMode): ManualItemAction {
  const node = k.repos.nodes.findByPath(page.path)
  const reset = mode === 'reset'
  const write = mode !== 'check'
  if (!node) {
    // 持ち主が消した（保管・完全に消す）パスを、次の起動で黙って作り直さない。戻したいときは reset
    if (!reset && k.repos.nodes.findArchivedByPath(page.path)) return 'archived'
    if (!reset && k.repos.purges.findLastByPath(page.path)) return 'purged'
    if (write) {
      createNode(
        k,
        principal,
        { path: page.path, kind: 'spec', status: 'active', title: page.title, tldr: page.tldr, tags: [MANUAL_TAG], body: page.body },
        { allowReservedPath: true, source: 'cli', message: `manual sync ${MANUAL_VERSION}` },
      )
    }
    return 'created'
  }
  if (node.status === 'deprecated' && !reset) return 'retired'
  // head が同期以外の版（人の編集、エージェントの提案を人が承認したもの）なら手が入っている。同じ内容でも書かない。
  // 版の message は呼び手が自由に書けるので判定に使わない（偽装できるため）
  if (node.author !== MANUAL_ACTOR && !reset) return 'customized'
  const next = snapshotOf(page, node)
  if (sameSnapshot(next, node)) return 'unchanged'
  if (write) {
    k.repos.transaction(() => {
      const warnings = validateSnapshot(k, next, node.id, node)
      commit(k, {
        principal,
        node,
        snapshot: next,
        // 同期は人が設定（起動時）か CLI で明示に走らせるもので、ガバナンスの提案にはしない。同梱の版をそのまま写すだけで、
        // エージェントの判断は入らない。エージェントからの変更（propose_mutation）は従来どおり提案になる
        decision: { action: 'apply', reason: `product manual ${MANUAL_VERSION}` },
        warnings,
        message: `manual ${mode} ${MANUAL_VERSION} at ${nowIso(k)}`,
        options: { source: 'cli' },
        key: undefined,
      })
    })
  }
  return 'updated'
}
