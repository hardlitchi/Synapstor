# プラグインを書く

Synapstor に、ノードの種類（kind）・Markdown の記法・エージェント向けのツールを足す仕組みです（decisions §15）。
見本は [`plugins/plugin-example-runbook/`](../../plugins/plugin-example-runbook/src/index.ts) にあり、
運用の手順書（runbook）を例に 3 つの登録点を 1 つずつ使っています。

> **信頼したものだけを入れてください。** プラグインは serve と同じプロセスで、隔離なしに動きます（隔離は Phase 3）。
> 書き込みは必ず core を通る（検証・ガバナンス・楽観ロック・版の記録を飛ばせない）ようにしてありますが、
> 悪意のあるコードからプロセスを守るものではありません。

## 1. 読み込ませる

`synapstor.config.json` の `plugins` に、モジュールを列挙します。serve の起動時に順に `import` されます。

```json
{
  "humanName": "synaps",
  "plugins": [
    "./plugins/my-plugin",
    "@acme/synapstor-plugin-jira"
  ]
}
```

| 書きかた | 解決のしかた |
| --- | --- |
| `./` `../` で始まるパス・絶対パス | 設定ファイルのあるディレクトリからの相対。ディレクトリなら `package.json` の `main` を読む |
| パッケージ名 | 設定ファイルのあるディレクトリの `node_modules` から（`npm install` しておく） |

- モジュールは **ESM で、`SynapstorPlugin`（`name` と `setup`）を default export** します。
- パッケージの `exports` には `default`（または `require`）の条件を入れてください。serve は Node の
  `require.resolve` と同じ規則で場所を探してから `import` します。
- 起動すると `プラグイン: runbook` のように読み込んだ名前が表示されます。見つからない・形が違うときは
  `synapstor: 設定の誤り: …` で止まります。
- 設定を変えたら serve を起動し直してください（実行中には読み直しません）。

## 2. 雛形

```ts
import type { SynapstorPlugin } from '@synapstor/core'
import { SynapstorError } from '@synapstor/shared'
import { z } from 'zod'

const plugin: SynapstorPlugin = {
  // ツールの公開名の左側（<plugin>__<tool>）になる。小文字英数と単一の _ だけ
  name: 'runbook',
  setup(ctx) {
    ctx.registerKind({ /* … */ })
    ctx.registerNotation({ /* … */ })
    ctx.registerTool({ /* … */ })
  },
}

export default plugin
```

- **zod は 4（`^4.6.7`）を使います。** core は zod 4 の `z.toJSONSchema` でスキーマを tools/list と
  `describe_schema` に出すので、zod 3 のスキーマは変換できません。渡すと読み込みの時点で
  `… が zod 4 のスキーマではありません` と止まります（zod 3 には GHSA-mrhx-c7xc-m3w5 の修正版が無いため、
  Synapstor は zod 4 に移りました）。
- `@synapstor/core` からは **型だけ** を import します。実行時に core を読むと、serve が持っている core とは
  別の写しを掴むことがあるためです。読み書きは、ツールのハンドラに渡される `ctx.core` だけを使います。
- エラーは `@synapstor/shared` の `SynapstorError` で投げ、`hint`（次に何をすればよいか、英語）を必ず付けます。
  `@synapstor/core` と `@synapstor/shared` は `peerDependencies` にしてください（serve と同じものを使うため）。
- `setup` の途中で投げると、そのプラグインの登録はすべて取り消されます（半端に残りません）。

## 3. kind（ノードの種類）

```ts
ctx.registerKind({
  name: 'runbook',
  description: 'Operational runbook. Needs a service:<name> tag.', // describe_schema に出る（英語）
  governanceDefault: 'open',
  frontmatterSchema: z
    .object({ tags: z.array(z.string()).refine((t) => t.some((x) => x.startsWith('service:')), 'A runbook needs a "service:<name>" tag') })
    .loose(),
})
```

| 項目 | 意味 |
| --- | --- |
| `name` | `^[a-z][a-z0-9_-]{0,31}$`。組込み（spec / adr / task / memory / scratchpad / project / app）と重ねられない |
| `governanceDefault` | `human_review`（既定。エージェントの変更は人の承認待ちの提案になる）/ `agent_owned`（作ったエージェント本人だけ直接）/ `open`（エージェントも直接。protected なら提案） |
| `frontmatterSchema` | ノードのメタデータ（`path` `kind` `title` `tldr` `tags` `status` `relations`）を検査する zod。違反は `VALIDATION_FAILED`（`issues[].path` は `frontmatter.<キー>`）で書き込みを拒否する |

知らないキーで落ちないよう、`.loose()`（zod 3 の `.passthrough()`）にしておくのがおすすめです。

