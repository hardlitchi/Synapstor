import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Docker の runtime 段は根の node_modules だけを写し、packages/<name>/node_modules は持ち込まない
 * （Dockerfile の `COPY --from=deps /app/node_modules`）。ある依存の版が web と食い違うなどで npm が
 * パッケージの下に入れ子で置くと、手元とテストでは解決できるのにイメージの中でだけ
 * ERR_MODULE_NOT_FOUND で起動しなくなる（2026-11-13、katex 0.19 への更新で core が落ちた）。
 * イメージに入るパッケージの実行時の依存が、ロックファイルで根に置かれていることを確かめる。
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const IMAGE_PACKAGES = ['shared', 'markdown-core', 'core', 'mcp', 'server', 'cli']

type Lock = { packages: Record<string, { version?: string }> }
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as Lock

describe('Docker イメージに入る依存がロックファイルで根に置かれている', () => {
  for (const name of IMAGE_PACKAGES) {
    const pkg = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const deps = Object.keys(pkg.dependencies ?? {}).filter((dep) => !dep.startsWith('@synapstor/'))
    for (const dep of deps) {
      it(`${name} → ${dep}`, () => {
        expect(lock.packages[`packages/${name}/node_modules/${dep}`], `packages/${name}/node_modules/${dep} に入れ子になっている。版を揃えるか npm dedupe する`).toBeUndefined()
        expect(lock.packages[`node_modules/${dep}`], `node_modules/${dep} が無い`).toBeDefined()
      })
    }
  }
})
