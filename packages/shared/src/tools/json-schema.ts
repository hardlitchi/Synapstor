import { z } from 'zod'

/**
 * ツールの入力スキーマを、どのベンダーにも通る JSON Schema に変換・検査する（decisions §11）。
 *
 * Gemini（と Antigravity）は OpenAPI 3.0 の部分集合しか受け付けず、
 * anyOf / $ref / additionalProperties / const などを含むとツール一覧ごと拒否したり、
 * 黙ってそのフィールドを捨てたりする。Claude は寛容なので、Claude だけで試していると
 * 気づけない。そこで「全員に通る形」を許可リストで定義し、テストで全ツールを検査する。
 */

export type JsonSchema = Record<string, unknown>

/**
 * 変換。zod 4 の z.toJSONSchema を使う。
 *
 * zod-to-json-schema は使わない。3.25 は peerDependencies に zod 4 を挙げているが、zod 4 の
 * スキーマを渡すと `$schema` だけの空のスキーマを黙って返す（例外も出ない）。空のまま配ると
 * Gemini の検査も通らず、Claude には「何でも渡せる」ツールに見えてしまう。
 *
 * io: 'input' にするのは、エージェントが渡す側の形を見せるため。output だと .default() の付いた
 * フィールドが required に入り、オブジェクトに additionalProperties: false が付く。
 * 変換できない型（preprocess の中の関数、transform など）は unrepresentable: 'any' で {} にし、
 * 下の検査で type が無いとして弾かせる（変換時に投げると、どのツールのどこかが分かりにくい）。
 * `$ref` は reused: 'inline' と cycles: 'throw' で作らせない（同じスキーマの使い回しも展開する）。
 */
export function toInlineJsonSchema(schema: z.ZodType): JsonSchema {
  if (!isZod4Schema(schema)) throw new Error('zod 4 のスキーマではありません（zod 3 のスキーマは JSON Schema に変換できません）')
  const raw = z.toJSONSchema(schema, {
    io: 'input',
    target: 'draft-7',
    unrepresentable: 'any',
    reused: 'inline',
    cycles: 'throw',
  }) as JsonSchema
  return stripDecorations(raw) as JsonSchema
}

/**
 * zod 4 のスキーマか。zod 4 のスキーマは `_zod` を持ち、zod 3 のものは持たない。
 * プラグインは自分の zod を core に渡すので、zod 3 で書かれたプラグインを読み込むと
 * z.toJSONSchema が「Cannot read properties of undefined」で落ちる。登録時にこれで見分け、
 * 何を直せばよいかの分かる文で止める（host.ts）。
 */
export function isZod4Schema(schema: unknown): boolean {
  return schema !== null && typeof schema === 'object' && '_zod' in schema
}

/**
 * Number.MAX_SAFE_INTEGER。zod 4 は z.number().int() に安全な整数の範囲（±2^53-1）を
 * minimum / maximum として必ず書き出す。値の検証としては正しいが、利用者が付けた上下限ではないので
 * 出さない（zod 3 の時代の出力と同じにし、ツールの説明を読むエージェントに無意味な数を見せない）。
 */
const SAFE_INTEGER = Number.MAX_SAFE_INTEGER

/**
 * zod の変換が付ける飾りを外し、Gemini が受け付ける形に寄せる。
 * - `$schema`: スキーマ節点ではなく文書の宣言なので要らない
 * - オブジェクトの `additionalProperties: false`: 意味としては正しいが、Gemini が受け付けないキー。
 *   未知のキーはサーバー側の zod（strip）が捨てるので、安全性は変わらない
 * - 整数の ±MAX_SAFE_INTEGER: 上の SAFE_INTEGER の理由
 * - 整数の `exclusiveMinimum` / `exclusiveMaximum`: Gemini が受け付けない。整数なら n より大きい
 *   = n + 1 以上と同じ意味なので、minimum / maximum に言い換える（.positive() など）
 * 小数の exclusive は言い換えると意味が変わるので残し、検査で弾かせる。
 */
