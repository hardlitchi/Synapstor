import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Web のビルド（packages/web/dist）の配信。SPA なので、ファイルが無いパスには index.html を返す。
 * 依存を足さず手で書いているのは、必要なのが「dist の中だけを読む」「MIME を付ける」の 2 つだけで、
 * 置き場所の外を読まないことをここで確かめておきたいため。
 */

/** モノレポの中では server/dist から見て ../../web/dist。npm で配る形にするときは config で渡す。 */
export function defaultWebDistDir(): string {
  return fileURLToPath(new URL('../../web/dist/', import.meta.url))
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
}

export interface StaticSite {
  /** 見つからなければ null（SPA の fallback も無いとき）。 */
  serve(pathname: string, acceptsHtml: boolean): Response | null
}

export function createStaticSite(rootDir: string | null): StaticSite | null {
  if (!rootDir) return null
  const root = resolve(rootDir)
  const index = join(root, 'index.html')
  if (!existsSync(index)) return null

  const fileResponse = (path: string, immutable: boolean): Response => {
    const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'
    return new Response(readFileSync(path), {
      headers: {
        'content-type': type,
        // Vite のハッシュ付きファイルは中身が変われば名前も変わるので長く持たせる。index.html は毎回取り直す
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  return {
    serve(pathname, acceptsHtml) {
      let decoded: string
      try {
        decoded = decodeURIComponent(pathname)
      } catch {
        return null
      }
      if (decoded.includes('\0')) return null
      const target = normalize(join(root, decoded))
      // `..` で dist の外へ出るパスは読まない
      if (target !== root && !target.startsWith(root + sep)) return null
      if (target !== root && existsSync(target) && statSync(target).isFile()) {
        return fileResponse(target, target.includes(`${sep}assets${sep}`))
      }
      // 拡張子つきのパス（/assets/x.js）が無いのは本当に無い。画面のパスだけ index.html に落とす
      if (acceptsHtml && extname(decoded) === '') return fileResponse(index, false)
      // `/p/<ノードのパス>` は画面のパス。ノードのパスは . を含められる（/p/docs/v1.2）ので、拡張子に見えても index.html
      if (acceptsHtml && decoded.startsWith('/p/')) return fileResponse(index, false)
      if (decoded === '/' || decoded === '') return fileResponse(index, false)
      return null
    },
  }
}
