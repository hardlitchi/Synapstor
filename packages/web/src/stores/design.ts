import type { Design, DesignView, InvalidDesignView, MutationResult, NodeSummary } from '@synapstor/shared'
import { DEFAULT_DESIGN_NAME, designBody } from '@synapstor/shared'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { api, isApiError } from '@/api'
import { DESIGN_TLDR, designPath } from '@/render/designForm'
import { resolveDesign, slideDesignVars, type DesignVars, type ResolvedDesign } from '@/render/design'

/**
 * デザインの一覧（GET /api/designs、decisions §42）と、ノードのタグからの解決。
 *
 * 本文を描く画面（ナレッジ・編集・新規・スライド）と、設定・情報欄が同じ一覧を見るのでストアに置く。
 * 一覧は 1 度だけ引き、デザインを保存した画面が reload() で引き直す（開くたびに全部を読み直さない）。
 * 引けなかったときは空の一覧で動く（標準の見た目で描けば足り、本文の表示を止める理由にならないため）。
 */
export const useDesignStore = defineStore('design', () => {
  const designs = ref<DesignView[]>([])
  const invalid = ref<InvalidDesignView[]>([])
  const loaded = ref(false)
  const error = ref<string | null>(null)
  let pending: Promise<void> | null = null

  const byName = computed(() => new Map(designs.value.map((view) => [view.name, view])))
  const defaultDesign = computed(() => byName.value.get(DEFAULT_DESIGN_NAME) ?? null)

  async function reload(): Promise<void> {
    try {
      const response = await api().listDesigns()
      designs.value = response.designs
      invalid.value = response.invalid
      error.value = null
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loaded.value = true
    }
  }

  /** まだ引いていなければ引く。同時に何か所から呼ばれても 1 回だけ。 */
  function ensure(): Promise<void> {
    if (loaded.value) return Promise.resolve()
    pending ??= reload().finally(() => {
      pending = null
    })
    return pending
  }

  function resolve(tags: readonly string[]): ResolvedDesign {
    return resolveDesign(designs.value, tags)
  }

  /** 本文（.prose）に置く変数。slide なら色と書体だけ。 */
  function varsFor(tags: readonly string[], options: { slide?: boolean } = {}): DesignVars {
    const vars = resolve(tags).vars
    return options.slide ? slideDesignVars(vars) : vars
  }

  /** `/ops/design/<name>` の生きたノード（下書き・引退も含む）。無い・保管済みなら null。 */
  async function findNode(name: string): Promise<NodeSummary | null> {
    try {
      const { node } = await api().resolveNode(designPath(name))
      return node.status === 'archived' ? null : node
    } catch (e) {
      if (isApiError(e) && e.status === 404) return null
      throw e
    }
  }

  /**
   * デザインを保存する。専用の API は持たず、ふつうのノードの作成・更新で `/ops/design/<name>` に書く
   * （版・元に戻す・権限・提案がそのまま効き、サーバーは同じ検査を通す。decisions §42）。
   * baseRev を渡せば楽観ロック（編集画面が読んだ版）。省けばいまの版の上に書く（「既定にする」の写しなど）。
   */
  async function save(name: string, design: Design, options: { title?: string; status: 'draft' | 'active'; baseRev?: number; reason?: string }): Promise<MutationResult> {
    const body = designBody(design)
    const existing = await findNode(name)
    let result: MutationResult
    if (!existing) {
      result = await api().createNode({ path: designPath(name), kind: 'spec', title: options.title?.trim() || name, tldr: DESIGN_TLDR, body, tags: [], status: options.status })
    } else {
      result = await api().mutateNode(existing.id, {
        base_rev: options.baseRev ?? existing.rev,
        ops: [{ op: 'replace_body', text: body }],
        tldr_unchanged_ack: true,
        status: options.status,
        ...(options.title !== undefined && options.title.trim() !== '' ? { title: options.title.trim() } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
      })
    }
    await reload()
    return result
  }

  return { designs, invalid, loaded, error, byName, defaultDesign, reload, ensure, resolve, varsFor, findNode, save }
})
