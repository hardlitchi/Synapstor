import type { FrontmatterFieldSpec, SyntaxSpec } from './types.js'

/**
 * YAML Front Matter の既知フィールド一覧。
 * vellum の既知フィールドの一覧です。markdown-core の frontmatter.ts はキーを決め打ちせず汎用の
 * オブジェクトとして読む（Synapstor のメタデータは kind のスキーマが決めるため）ので、この一覧は
 * 解析には使っていません。vellum の文書を取り込むときの対応表として残しています。
 */
export const FRONTMATTER_FIELDS: FrontmatterFieldSpec[] = [
  { key: 'title', type: 'string' },
  { key: 'type', type: 'string' },
  { key: 'tags', type: 'string[]' },
  { key: 'owner', type: 'string', aliases: ['author'] },
  { key: 'date', type: 'string' },
  { key: 'category', type: 'string' },
  { key: 'draft', type: 'boolean' },
  { key: 'layout', type: 'string' },
  { key: 'description', type: 'string' },
]

export const FRONTMATTER_SPEC: SyntaxSpec = {
  id: 'frontmatter',
  title: 'YAML Front Matter',
  description:
    '文書の先頭を `---` で挟んだ YAML ブロック。title/type/tags/owner/date/category/draft/layout/description が既知フィールドで、他のキーは extraFrontmatter として保持されます。',
  category: 'frontmatter',
  examples: [
    {
      markdown: [
        '---',
        'title: Document Title',
        'type: concept',
        'tags:',
        '  - "#design"',
        '  - "#spec"',
        'owner: team-or-author',
        'date: 2026-08-06',
        'category: guide',
        'draft: false',
        'description: Concise overview of this document.',
        '---',
      ].join('\n'),
    },
  ],
  implementationRef: 'markdown-core frontmatter.ts の splitFrontmatter()/joinFrontmatter()',
  roundTripCaveat: 'front matter が無い文書をリッチ編集すると、往復時に自動で足されます。',
}