## 4. 記法（コードフェンス）

````ts
ctx.registerNotation({
  fence: 'checklist', // ```checklist の info の最初の語（小文字）
  validate: (source) => parseChecklist(source).problems,
  summarize: (source) => `${done}/${total} done`,
})
````

- `validate(source, { inline })` は `Diagnostic[]` を返します。`severity: 'error'` は書き込みを拒否し、
  `'warning'` は書き込み結果の `warnings` に添えて通します。`line` はフェンスの中の行（0 始まり）で、
  エラー文では本文の行番号に直して `checklist (line 12): …` と出ます。
- `summarize(source)` は 1 行の要約です。エージェントが `fetch_node` に `collapse_blocks: true` を付けると、
  大きなブロック（既定 20 行超）が `[checklist: 5/25 done, 25 lines, #手順]` のように畳まれます。
- Web 画面での描画は Phase 1 では足せません（Web プラグインの配信は後回し）。知らない記法はコードとして表示されます。

## 5. ツール

```ts
ctx.registerTool({
  name: 'list_steps', // 公開名は runbook__list_steps（40 字以内）
  description: 'List the checklist steps of a runbook (done / open) without reading the whole body.',
  inputSchema: z.object({
    ref: z.string().min(1).max(512).describe('Runbook node id or path'),
    only_open: z.boolean().optional(),
  }),
  handler: ({ core }, input, principal) => {
    const { node, body } = core.fetchNode(principal, { ref: input.ref, max_chars: 100_000 })
    // …
    return `${node.id}|runbook|${node.path}|r${node.rev}|1/3 done\n…`
  },
})
```

入力スキーマは **Gemini などでも通るフラットな形** にします（decisions §11）。登録の時点で検査され、
合わなければ serve が起動しません。

- 使えるのは `string` `number` `boolean` `enum`、それらの配列、optional。入れ子のオブジェクトは配列の要素 1 段まで。
- 共用体（`z.union` / `z.discriminatedUnion`）・`nullable`・`z.literal`・`z.record` は使わない。
- 説明（`describe`）と `description` は英語で短く。
- 整数の `.positive()` `.gt()` などは `minimum` / `maximum` に言い換えて出します。小数（`z.number()`）の
  `.positive()` は `exclusiveMinimum` になり Gemini が受け付けないので、`.min()` で書いてください。
- 検証に落ちたときの `issues[].message` は zod 4 の文言（`Invalid input: expected string, received undefined` など）です。

### zod 3 で書いたプラグインを移す（破壊的変更）

zod 3 のプラグインはそのままでは読み込めません。依存を `"zod": "^4.6.7"` にして、主に次を直します。

| zod 3 | zod 4 |
| --- | --- |
| `.passthrough()` | `.loose()`（`.passthrough()` も動くが非推奨） |
| `z.record(v)` | `z.record(z.string(), v)`（ただしツールの入力には `z.record` を使わない） |
| `z.AnyZodObject` | `z.ZodObject` |
| `ctx.addIssue({ code: z.ZodIssueCode.custom, … })` | `ctx.addIssue({ code: 'custom', … })` |
| `{ required_error, invalid_type_error }` | `{ error: '…' }` |

詳しくは zod の [移行ガイド](https://zod.dev/v4/changelog) を見てください。

ハンドラ:

- 第 3 引数の `principal` が呼んだエージェント（または人）です。**作者を引数で受け取らないでください。**
  書き込みは `core.createNode(principal, …)` `core.proposeMutation(principal, …)` のように、その principal で
  core を呼びます。ガバナンス（提案になるか）も楽観ロックもコアのツールと同じに掛かります。
- 戻り値が文字列ならそのまま `content[0].text` に、core の書き込み結果ならコアのツールと同じ書式に、
  それ以外のオブジェクトは JSON にして返します。**text だけで次の操作に進めるように**、`rev` や続きの読みかたを
  text に入れてください（見本は `next: step 2. To tick it, propose_mutation with base_rev=1.`）。
- 投げた `SynapstorError` は MCP のエラー（`isError: true`、text にコードと hint）になります。

## 6. 確かめる

```bash
npm run build                 # プラグインも tsc -b で dist に出る（このリポジトリ内に置いた場合）
synapstor serve               # 「プラグイン: runbook」と出る
```

エージェントから `describe_schema` を呼ぶと、kind・記法・`plugin_tools` に並びます。
テストの例は [`plugins/plugin-example-runbook/src/index.test.ts`](../../plugins/plugin-example-runbook/src/index.test.ts)
（設定ファイル経由で読み込み、serve の `/mcp` から呼ぶところまで）を見てください。
