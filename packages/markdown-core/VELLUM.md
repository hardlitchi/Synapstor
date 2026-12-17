# vellum からの移植記録

`@synapstor/markdown-core` は vellum（GitHub / GitLab の Markdown を文書として読み書きする Web アプリ）の
Markdown 解析をコピーし、Vue・Pinia・API・DOM への依存を外して強化したものです（decisions §1）。
ここには、どこから何を持ってきたかと、**挙動を変えた点のすべて**を記録します。vellum に戻すときの手引きです。

## コピー元

- リポジトリ: vellum（Synapstor と同じ作者の非公開リポジトリ。移植した部分は Synapstor のライセンスで提供する。[LICENSE](../../LICENSE) を参照）
- commit: `1b5ad28fdb03d5e2bf6346a956d69f86c5df4f7d`
  （作業ツリーの未コミット変更の有無は確認できていないため、内容は下の sha256 で固定する）
- 取り込んだ日: 2026-10-29

| コピー元（vellum） | sha256（先頭 12 桁） | 行き先（markdown-core） | 扱い |
| --- | --- | --- | --- |
| `frontend/src/composables/useMarkdown.ts` | `33c815097760` | `src/block.ts` `src/lines.ts` `src/inline.ts` `src/scan.ts` `src/serialize.ts` `src/roundtrip.ts` `src/frontmatter.ts` | 分割して大きく書き換え（下の変更履歴） |
| `frontend/src/types/index.ts`（Block・InlinePart・型ガード） | `f50d7eba1ee6` | `src/types.ts` | 解析に要る型だけ。Note など画面の型は持ってこない |
| `frontend/src/composables/usePath.ts` | `9b62beea7ef6` | `src/path.ts` | ほぼそのまま（`resolvePath` の 1 点だけ変更） |
| `frontend/src/markdown/spec/*.ts`（SyntaxSpec の目録） | 下表 | `src/spec/*.ts` | 正規表現・データはそのまま。説明文と `implementationRef` を markdown-core に合わせて書き換え、`gfm.ts` を追加 |
| `frontend/tests/test_alerts.ts` | `589356687a67` | `src/block.test.ts`「引用と GitHub Alert」 | vitest に移植 |
| `frontend/tests/test_math.ts` | `fa295663a1ca` | `src/block.test.ts`「数式ブロック」・`src/inline.test.ts`「インライン数式」 | vitest に移植 |
| `frontend/tests/test_nested_codeblocks.ts` | `23c20118848b` | `src/block.test.ts`「フェンスの判定」 | vitest に移植（元はロジックの写しを試していたので、本物の関数を試すようにした） |
| `frontend/tests/test_frontmatter.ts` | `568d4e7a2c83` | `src/frontmatter.test.ts` | vitest に移植（汎用 front matter に合わせて期待値を変更） |
| `docs/format/*.md`（11 文書） | 下表 | `tests/fixtures/safe/vellum-format-*.md` | 往復テストの題材としてそのままコピー |

spec の内訳: `alerts.ts 0be9968f62e7` / `blocks.ts 8433f26873b0` / `frontmatter.ts 549e66152b06` / `include.ts c93d891e806e` /
`index.ts d638f2687f80` / `inline-marks.ts ddd6ea1e83e0` / `math.ts e9310a0343ef` / `types.ts cb56c9e3a0fb`。

docs/format の内訳: `README ba26116db255` / `blocks c49bccf2d5ef` / `code-and-diagrams 34b9d62379b2` / `frontmatter f32baae61cce` /
`include 2b9175aebcaf` / `inline-marks ebe3d360ff4d` / `math 4b6537fb012c` / `media-embeds f45e3db918a5` / `openapi 635c13f02332` /
`plugins 11e77c781300` / `round-trip-safety 3ef414bea813`。

