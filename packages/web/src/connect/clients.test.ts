import { describe, expect, it } from 'vitest'

import { availableModes, CLIENTS, findClient, mcpUrlFor, TOKEN_PLACEHOLDER, tokenCommands } from './clients'

const https = { mcpUrl: 'https://kb.example.com/mcp', oauthEnabled: true }
const lan = { mcpUrl: 'http://192.168.1.10:7777/mcp', oauthEnabled: false }

describe('登録の手順', () => {
  it('公開 URL から MCP の URL を作る（末尾の / は 1 つにまとめる）', () => {
    expect(mcpUrlFor('https://kb.example.com')).toBe('https://kb.example.com/mcp')
    expect(mcpUrlFor('https://kb.example.com/')).toBe('https://kb.example.com/mcp')
    // localhost は ::1 に解決されて 127.0.0.1 で待つ serve に届かないことがあるので、127.0.0.1 にする
    expect(mcpUrlFor('http://localhost:7777')).toBe('http://127.0.0.1:7777/mcp')
    expect(mcpUrlFor('http://localhost.example.com:7777')).toBe('http://localhost.example.com:7777/mcp')
  })

  it('id は重ならず、actor は agent:<名前> の形', () => {
    expect(new Set(CLIENTS.map((c) => c.id)).size).toBe(CLIENTS.length)
    for (const client of CLIENTS) expect(client.actor).toMatch(/^agent:[a-z0-9._-]+$/)
    expect(findClient('vscode')?.name).toContain('VS Code')
    expect(findClient('nope')).toBeUndefined()
  })

  it('OAuth が無効な serve では OAuth を選ばせない。claude.ai / gemini-web は選べるものが無くなる。先頭が既定', () => {
    expect(availableModes(findClient('claude-ai')!, https)).toEqual(['oauth'])
    expect(availableModes(findClient('claude-ai')!, lan)).toEqual([])
    expect(availableModes(findClient('gemini-web')!, https)).toEqual(['oauth'])
    expect(availableModes(findClient('gemini-web')!, lan)).toEqual([])
    expect(availableModes(findClient('claude-code')!, https)).toEqual(['oauth', 'token'])
    expect(availableModes(findClient('claude-code')!, lan)).toEqual(['token'])
    expect(availableModes(findClient('copilot-cli')!, https)).toEqual(['token'])
    // OAuth を確かめていないものはトークンが既定
    expect(availableModes(findClient('cursor')!, https)).toEqual(['token', 'oauth'])
  })

  it.each(CLIENTS.map((c) => [c.id, c] as const))('%s: どのつなぎかたでも URL が入り、JSON は読める形', (_id, client) => {
    for (const ctx of [https, lan]) {
      for (const mode of availableModes(client, ctx)) {
        const steps = client.steps(ctx, mode)
        expect(steps.length).toBeGreaterThan(0)
        const codes = steps.flatMap((s) => (s.code ? [s.code] : []))
        if (client.id !== 'claude-ai' || mode === 'oauth') expect(codes.some((c) => c.text.includes(ctx.mcpUrl))).toBe(true)
        for (const code of codes) if (code.lang === 'json') expect(() => JSON.parse(code.text)).not.toThrow()
        // OAuth の手順にトークンを混ぜない（貼る必要が無いのに貼らせない）
        if (mode === 'oauth') expect(codes.every((c) => !c.text.includes(TOKEN_PLACEHOLDER))).toBe(true)
        expect(client.notes(ctx, mode).every((n) => n.length > 0)).toBe(true)
      }
    }
  })

  it('シェルに貼る URL は、記号を含むときだけ単引用符で囲む', () => {
    const code = findClient('claude-code')!.steps({ mcpUrl: 'https://kb.example.com/mcp?x=1&y=2', oauthEnabled: true }, 'oauth')[0]!.code!.text
    expect(code).toContain(`'https://kb.example.com/mcp?x=1&y=2'`)
    expect(findClient('claude-code')!.steps(https, 'oauth')[0]!.code!.text).toBe('claude mcp add --transport http synapstor https://kb.example.com/mcp')
  })

  it('トークンの発行は Docker とホストの CLI の両方を出す', () => {
    expect(tokenCommands('agent:cursor')).toEqual({
      docker: 'docker compose exec synapstor synapstor token create --actor agent:cursor',
      native: 'synapstor token create --actor agent:cursor',
    })
  })
})
