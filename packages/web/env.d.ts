/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** API の置き場所。空なら同一オリジン（serve が Web も配る形）。 */
  readonly VITE_SYNAPSTOR_API_BASE?: string
  /** `1` で見本のデータ（src/api/mock）を使う。未指定なら vite dev のときだけ使う。 */
  readonly VITE_SYNAPSTOR_MOCK?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
