import { createHttpApi } from './http'
import type { SynapstorApi } from './types'

export * from './types'
export { ApiError, configureApi, isApiError, onUnauthenticated } from './client'

/**
 * モックを使うか。`VITE_SYNAPSTOR_MOCK=1` で入り、`0` で切れる。
 * 指定が無いときは開発サーバー（vite dev）でだけ入れる。serve がまだ無い
 * M1 のうちは、手もとで画面を開けばそのまま見本のデータで動くようにするため。
 * 本番ビルドで既定がモックになると、本物のデータが見えない事故になるので dev に限る。
 */
export function mockEnabled(): boolean {
  const flag = import.meta.env.VITE_SYNAPSTOR_MOCK
  if (flag === '1' || flag === 'true') return true
  if (flag === '0' || flag === 'false') return false
  return import.meta.env.DEV
}

let current: SynapstorApi | null = null

/**
 * 起動時に 1 度だけ呼ぶ。モックは動的 import にして、本番ビルドで
 * モックを使わないときは見本のデータが bundle に入らないようにしている。
 */
export async function initApi(): Promise<SynapstorApi> {
  if (current) return current
  if (mockEnabled()) {
    const { createMockApi } = await import('./mock')
    current = createMockApi()
  } else {
    current = createHttpApi()
  }
  return current
}

/** initApi のあとで使う。ストアとビューはここから API を取る。 */
export function api(): SynapstorApi {
  if (!current) throw new Error('initApi() より前に api() が呼ばれました')
  return current
}
