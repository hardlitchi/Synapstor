// 製品マニュアル（KB の /manual/synapstor/、decisions §44）を、リポジトリの正本（docs/ と skills/）から組み立てる。
// 純粋な変換だけを置き、ファイルを読むのは呼び手（テスト）に任せる。serve や Docker の実行時には docs/ が無いので、
// 組み立てた結果は pages.generated.ts に書いて同梱し、テストで正本と一致しているかを確かめる。

export const MANUAL_ROOT = '/manual/synapstor'
/** 同期が書く版の作者。人の手が入ったか（以後は上書きしない）を、head の作者がこれかどうかで見分ける。 */
export const MANUAL_ACTOR = 'agent:synapstor-manual'
export const MANUAL_TAG = 'manual:synapstor'

export interface ManualPage {
  path: string
  title: string
  tldr: string
  body: string
}

interface ManualSource {
  path: string
  /** リポジトリの根からの相対パス。 */
  source: string
  title: string
  tldr: string
  /** skill: SKILL.md の目印の内側（AGENTS_GUIDE と同じ本文）だけを取り出す。 */
  extract?: 'skill'
}

export const MANUAL_SOURCES: readonly ManualSource[] = [
  {
    path: MANUAL_ROOT,
    source: 'docs/manual/index.md',
    title: 'Synapstor のマニュアル',
    tldr: '製品に同梱のマニュアルの目次。エージェントの手引き・運用の作法・活用方法の取り決め・共有（書き出し・取り込み・git）・記法ガイド・置き場所の分けかた。人が直したノードは同期で上書きしない。',
  },
  {
    path: `${MANUAL_ROOT}/agents`,
    source: 'skills/synapstor-agent/SKILL.md',
    title: 'エージェントの手引き（Synapstor agent guide）',
    tldr: 'How agents read (search_index then fetch_node), write safely (base_rev, tldr), handle proposals, report status and share tasks. Same text as AGENTS.md / SKILL.md.',
    extract: 'skill',
  },
  {
    path: `${MANUAL_ROOT}/practices`,
    source: 'docs/manual/practices.md',
    title: '運用の作法（コンテキストを節約する読み書き）',
    tldr: 'どのチームにも勧める使いかた: 読む量の絞り方（briefing・outline_only・sections）、書く前に探す・1 話題 1 ノード・書かないもの、置き場所、ADR と仕様の直し方、提案の束ね方、報告と引き継ぎの型。',
  },
  {
    path: `${MANUAL_ROOT}/usage-agreement`,
    source: 'docs/manual/usage-agreement.md',
    title: '活用方法の取り決め',
    tldr: 'エージェントごとに使い方を 1 回決め人が承認する手順。置き場所 /users/<持ち主>/agents/<名前>、承認 = 現役＋保護、fetch_node の印で見分ける、8 項目の雛形。',
  },
  {
    path: `${MANUAL_ROOT}/sharing`,
    source: 'docs/manual/sharing.md',
    title: 'ナレッジの共有（書き出し・取り込み・git で受け渡す）',
    tldr: 'ほかの Synapstor とのやり取り: .md・バンドル・展開した木（--dir）の書き出し、取り込み（下書き・非信頼・手元の編集を守る）、git で受け渡す手順（pull・push・ブランチの切り替えは手動）。',
  },
  {
    path: `${MANUAL_ROOT}/spec-writing`,
    source: 'docs/manual/spec-writing.md',
    title: '仕様の書き方（要件 ID と受け入れ条件）',
    tldr: '仕様は Markdown のまま、要件 ID（AUTH-12）と受け入れ条件（gherkin・AC:）だけに形を与える。反映レベル off/light/strict をタグ spec:<level>・project ノード・/ops/health で決める。task は req:<id>。',
  },
  {
    path: `${MANUAL_ROOT}/templates`,
    source: 'docs/manual/templates.md',
    title: 'テンプレートと移動',
    tldr: 'タグ template のノードを写して日報などを作る（{{date}} などの置き換え、template-path の印、Web の「このテンプレートから作る」、create_node の from_template）と、人とエージェントの移動の違い。',
  },
  {
    path: `${MANUAL_ROOT}/notation`,
    source: 'docs/guide/notation.md',
    title: '記法ガイド',
    tldr: '本文で使える記法の入口と基本: GFM・アラート・数式・リンク・添付・スライド。front matter を書かない、警告の直し方、秘密を書かない。',
  },
  {
    path: `${MANUAL_ROOT}/notation/diagrams`,
    source: 'docs/guide/notation-diagrams.md',
    title: '図の記法（mermaid・wireframe）',
    tldr: '本文の図の書き方: mermaid（流れ・状態・シーケンス）と wireframe（画面の案、1 行 1 部品・2 空白の入れ子）。検査と警告の扱い。',
  },
  {
    path: `${MANUAL_ROOT}/notation/style`,
    source: 'docs/guide/notation-style.md',
    title: '表と段落の型',
    tldr: '表 1 つ・段落 1 つだけの見た目を変える印 <!-- style: 名前 --> の書き方。型はデザイン（/ops/design/）に置く。',
  },
]

/** 記法ガイド同士のリンクを KB のパスへ。ほかの .md へのリンクは KB に無いので、リポジトリの場所を文字で示す。 */
const GUIDE_LINKS: Record<string, string> = {
  'notation.md': `${MANUAL_ROOT}/notation`,
  'notation-diagrams.md': `${MANUAL_ROOT}/notation/diagrams`,
  'notation-style.md': `${MANUAL_ROOT}/notation/style`,
}

function rewriteLinks(body: string, sourcePath: string): string {
  const dir = sourcePath.slice(0, sourcePath.lastIndexOf('/') + 1)
  return body.replace(/\[([^\]\n]+)\]\(([a-z0-9._-]+\.md)(#[^)\s]*)?\)/gi, (_whole, text: string, file: string, anchor: string | undefined) => {
    const target = GUIDE_LINKS[file]
    if (target) return `[${text}](${target}${anchor ?? ''})`
    return `${text}（リポジトリの \`${dir}${file}\`）`
  })
}

function extractSkill(text: string): string {
  const start = text.indexOf('<!-- synapstor:start -->')
  const end = text.indexOf('<!-- synapstor:end -->')
  if (start === -1 || end === -1) throw new Error('SKILL.md に synapstor:start / end の目印がありません')
  const inner = text.slice(start + '<!-- synapstor:start -->'.length, end).replace(/^\n+/, '')
  return `# Synapstor agent guide\n\nThe same rules as the Synapstor section of AGENTS.md and \`skills/synapstor-agent/SKILL.md\`. If a project's AGENTS.md has a newer section, follow that one.\n\n${inner.replace(/^## Synapstor \(shared knowledge base\)\n\n/, '')}`
}

export function renderManualPages(read: (repoPath: string) => string): ManualPage[] {
  return MANUAL_SOURCES.map((source) => {
    const raw = read(source.source).replace(/\r\n/g, '\n')
    const body = source.extract === 'skill' ? extractSkill(raw) : rewriteLinks(raw, source.source)
    return { path: source.path, title: source.title, tldr: source.tldr, body: body.endsWith('\n') ? body : `${body}\n` }
  })
}