function stripDecorations(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripDecorations)
  if (node === null || typeof node !== 'object') return node
  const source = node as Record<string, unknown>
  const integer = source.type === 'integer'
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === '$schema') continue
    if (key === 'additionalProperties' && value === false) continue
    // zod 4 は .passthrough() / .loose() を `{}`（何でもよいスキーマ）と書く。意味は `true` と同じなので、
    // zod 3 時代と同じ `true` に揃える（describe_schema の frontmatter_schema を読む側の判定を変えない）
    if (key === 'additionalProperties' && isEmptyObject(value)) {
      out[key] = true
      continue
    }
    // 整数の上下限は下でまとめて決め直す（exclusive と通常の両方が付いていても強い方を残すため）
    if (integer && INTEGER_BOUND_KEYS.has(key)) continue
    if (key === 'properties' && value && typeof value === 'object') {
      out[key] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([name, child]) => [name, stripDecorations(child)]),
      )
      continue
    }
    out[key] = stripDecorations(value)
  }
  if (integer) {
    const lower = Math.max(bound(source.minimum, -SAFE_INTEGER, false), bound(source.exclusiveMinimum, -SAFE_INTEGER, true))
    const upper = Math.min(bound(source.maximum, SAFE_INTEGER, false), bound(source.exclusiveMaximum, SAFE_INTEGER, true))
    if (Number.isFinite(lower)) out.minimum = lower
    if (Number.isFinite(upper)) out.maximum = upper
  }
  return orderKeys(out)
}

const INTEGER_BOUND_KEYS = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'])

/**
 * 整数の上下限 1 つを、整数で含む側の上下限に。無い・安全な整数の端（zod 4 が自動で付ける値）なら
 * ±Infinity（= 書かない）。上下限そのものは小数でもありうる（`.int().gt(0.5)`）ので、単に ±1 すると
 * 1.5 のような整数にならない下限ができてしまう。下限は「それ以上の最小の整数」、上限は「それ以下の
 * 最大の整数」へ丸める（exclusive は等しい値を含まないので、一つ外側の整数から丸める）。
 */
function bound(value: unknown, safeEdge: number, exclusive: boolean): number {
  const isLower = safeEdge < 0
  const none = isLower ? -Infinity : Infinity
  if (typeof value !== 'number' || value === safeEdge) return none
  if (isLower) return exclusive ? Math.floor(value) + 1 : Math.ceil(value)
  return exclusive ? Math.ceil(value) - 1 : Math.floor(value)
}

function isEmptyObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0
}

/**
 * キーを決まった順に並べ直す。zod 4 は修飾の付けかた（.describe() と .optional() の前後など）で
 * キーの順が変わるので、そのままだと意味の同じスキーマでも tools/list の文字列が揺れる。
 * golden（schema-snapshot.test.ts）で差分を見るためと、エージェントの読む文字列を版の上げ下げで
 * 変えないため（プロンプトのキャッシュも効きやすい）。順は zod 3 時代の出力に合わせてある。
 */
const KEY_ORDER = [
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'description',
  'default',
  'title',
]

function orderKeys(node: Record<string, unknown>): Record<string, unknown> {
  const rank = (key: string) => {
    const index = KEY_ORDER.indexOf(key)
    return index === -1 ? KEY_ORDER.length : index
  }
  // sort は安定なので、表に無いキーは元の順のまま末尾に残る
  return Object.fromEntries(Object.entries(node).sort(([a], [b]) => rank(a) - rank(b)))
}

/** 1 つのスキーマ節点に書いてよいキー。これ以外が出たら不合格。 */
const ALLOWED_KEYS = new Set([
  'type',
  'description',
  'properties',
  'required',
  'items',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'format',
  'default',
  'title',
])

