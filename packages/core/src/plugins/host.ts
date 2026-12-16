import {
  assertGeminiCompatibleSchema,
  checkToolName,
  isZod4Schema,
  KIND_PATTERN,
  pluginToolName,
  toInlineJsonSchema,
  type JsonSchema,
  type Principal,
} from '@synapstor/shared'
import type { z, ZodTypeAny } from 'zod'
import type { SynapstorCore } from '../service/core.js'

/**
 * =============================================================================
 * プラグインホスト v0（decisions §15）
 * =============================================================================
 * 登録点は 3 つ: kind（frontmatter の zod スキーマとガバナンス既定）、記法（fence ごとの
 * 検証・要約）、ツール。組込みの kind も同じ registerKind で登録する（builtin.ts）。
 * 組込みだけ特別な裏口を持つと、プラグインの kind で同じことができるかを確かめる場所が無くなるため。
 *
 * 信頼済み（synapstor.config.ts に明示列挙したもの）だけを読み込む前提で、隔離はしない（Phase 3）。
 * それでも書き込みは必ず SynapstorCore を通させる: ツールのハンドラには repository を渡さず、
 * core（検証・ガバナンス・楽観ロック・change_log を全部通る口）だけを渡す。
 */

/**
 * kind ごとのガバナンス既定（decisions §7）。
 * - human_review: エージェントの変更は、人が作ったものか active なら提案になる（spec / adr）
 * - agent_owned: 作った本人のエージェントは直接、他人のものは提案（memory / task / scratchpad）
 * - open: エージェントも直接変えてよい（protected なら提案）
 */
export type KindGovernance = 'human_review' | 'agent_owned' | 'open'

/** frontmatter スキーマが検査する値。Synapstor ではノードのメタデータがそのまま frontmatter になる（ミラー参照）。 */
export interface KindFrontmatter {
  path: string
  kind: string
  title?: string
  tldr: string
  tags: string[]
  status: string
  relations: Record<string, string[] | undefined>
}

export interface KindDefinition {
  name: string
  /** エージェント向けの説明（英語）。describe_schema に出る。 */
  description?: string
  /** 違反したら書き込みを VALIDATION_FAILED で拒否する（decisions §16）。 */
  frontmatterSchema?: ZodTypeAny
  /** 既定は human_review（知らない kind は慎重に扱う）。 */
  governanceDefault?: KindGovernance
}

export interface Diagnostic {
  /** error は書き込みを拒否、warning は結果に添えて通す（KaTeX は warning、decisions §16）。 */
  severity: 'error' | 'warning'
  message: string
  /** 構造化 warning（タグ語彙・パス規約、decisions §52）のコードと直しかた。無いときは従来どおり message だけ。 */
  code?: string
  fix?: string
  /** 本文中の行（0 始まり）。分かるときだけ。 */
  line?: number
}

export interface NotationDefinition {
  /** フェンスの info の最初の語（```mermaid なら mermaid）。小文字。 */
  fence: string
  /** context.inline は文中の数式（`$…$`）のとき true。ブロックと文中で組みかたが違う記法のため。 */
  validate?(source: string, context?: { inline: boolean }): Diagnostic[]
  /** fetch_node の outline などで、図の中身を読まずに済ませるための 1 行要約。 */
  summarize?(source: string): string
  /**
   * エージェント向けの短い書き方（英語、数百字まで）。describe_schema が記法の一覧と一緒に返す。
   * mermaid のように誰でも知っている記法には要らない。Synapstor で決めた記法（wireframe）は
   * 学習データに無いので、書く前にここで知れるようにする。
   */
  hint?: string
}

export interface PluginToolContext {
  /** 書き込みはこれを通す。principal はハンドラの引数のものを渡すこと。 */
  core: SynapstorCore
  plugin: string
}

export interface PluginToolDefinition<S extends z.ZodObject = z.ZodObject> {
  /** プラグイン内での名前。公開名は `<plugin>__<name>`。 */
  name: string
  /** tools/list に載る説明（英語）。 */
  description: string
  inputSchema: S
  handler(ctx: PluginToolContext, input: z.infer<S>, principal: Principal): unknown
}

export interface PluginSetupContext {
  readonly pluginName: string
  registerKind(definition: KindDefinition): void
  registerNotation(definition: NotationDefinition): void
  registerTool<S extends z.ZodObject>(definition: PluginToolDefinition<S>): void
}

export interface SynapstorPlugin {
  name: string
  setup(ctx: PluginSetupContext): void
}

/** 型を付けるためだけの恒等関数（設定ファイルでの補完用）。 */
export function definePlugin(plugin: SynapstorPlugin): SynapstorPlugin {
  return plugin
}

export interface RegisteredKind extends Required<Pick<KindDefinition, 'name' | 'governanceDefault'>> {
  description: string
  frontmatterSchema: ZodTypeAny | null
  plugin: string
}

export interface RegisteredNotation extends NotationDefinition {
  plugin: string
}