持ってこなかったもの: `partsToHtml()`・`partsToReadHtml()`・`serializeParts()`（contenteditable と DOM 用。画面側で作り直す）、
`useSanitizeHtml`（拒否リスト方式。`renderHtml` の組み立て時エスケープ + 使う側の許可リストに置き換え）、`useKatex`（描画は Web）、
`useMoc`・`useShareLink`・`@/api/vaults`・`plugins/registry`（Vue の ref と描画コンポーネント込み。`src/fences.ts` の純粋な登録に置き換え）、
`useOpenApi.parseYaml`（`yaml` パッケージに置き換え）。

## 公開 API

```ts
parse(markdown) → { frontmatter, body, blocks, tail, bodyLine }
serialize(blocks, { tail? }) / serializeDocument({ frontmatter, blocks, tail }, { keyOrder? })
isRoundTripSafe(markdown) / describeRoundTripLoss(markdown) / rebuildMarkdown(markdown)
outline(body) → { level, depth, text, anchor, chars, line }[]
section(body, anchorOrText) → string | null / replaceSection(body, anchorOrText, content) → string | null
extractLinks(body) → { href, kind: 'wikilink' | 'md' | 'node-ref', text, id?, line? }[]
codeBlocks(body) → { lang, code, line }[] / validateFences(body)
toPlainText(body) / collapseBlocks(body, { maxLines?, langs? })
renderHtml(blocks, host?: MarkdownHost)
registerFence({ name, aliases?, parse?, serialize?, validate?, summarize? }) → unregister
splitFrontmatter / serializeFrontmatter / joinFrontmatter
parseInline / serializeInline / partsToText / slugify / Slugger / path の道具 / syntax（SyntaxSpec 目録）
```

## 挙動の変更履歴

vellum に戻すときは、番号ごとに取り込むか判断してください。「vellum では」が元の挙動です。

### 型（Block / InlinePart）

1. **強調を木にした。** vellum では `TextPart` の `b` / `i` / `s` フラグ。入れ子（`**太字の *斜体* **`）を書き戻せないため、
   `EmphasisPart { mark: 'em' | 'strong' | 'del', delim, children }` を足した。`TextPart` に残るのは `code`（と新設の `ticks`）だけ。
2. **InlinePart を増やした:** `ImagePart`（文中の画像）、`EntityPart`（`&amp;`。vellum では `HtmlPart`）、`EscapePart`（`\*`）、
   `BreakPart`（段落内の改行。soft / hard と原文）、`FootnoteRefPart`（`[^1]`）。`BadgePart` に原文 `raw`、`LinkPart` に
   `title` `kind` `ref` `destRaw` `children` を足した。
3. **LinkPart.to は原文の宛先。** vellum では文書のパスから解決した絶対パスで、書き戻しで `./x.md` の形に直していた（往復で
   リンクが書き換わる原因）。解決は `MarkdownHost.resolveLink`（描画時）と `path.ts` の道具に任せる。
4. **BlockType:** `'i'`（用語行）・`'img'`（図版）・`'moc'` をやめ、`'def'`（参照リンクの定義）・`'fn'`（脚注の定義）を足した。
   用語行は箇条書き `'l'`（判定は `spec/blocks.ts` の `TERM_LINE_PATTERN`）、図版は段落の中の `ImagePart`、
   `<!-- moc: … -->` は `'html'`、```` ```moc ```` は `'code'`（`registerFence` すれば `params` に解析結果が入る）。
5. **書きかたのフィールドを足した**（すべて省略可能。無ければ既定の書きかたで出す）: `blank`（手前の空行の数）、`line` / `endLine`、
   `tail`、`setext` `closing` `spacing` `indentRaw`（見出し）、`marker` `spacing` `checkMark` `indentRaw`（箇条書き）、
   `prefixes`（引用の各行の `>`）、`rawRows` `align`（表）、`info` `fence`（フェンス）、`indented`（字下げコード）、
   `raw`（hr / inc / def / 1 行の数式 / Alert の行）。
6. 箇条書きの入れ子は `indent` の平らな並びではなく **`children` の木**。`indent` は深さ（0 始まり）として残している。
7. 引用 `'q'` は `children` が正。vellum は `parts`（中身を 1 行につないだもの）も持っていたが、二重になるので持たない。

### 段の読み取り（block.ts / lines.ts。vellum の `fromMarkdown()` 本文部分）

8. **段落は空行まで続く。** vellum では 1 行 = 1 段落（`round-trip-safety.md` の「段落の途中の改行は別々の段落に分かれます」）。
   段落を中断するのは CommonMark と同じ段（見出し・フェンス・水平線・引用・HTML ブロック・`- 中身あり` の箇条書き・
   `1.` / `1)` で始まる番号付き・表の始まり・`$$`）。文中の「2. 」では切れない。
9. **`# 見出し` を title に回さない。** vellum では本文の `#` 見出しを front matter の `title` に移していた。Synapstor の title は
   メタデータの列にあるので、レベル 1 の見出しのまま本文に残す。