/** 名前を挙げて理由を添えたいキー。ALLOWED_KEYS に無いので、どのみち不合格になる。 */
const FORBIDDEN_REASONS: Record<string, string> = {
  anyOf: '共用体は Gemini で使えません。enum と optional で表してください',
  oneOf: '共用体は Gemini で使えません。enum と optional で表してください',
  allOf: '共用体は Gemini で使えません',
  not: 'not は Gemini で使えません',
  $ref: '$ref は使えません（toInlineJsonSchema の reused: inline でインライン化してください）',
  $defs: '$defs は使えません',
  definitions: 'definitions は使えません',
  additionalProperties: 'additionalProperties は使えません（自由なキーの辞書は配列にしてください）',
  patternProperties: 'patternProperties は使えません',
  const: 'const は使えません。要素 1 つの enum にしてください',
  exclusiveMinimum: 'exclusiveMinimum は使えません。minimum を使ってください',
  exclusiveMaximum: 'exclusiveMaximum は使えません。maximum を使ってください',
  nullable: 'nullable は使えません。optional にしてください',
}

const ALLOWED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean'])

export interface SchemaProblem {
  /** `properties.ops.items.properties.op` のような位置。 */
  at: string
  message: string
}

/** 問題をすべて集めて返す。空配列なら合格。 */
export function findGeminiSchemaProblems(schema: JsonSchema): SchemaProblem[] {
  const problems: SchemaProblem[] = []
  if (schema.type !== 'object') {
    problems.push({ at: '(root)', message: 'ツールの入力は type: object にしてください' })
  }
  visit(schema, '(root)', 0, problems)
  return problems
}

/** 不合格なら理由を並べて投げる。テストとツール登録時（プラグイン含む）に使う。 */
export function assertGeminiCompatibleSchema(schema: JsonSchema, label = 'schema'): void {
  const problems = findGeminiSchemaProblems(schema)
  if (problems.length > 0) {
    const lines = problems.map((p) => `  - ${p.at}: ${p.message}`).join('\n')
    throw new Error(`${label} はマルチベンダー互換の形ではありません:\n${lines}`)
  }
}

function visit(node: JsonSchema, at: string, depth: number, problems: SchemaProblem[]): void {
  for (const key of Object.keys(node)) {
    if (!ALLOWED_KEYS.has(key)) {
      problems.push({ at, message: FORBIDDEN_REASONS[key] ?? `キー「${key}」は使えません` })
    }
  }

  const type = node.type
  if (typeof type !== 'string' || !ALLOWED_TYPES.has(type)) {
    // type の配列（["string","null"]）は nullable の言い換えで、これも Gemini は受け付けない
    problems.push({ at, message: 'type は単一の型名（object / array / string / number / integer / boolean）にしてください' })
    return
  }

  if (type === 'object') {
    // フラット: 入れ子のオブジェクトは「配列の要素」1 段までに限る（propose_mutation.ops）
    if (depth > 0 && !at.endsWith('.items')) {
      problems.push({ at, message: '入れ子のオブジェクトは使えません。フィールドを平らに並べてください' })
    }
    if (depth > 2) {
      problems.push({ at, message: '入れ子が深すぎます' })
    }
    const properties = node.properties
    if (properties === undefined || properties === null || typeof properties !== 'object') {
      problems.push({ at, message: 'object には properties が必要です' })
      return
    }
    const names = Object.keys(properties)
    const required = node.required
    if (required !== undefined) {
      if (!Array.isArray(required) || required.some((name) => typeof name !== 'string' || !names.includes(name))) {
        problems.push({ at, message: 'required に properties に無い名前があります' })
      }
    }
    for (const [name, child] of Object.entries(properties as Record<string, unknown>)) {
      if (child === null || typeof child !== 'object') {
        problems.push({ at: `${at}.properties.${name}`, message: 'スキーマがオブジェクトではありません' })
        continue
      }
      visit(child as JsonSchema, `${at === '(root)' ? '' : `${at}.`}properties.${name}`, depth + 1, problems)
    }
  }

  if (type === 'array') {
    const items = node.items
    if (items === null || typeof items !== 'object' || Array.isArray(items)) {
      problems.push({ at, message: 'array には単一の items が必要です（タプルは使えません）' })
      return
    }
    visit(items as JsonSchema, `${at}.items`, depth + 1, problems)
  }

  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.some((v) => typeof v !== 'string')) {
      problems.push({ at, message: 'enum は空でない文字列の配列にしてください' })
    } else if (type !== 'string') {
      problems.push({ at, message: 'enum は type: string に付けてください' })
    }
  }
}
