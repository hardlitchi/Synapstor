import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const src = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url))

// テストは各パッケージの src 横（*.test.ts）に置き、ルートから一度に回す。
// web は UI テストを書かない方針（decisions §19）なので、DOM の要らない組み立て（src/render の描画、src/connect の登録手順、src/layout のペイン幅の計算、src/api の mock が shared の契約に沿うかの確認）だけを入れる。
// パッケージ間の import は dist ではなく src を見せる。テストのたびに tsc -b を
// 先に走らせなくて済むようにするため。
export default defineConfig({
  resolve: {
    alias: {
      '@synapstor/shared': src('shared'),
      '@synapstor/markdown-core': src('markdown-core'),
      '@synapstor/core': src('core'),
      '@synapstor/mcp': src('mcp'),
      // cli と plugins/ の見本のテストが @synapstor/server を import する。dist ではなく src を見せるのは他と同じ理由
      // （tsc -b を先に走らせなくてもテストが回るように）
      '@synapstor/server': src('server'),
      // web の src が使う別名（packages/web/vite.config.ts と同じ）
      '@': fileURLToPath(new URL('./packages/web/src', import.meta.url)),
    },
  },
  test: {
    // plugins/ は同梱の見本プラグイン（設定ファイル経由で読み込めることを確かめる）
    include: ['packages/*/src/**/*.test.ts', 'plugins/*/src/**/*.test.ts'],
    exclude: ['packages/web/src/!(render|connect|layout|api)/**', '**/node_modules/**', '**/dist/**'],
    environment: 'node',
  },
})