10. **setext 見出し**（`===` / `---` の下線）を読む。vellum では段落 + 水平線になっていた（GitHub の表示と食い違う）。
11. ATX 見出しの閉じ（`## 見出し ##`）と行末の空白を `closing` に分けて保つ。
12. **箇条書き:** マーカー（`-` `*` `+` / 番号 / `.` `)`）を原文のまま保つ（vellum は `-` と連番に振り直していた）。
    入れ子の判定は「項目の中身の開始桁以上に字下げされた行は子」（CommonMark）。vellum は「空白 2 つで 1 段」。
    子として、2 段落目・コードフェンス・入れ子のリストを持てる。怠惰な続き行（字下げの足りない段落の続き）も項目に含める
    （書き戻すと字下げが付くので往復は不可になる）。`+` の箇条書き、空の項目（`-` だけ）も読む。
13. **タスクリスト**は `[ ]` `[x]` `[X]` の原文（後ろの空白まで）を `checkMark` に保つ。
14. **GitHub Alert** は `[!NOTE]` が引用の 1 行目に**単独で**書かれているときだけ（GitHub と同じ）。vellum は `> [!NOTE] 本文`
    の形も Alert にしていた。
15. **表:** 列の数に制限なし、区切り行の桁揃えを `align` に保つ（vellum は 2 列の区切り行に書き換え、揃えを捨てていた）。
    外側の `|` が無い表、セル内の `\|` も読む。見出し行と区切り行の列数が違えば表にしない（GFM）。
    行は原文を `rawRows` に持ち、セルが変わっていない行は原文のまま書き戻す（桁を揃えた表を崩さないため）。
16. **コードフェンス:** info 文字列を原文のまま `info` に保つ（` ```js title="a.js" `）。`lang` は最初の語を小文字にしたもの。
    バッククォートのフェンスの info に `` ` `` を含むものはフェンスにしない（CommonMark）。閉じフェンスの原文、閉じの無いフェンス
    （`fence.unclosed`。書き戻しで閉じを足さない）も保つ。
