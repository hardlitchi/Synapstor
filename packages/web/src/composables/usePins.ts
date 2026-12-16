import { PIN_LIMIT, type PinView } from '@synapstor/shared'
import { computed, ref } from 'vue'

import { api } from '@/api'

/**
 * 自分のピン（decisions §45）。ノード画面の「ピン止め」と状況画面の棚が同じ一覧を見るよう、
 * モジュールで 1 つだけ持つ（片方で外したのにもう片方に残る、を避ける）。版は作らないので楽観ロックも無い。
 */
const items = ref<PinView[]>([])
const limit = ref(PIN_LIMIT)
const loaded = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)

function apply(res: { items: PinView[]; limit: number }): void {
  items.value = res.items
  limit.value = res.limit
  loaded.value = true
}

async function run(work: () => Promise<{ items: PinView[]; limit: number }>): Promise<void> {
  busy.value = true
  error.value = null
  try {
    apply(await work())
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

export function usePins() {
  const ids = computed(() => new Set(items.value.map((p) => p.id)))
  return {
    items,
    limit,
    loaded,
    busy,
    error,
    full: computed(() => items.value.length >= limit.value),
    isPinned: (id: string) => ids.value.has(id),
    /** 状況画面の読み込みで届いた分をそのまま使う（二重に読みに行かない）。 */
    set: (list: PinView[]) => apply({ items: list, limit: limit.value }),
    load: () => run(() => api().listPins()),
    pin: (id: string) => run(() => api().pinNode(id)),
    unpin: (id: string) => run(() => api().unpinNode(id)),
  }
}
