import { createMcpServer } from '@synapstor/mcp'
import type { FileStore, SynapstorCore } from '@synapstor/core'
import type { Principal } from '@synapstor/shared'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

/**
 * @synapstor/mcp の createMcpServer への橋渡し。
 *
 * app.ts は factory を差し替えられる形で受け取る（テストで偽の McpServer を渡すため）。
 * 既定はこの関数が返す本物の createMcpServer。M2-D と M2-E を並行で書いていた頃の
 * 動的 import は、両方が入ったので静的 import に戻した。
 */

/** createMcpServer が返すもの（SDK の McpServer）のうち、ここで使う部分だけ。 */
export interface McpServerLike {
  connect(transport: Transport): Promise<void>
  close(): Promise<void>
}

export type CreateMcpServer = (core: SynapstorCore, principal: Principal, options: { vendor?: string | null; host?: string | null; readOnly?: boolean; viaHook?: boolean; files?: FileStore | null; issueUpload?: (name: string) => { url: string; ticket: string; expiresAt: Date }; rulesRef?: string; textOnly?: boolean }) => McpServerLike

export function loadCreateMcpServer(): Promise<CreateMcpServer | null> {
  return Promise.resolve((core, principal, options) =>
    createMcpServer(core, principal, { vendor: options.vendor ?? undefined, host: options.host ?? undefined, readOnly: options.readOnly, viaHook: options.viaHook, files: options.files ?? null, issueUpload: options.issueUpload, rulesRef: options.rulesRef, textOnly: options.textOnly }),
  )
}