17. **字下げ 4 つのコードブロック**を読む（vellum では段落として行頭の空白を削っていた）。
18. **数式:** 1 行の `$$ x $$` を `mathNotation: '$$1'` として 1 行のまま書き戻す（vellum は 3 行に分けていた）。
    ```` ```math ```` の中身の前後の空行も削らない。
19. **HTML ブロック**の判定と終わりの決めかたは vellum のまま（`HTML_BLOCK_TAGS` と `htmlBlockEnd()`）。0〜3 文字の字下げを許した。
20. **脚注の定義** `[^1]: 本文`（続きの行は字下げ）と、**参照リンクの定義** `[label]: url "title"` を段として読む。定義は文書の
    どこにあっても前方の参照に効くよう、`collectDefinitions()` で先に集める。
21. 引用の各行の `>` の原文（`>` か `> ` か、手前の空白）を `prefixes` に保つ。
22. 空行の数・文書の末尾の改行の数（`tail`）を保つ。vellum は空行を 1 つに、末尾を `\n` にそろえていた。
23. YAML ファイル（`.yml`）の扱い（全体を 1 つのコードブロックにする）は持ってこなかった。パスを受け取らないため。

### 文中の読み取り（inline.ts / scan.ts。vellum の `parseInline()`）

24. 1 本の正規表現から、1 文字ずつ進む走査に置き換えた。記法として読めなかった文字は原文のまま `TextPart` に残す
    （これで往復が崩れない）。
25. **`_斜体_` と `__太字__`**、`~打ち消し~`（1 つ）を読む。開き・閉じの判定は CommonMark の flanking 規則
    （`snake_case` の `_` は強調にしない）。強調の対応は「同じ文字・同じ長さの閉じを前から探す」簡略版で、合わないものは文字のまま。
    日本語の `**「重要」**です` は GitHub と同じく強調にならない（規則を変えていない）。
26. **バックスラッシュエスケープ**（ASCII の句読点すべて）。vellum には無かった。行末の `\` は強制改行。
27. **段落内の改行**を `BreakPart` にする。行末の空白 2 つ以上と `\` は hard、それ以外は soft。
28. **自動リンク** `<https://…>` `<a@example.com>` と、**裸の URL**（GFM: `https://` `www.`。末尾の句読点と対応しない `)` は外す）。
    GFM との違いが 2 つある: 和文の全角記号（「、」「。」「（」など）で URL を止める／全角記号の直後の URL も拾う
    （日本語の文中で句読点まで URL になるのを避けるため）。`synapstor://node/<id>` も裸の URL として拾う。
29. **参照リンク** `[text][ref]` `[ref][]` `[ref]` と参照画像。定義が無ければ文字のまま（タスクの `[x]` などを巻き込まない）。
30. **リンク:** 括弧の入れ子（`Foo_(bar)`）、`<>` で囲んだ宛先、title（`"…"` `'…'` `(…)`）を読み、括弧の中の原文 `destRaw`
    を保つ。ラベルの中の装飾は `children` に入れる（ラベルの中では裸の URL を拾わない）。
31. **脚注の参照** `[^1]`（定義があるときだけ）。
32. **コードスパン**はバッククォートの数を保つ（`` `` a`b `` ``）。vellum は 1 つだけ対応。表示用の文字は両端の空白 1 つを外す（CommonMark）。
33. `&amp;` などの文字参照を `EntityPart` に分けた（vellum は `HtmlPart`）。表示では文字に戻してからエスケープする。
34. インライン数式（`$…$` / `` $`…`$ ``）の判定は vellum のまま（`spec/math.ts` の正規表現をそのまま使う）。
35. WikiLink は解析の時点ではパスを解決しない（`to` は `#` より前の原文）。vellum は `resolveWikiPath()` を解析中に呼んでいた。

### 書き戻し（serialize.ts / inline.ts。vellum の `toMarkdown()`）

36. **front matter を足さない。** vellum は title / tags を必ず書き出していた。front matter は `frontmatter.ts` が別に扱う。
37. 番号付きリストは `marker` があればそのまま。無い（作った）ときだけ vellum と同じ数えかたで連番を振る。
38. フェンスの長さは「中身の行頭にある同じ文字の並びより長く」（vellum の `buildFencedCode()` は中身のどこかにある並びで数えていた）。
    チルダのフェンスはチルダのまま書き戻す。
39. 作ったコードスパンのバッククォートの数は「中身にちょうど同じ長さの並びが無い最小の数」。
40. リンクの書き戻しで相対パスに直さない（3. のとおり）。WikiLink はラベルがターゲットと同じなら `[[target]]`。
41. 書きかたのフィールドが中身と食い違うとき（表のセルを変えた、揃えを変えた、チェックを外した…）は、その部分だけ既定の書きかたに戻す。

