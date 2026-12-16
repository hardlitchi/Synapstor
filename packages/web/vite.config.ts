import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 開発時は API を serve（127.0.0.1:7777 想定）へ中継する。
// 本番は serve が web の dist を自分で配るので、同一オリジンになる。
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // workspace のパッケージは src を直接読む。package.json の exports は dist を指すので、
      // そのままだと web の build の前にルートで tsc -b を走らせる必要があった（tsconfig.json の paths と対）
      '@synapstor/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)),
      '@synapstor/markdown-core': fileURLToPath(new URL('../markdown-core/src/index.ts', import.meta.url)),
    },
  },
  server: {
    port: 5175,
    // VITE_SYNAPSTOR_MOCK=0 で本物の serve につなぐときの中継。/login も通すのは、serve が出した
    // ログイン URL のポートを 5175 に書き換えて開けば、Cookie が vite のオリジンに付くようにするため
    proxy: {
      '/api': 'http://127.0.0.1:7777',
      '/login': 'http://127.0.0.1:7777',
      // 添付の中身は /api の外（本文に書く URL のまま、shared の fileUrl）
      '/files': 'http://127.0.0.1:7777',
    },
  },
})
