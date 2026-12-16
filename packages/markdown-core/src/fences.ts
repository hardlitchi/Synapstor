/**
 * =============================================================================
 * フェンス記法の登録（```` ```moc ```` ```` ```chart ```` のような名前付きコードブロック）
 * =============================================================================
 * vellum の plugins/registry.ts は Vue の ref と描画コンポーネントを抱えていたので、
 * サーバー（MCP）では使えなかった。ここに残すのは純粋な 4 つの関数だけ:
 *   parse     中身 → 構造化した値（Block.params に入る）
 *   serialize 値 → 中身（編集画面が値を書き換えたときに使う）
 *   validate  中身の検査（保存時の warning。decisions §16）
 *   summarize 一言の要約（collapseBlocks がエージェント向けに大きなブロックを畳むときに使う）
 * 描画は Web 側の責任。登録は使う側が明示的に呼ぶ（import しただけで登録される副作用は持たない。
 * decisions §15 のプラグインは synapstor.config.ts に列挙したものだけを読むため）。
 */

/** 検査で見つかった問題 1 件。 */
export interface FenceIssue {
  severity: 'error' | 'warning'
  message: string
  /** 中身の中での行（1 始まり）。分かるときだけ。 */
  line?: number
}

export interface FenceHandler<TParams = unknown> {
  /** フェンスの言語名（小文字で照合する）。例: 'moc' */
  name: string
  /** 同じ扱いにする別名。例: ['mmd'] */
  aliases?: string[]
  parse?: (code: string) => TParams
  serialize?: (params: TParams) => string
  validate?: (code: string) => FenceIssue[]
  summarize?: (code: string) => string
}

const registry = new Map<string, FenceHandler<unknown>>()

/** 記法を登録する。同じ名前があれば置き換える。登録を外す関数を返す。 */
export function registerFence<T>(handler: FenceHandler<T>): () => void {
  const h = handler as FenceHandler<unknown>
  const names = [h.name, ...(h.aliases ?? [])].map((n) => n.toLowerCase())
  for (const n of names) registry.set(n, h)
  return () => {
    for (const n of names) if (registry.get(n) === h) registry.delete(n)
  }
}

export function unregisterFence(name: string): void {
  const h = registry.get(name.toLowerCase())
  if (!h) return
  for (const n of [h.name, ...(h.aliases ?? [])]) registry.delete(n.toLowerCase())
}

export function getFence(name: string | undefined): FenceHandler<unknown> | undefined {
  return name ? registry.get(name.toLowerCase()) : undefined
}

/** 登録されている記法の一覧（別名の重複を除く）。describe_schema が記法の一覧を返すのに使う。 */
export function listFences(): FenceHandler<unknown>[] {
  return [...new Set(registry.values())]
}

/** テスト用: 登録をすべて消す。 */
export function clearFences(): void {
  registry.clear()
}