### front matter（frontmatter.ts。vellum の `fromMarkdown()` / `toMarkdown()` の front matter 部分）

42. キーを決め打ちしない。vellum は `title` `type` `tags` `owner`（`author`）`date` `category` `draft` `layout` `description` を
    Note のフィールドに読み分け、残りを `extraFrontmatter` にしていた。ここでは YAML 全体を汎用のオブジェクトとして返す
    （tags に `#` を付ける変換もしない）。`spec/frontmatter.ts` の `FRONTMATTER_FIELDS` は対応表として残した。
43. front matter とみなす条件: 冒頭の `---`、閉じの `---` か `...`、中身が YAML のマッピング（空も可）。重複キーや壊れた YAML は
    front matter にせず本文として扱う（vellum は行の形の簡易判定 + 独自の YAML 読み取り）。
44. 書き戻し: 値が変わっていなければ原文（コメント・引用符・並び）のまま。変わっていれば `keyOrder` の順 → 残りは元の順で
    `yaml` の `stringify`（折り返しなし）。vellum は独自の書式で書き直していた。
45. YAML は 1.2 の core スキーマで読む（`date: 2026-08-06` は文字列のまま）。

### 往復の確認（roundtrip.ts。vellum の `isRoundTripSafe()` / `describeRoundTripLoss()` / `normalizeMarkdown()`）

46. **「安全」をバイト単位の一致に強めた。** vellum は改行コード・行末の空白・3 行以上の空行を吸収してから比べ、front matter の
    フィールドも個別に比べていた。ここでは書きかたを覚えるようにしたので吸収しない。`normalizeMarkdown()` は廃止。
    CRLF の文書は安全ではない（LF にそろえる）と報告する。
47. 引数から `note` を外した（パスの解決をしないので要らない）。
48. `describeRoundTripLoss()` の理由を作り直した。vellum の理由（front matter が足される、`#` が title に移る、段落が分かれる、
    3 列以上の表、桁揃え、図版、リンクの書き換え、1 行の `$$`）はすべて往復できるようになったので出ない。代わりに、
    実際に書き戻して最初に食い違う行（「N 行目「…」は「…」に書き換わります」）と、よくある原因（空白だけの行、タブの字下げ、
    行末の空白、行頭の 1〜3 文字の字下げ、行数の変化）を出す。

### 描画（html.ts。vellum の `partsToReadHtml()` と BlockRenderer の置き換え）

49. **組み立てた時点で安全な HTML。** 文字・属性はすべてエスケープし、URL はスキームの許可リスト（http / https / mailto / tel /
    synapstor、画像は http(s)・相対・`data:image/{png,gif,jpeg,webp}`）で確かめる。タブ・改行で隠した `java\nscript:` も弾く。
    生の HTML は既定でエスケープして見せ（`<br>` だけ効かせる。コメントは出さない）、効かせたいときは
    `MarkdownHost.renderRawHtml` に任せる（そこで DOMPurify などを通す。decisions §2）。vellum は生の HTML を効かせてから拒否リスト方式で掃除していた。
50. KaTeX・mermaid は組まない。`<span class="math math-inline">` `<div class="math math-display">` `<pre class="mermaid">` の置き場だけ。
51. 見出しに GitHub と同じアンカーの `id`（`MarkdownHost.idPrefix` で接頭辞を足せる）。脚注は参照の順に番号を振り、末尾の
    `<section class="footnotes">` にまとめる。Alert は GitHub と同じ `markdown-alert markdown-alert-<type>` の class。
52. リンク切れの表示（vellum の「（⁉）」）と、メディアの埋め込み（video / audio / pdf）は持ってこなかった（存在するパスの一覧を
    持たないため）。画像は `MarkdownHost.resolveMediaUrl` で解決する。

### パスの道具（path.ts。vellum の `usePath.ts`）

