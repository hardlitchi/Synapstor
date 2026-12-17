import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { z as z3 } from 'zod/v3'
import { assertGeminiCompatibleSchema, findGeminiSchemaProblems, toInlineJsonSchema } from './json-schema.js'
import { checkToolName, CORE_TOOL_NAMES, isValidToolName, pluginToolName } from './names.js'
import { CORE_TOOLS } from './schemas.js'

describe('コア 8 ツールの入力スキーマ', () => {
  it('8 個そろっていて、名前とキーが一致する', () => {
    expect(Object.keys(CORE_TOOLS).sort()).toEqual([...CORE_TOOL_NAMES].sort())
    for (const [key, tool] of Object.entries(CORE_TOOLS)) expect(tool.name).toBe(key)
  })

  it.each(CORE_TOOL_NAMES)('%s の名前が規則に合う', (name) => {
    expect(checkToolName(name)).toMatchObject({ ok: true, kind: 'core' })
  })

  it.each(CORE_TOOL_NAMES)('%s の JSON Schema がマルチベンダー互換', (name) => {
    const schema = toInlineJsonSchema(CORE_TOOLS[name].input)
    expect(findGeminiSchemaProblems(schema)).toEqual([])
    expect(() => assertGeminiCompatibleSchema(schema, name)).not.toThrow()
    // 文字列に出しても参照や共用体の名残が無いこと（変換器の既定が変わったときの保険）
    const text = JSON.stringify(schema)
    for (const word of ['$ref', 'anyOf', 'oneOf', 'allOf', 'additionalProperties', '"const"', '$schema']) {
      expect(text).not.toContain(word)
    }
  })

  it('propose_mutation.ops の要素は単一の形', () => {
    const schema = toInlineJsonSchema(CORE_TOOLS.propose_mutation.input) as {
      properties: { ops: { items: { properties: Record<string, { enum?: string[] }>; required: string[] } } }
    }
    const item = schema.properties.ops.items
    expect(Object.keys(item.properties).sort()).toEqual(['diff', 'file_id', 'new_file_id', 'new_path', 'op', 'section', 'text'])
    expect(item.required).toEqual(['op'])
    expect(item.properties.op!.enum).toEqual(['replace_body', 'replace_section', 'append', 'patch', 'move', 'replace_file', 'remove_file'])
  })
})

describe('互換検査が弾くもの', () => {
  const cases: Array<[string, z.ZodObject]> = [
    ['共用体', z.object({ a: z.union([z.string(), z.number()]) })],
    ['nullable', z.object({ a: z.string().nullable() })],
    ['入れ子のオブジェクト', z.object({ a: z.object({ b: z.string() }) })],
    ['辞書', z.object({ a: z.record(z.string(), z.string()) })],
    ['literal（const）', z.object({ a: z.literal('x') })],
    ['数値の enum（共用体になる）', z.object({ a: z.union([z.literal(1), z.literal(2)]) })],
    ['タプル', z.object({ a: z.tuple([z.string(), z.number()]) })],
  ]
  it.each(cases)('%s', (_label, schema) => {
    expect(findGeminiSchemaProblems(toInlineJsonSchema(schema)).length).toBeGreaterThan(0)
  })

  it('数値の exclusive（小数）は言い換えられないので弾く', () => {
    expect(findGeminiSchemaProblems(toInlineJsonSchema(z.object({ a: z.number().positive() }))).map((p) => p.message)).toEqual([
      expect.stringContaining('exclusiveMinimum'),
    ])
  })

  it('手書きの $ref と additionalProperties: true', () => {
    expect(findGeminiSchemaProblems({ type: 'object', properties: { a: { $ref: '#/x' } } }).length).toBeGreaterThan(0)
    expect(findGeminiSchemaProblems({ type: 'object', properties: {}, additionalProperties: true }).length).toBeGreaterThan(0)
  })
})

describe('ツール名', () => {
  it.each([
    ['search_index', true],
    ['mermaid__validate', true],
    ['my_plugin__do_thing', true],
    ['Search', false],
    ['search-index', false],
    ['a.b', false],
    ['_x', false],
    ['a___b', false],
    ['a__b__c', false],
    ['x'.repeat(41), false],
  ])('%s → %s', (name, ok) => {
    expect(isValidToolName(name)).toBe(ok)
  })

  it('pluginToolName は規則外を投げる', () => {
    expect(pluginToolName('mermaid', 'validate')).toBe('mermaid__validate')
    expect(() => pluginToolName('Mermaid', 'validate')).toThrow()
    expect(() => pluginToolName('a', 'b__c')).toThrow()
  })
})

describe('zod 4 の出力を zod 3 の時代と同じ形に寄せる（toInlineJsonSchema）', () => {
  const prop = (schema: z.ZodType) => (toInlineJsonSchema(z.object({ a: schema })).properties as Record<string, unknown>).a

  it('整数に自動で付く安全な整数の範囲（±2^53-1）は書かない', () => {
    expect(prop(z.number().int())).toEqual({ type: 'integer' })
    expect(prop(z.number().int().min(1).max(120))).toEqual({ type: 'integer', minimum: 1, maximum: 120 })
  })

  it('整数の上下限が小数なら、含む側の整数へ丸める（1.5 のような下限を作らない）', () => {
    expect(prop(z.number().int().gt(0.5))).toEqual({ type: 'integer', minimum: 1 })
    expect(prop(z.number().int().lt(9.5))).toEqual({ type: 'integer', maximum: 9 })
    expect(prop(z.number().int().min(0.5).max(9.5))).toEqual({ type: 'integer', minimum: 1, maximum: 9 })
  })

  it('整数の exclusive は minimum / maximum に言い換え、通常の上下限と重なれば強い方を残す', () => {
    expect(prop(z.number().int().positive())).toEqual({ type: 'integer', minimum: 1 })
    expect(prop(z.number().int().negative())).toEqual({ type: 'integer', maximum: -1 })
    expect(prop(z.number().int().min(5).positive())).toEqual({ type: 'integer', minimum: 5 })
    expect(prop(z.number().int().gt(9).min(3))).toEqual({ type: 'integer', minimum: 10 })
  })

  it('$schema と additionalProperties: false を付けず、loose は true にする', () => {
    expect(toInlineJsonSchema(z.object({ a: z.string() }).strict())).toEqual({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] })
    expect(toInlineJsonSchema(z.object({ a: z.string() }).loose()).additionalProperties).toBe(true)
  })

  it('input の形を出す: optional と既定値の付いたものは required に入れない', () => {
    expect(toInlineJsonSchema(z.object({ a: z.string().optional(), b: z.string().default('x'), c: z.string() })).required).toEqual(['c'])
  })

  it('使い回したスキーマも $ref にせず展開する', () => {
    const shared = z.string().max(5)
    const text = JSON.stringify(toInlineJsonSchema(z.object({ a: shared, b: shared, c: z.array(shared) })))
    expect(text).not.toContain('$ref')
    expect(text).not.toContain('$defs')
  })

  it('zod 3 のスキーマは黙って空にせず投げる', () => {
    expect(() => toInlineJsonSchema(z3.object({ a: z3.string() }) as unknown as z.ZodType)).toThrow(/zod 4/)
  })
})