export interface RegisteredTool {
  /** 公開名 `<plugin>__<tool>`。 */
  name: string
  plugin: string
  description: string
  inputSchema: z.ZodObject
  /** 互換検査を通した JSON Schema。MCP 層はこれをそのまま tools/list に載せる。 */
  jsonSchema: JsonSchema
  handler: PluginToolDefinition['handler']
}

/** プラグイン名は `<plugin>__<tool>` の左側になるので、ツール名の規則と同じ文字に限る。 */
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(?:_[a-z0-9]+)*$/

export class PluginHost {
  private readonly kinds = new Map<string, RegisteredKind>()
  private readonly notations = new Map<string, RegisteredNotation>()
  private readonly tools = new Map<string, RegisteredTool>()
  private readonly loaded = new Set<string>()

  load(plugin: SynapstorPlugin): void {
    if (!PLUGIN_NAME_PATTERN.test(plugin.name)) {
      throw new Error(`プラグイン名「${plugin.name}」は小文字英数と単一の _ だけにしてください`)
    }
    if (this.loaded.has(plugin.name)) throw new Error(`プラグイン「${plugin.name}」は既に読み込まれています`)

    // 途中で投げたプラグインの登録を半端に残さないよう、いったん溜めてから反映する
    const kinds: RegisteredKind[] = []
    const notations: RegisteredNotation[] = []
    const tools: RegisteredTool[] = []
    const ctx: PluginSetupContext = {
      pluginName: plugin.name,
      registerKind: (definition) => {
        if (!KIND_PATTERN.test(definition.name)) throw new Error(`kind 名「${definition.name}」は規則に合いません`)
        if (this.kinds.has(definition.name) || kinds.some((k) => k.name === definition.name)) {
          throw new Error(`kind「${definition.name}」は既に登録されています`)
        }
        if (definition.frontmatterSchema && !isZod4Schema(definition.frontmatterSchema)) throw notZod4(plugin.name, `kind「${definition.name}」の frontmatterSchema`)
        kinds.push({
          name: definition.name,
          description: definition.description ?? '',
          frontmatterSchema: definition.frontmatterSchema ?? null,
          governanceDefault: definition.governanceDefault ?? 'human_review',
          plugin: plugin.name,
        })
      },
      registerNotation: (definition) => {
        const fence = definition.fence.toLowerCase()
        if (!/^[a-z0-9][a-z0-9_+-]*$/.test(fence)) throw new Error(`記法「${definition.fence}」の名前が不正です`)
        if (this.notations.has(fence) || notations.some((n) => n.fence === fence)) {
          throw new Error(`記法「${fence}」は既に登録されています`)
        }
        notations.push({ ...definition, fence, plugin: plugin.name })
      },
      registerTool: (definition) => {
        const name = pluginToolName(plugin.name, definition.name)
        const check = checkToolName(name)
        if (!check.ok || check.kind !== 'plugin') throw new Error(`ツール名「${name}」は規則に合いません`)
        if (this.tools.has(name) || tools.some((t) => t.name === name)) throw new Error(`ツール「${name}」は既に登録されています`)
        if (!isZod4Schema(definition.inputSchema)) throw notZod4(plugin.name, `ツール「${name}」の inputSchema`)
        // Gemini に拒否される形のスキーマは、配る前（登録時）に止める
        const jsonSchema = toInlineJsonSchema(definition.inputSchema)
        assertGeminiCompatibleSchema(jsonSchema, name)
        tools.push({
          name,
          plugin: plugin.name,
          description: definition.description,
          inputSchema: definition.inputSchema,
          jsonSchema,
          handler: definition.handler as PluginToolDefinition['handler'],
        })
      },
    }
    plugin.setup(ctx)

    for (const kind of kinds) this.kinds.set(kind.name, kind)
    for (const notation of notations) this.notations.set(notation.fence, notation)
    for (const tool of tools) this.tools.set(tool.name, tool)
    this.loaded.add(plugin.name)
  }

  getKind(name: string): RegisteredKind | undefined {
    return this.kinds.get(name)
  }

  listKinds(): RegisteredKind[] {
    return [...this.kinds.values()]
  }

  getNotation(fence: string): RegisteredNotation | undefined {
    return this.notations.get(fence.toLowerCase())
  }

  listNotations(): RegisteredNotation[] {
    return [...this.notations.values()]
  }

  getTool(name: string): RegisteredTool | undefined {
    return this.tools.get(name)
  }

  listTools(): RegisteredTool[] {
    return [...this.tools.values()]
  }

  listPlugins(): string[] {
    return [...this.loaded]
  }
}

/**
 * zod 3 のスキーマを渡されたときのエラー。core は zod 4 で JSON Schema に変換し検証するので、
 * zod 3 のスキーマは describe_schema にも tools/list にも出せない（docs/guide/plugins.md）。
 */
function notZod4(pluginName: string, what: string): Error {
  return new Error(`プラグイン「${pluginName}」の ${what} が zod 4 のスキーマではありません。プラグインの依存を zod ^4.6.7 に上げてください（zod 3 は使えません）`)
}