53. `resolvePath()` で `/` から始まるパスをルートからのパスとして扱う（vellum は起点の文書のディレクトリに足していた）。
    スキームの判定を `[a-z]+:` から RFC の形（`[a-z][a-z0-9+.-]*:`）に広げた。

### フェンス記法の登録（fences.ts。vellum の `plugins/registry.ts` と `types.ts`）

54. Vue の `ref` と描画コンポーネント（`component`）・`glyph`・`defaultCode` を外し、`parse` / `serialize` / `validate` / `summarize`
    の純粋な関数だけにした。import しただけで登録される副作用は持たない（vellum は `plugins/index.ts` が組込みを自動登録していた）。
    登録は `registerFence()`、外すのはその戻り値か `unregisterFence()`。

### 新しく足したもの（vellum に無い）

55. `outline` / `section` / `replaceSection`（GitHub と同じアンカー、重複は `-1`）、`extractLinks`（wikilink / md / node-ref）、
    `codeBlocks`、`validateFences`、`toPlainText`（検索索引用）、`collapseBlocks`（大きなブロックを `[mermaid: 42 lines, #anchor]` に畳む）。
56. `spec/gfm.ts`（脚注・自動リンク・参照リンク・表・見出しのアンカーの SyntaxSpec）。

### core と Web をつないだときに足したもの（M3-a）

57. `locateSection(body, ref)`: 節の位置を文字位置（見出しの行・中身の始まり・終わり）で返す。core の fetch_node が
    `body.slice()` で節を切るため。CRLF の本文では LF にそろえた本文での位置（元の位置への読み替えは core がする）。
58. `inlineMath(body)`: 文中の数式の一覧。KaTeX のサーバー検証（decisions §16）で数式ブロックと一緒に見るため。
59. `internalLinkTarget(href, kind, fromPath)`: リンクの宛先をノードのパスか id に読み替える。wikilink はルートから、
    Markdown のリンクは書き手のディレクトリから、末尾の `.md` は外す。core の relations と Web の `/n/<id>` が同じ規則を使う。
60. `collapseBlocks` の `summarize` 引数: 要約をプロセス全体の `registerFence` ではなく呼び手（core の PluginHost）に聞けるようにした。
61. `MarkdownHost.alertTitle`: Alert の見出しの文字を使う側が決める（Web は日本語）。
62. **和文どうしの段落内の soft な改行を詰める**（`renderHtml`）。vellum の描画も Web の仮の変換も同じことをしていた。
    HTML の改行は空白として描かれ、「受け取ります。 エージェント」と隙間が出るため。英数をまたぐ改行と hard な改行は残す。
63. **```wireframe（Synapstor で足した記法、vellum には無い）**: `src/wireframe.ts` に部品の木への parser・要約・
    エージェント向けの文法（`WIREFRAME_HINT`）を置き、`renderHtml` は mermaid と同じく `<pre class="wireframe">` の差し込み口だけを出す。
    vellum に戻すときは持ち込まなくてよい（decisions §25）。

## 残っている弱点（往復は崩れないが、表示が GitHub と違うもの）

- 強調の対応は簡略版。`*a **b* c**` のような交差や、長さの違う区切り（`***a** b*`）は文字のまま残る（GitHub は一部を強調にする）。
- 引用の怠惰な続き行（`>` の無い続きの行）は引用に含めない（別の段落になる）。
- リンクのラベルの中のリンク（CommonMark では外側がリンクにならない）は判定していない。
- HTML ブロックは vellum のタグ一覧（CommonMark の種類 1〜6 相当）だけ。単独の行の任意のタグ（種類 7）は段落の中の HTML として読む。
- 表は `|` を含まない行で終わる（GFM は見出しの後なら `|` の無い行も行として続ける）。
- 往復できない書きかた（`describeRoundTripLoss` が理由を出す）: CRLF、空白だけの行、字下げの足りない箇条書きの続き行、タブを含む字下げ、
  空行 1 つだけのフェンスの中身、ラベルとターゲットが同じ WikiLink（`[[a|a]]`）。
