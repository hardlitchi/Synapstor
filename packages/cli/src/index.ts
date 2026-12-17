// @synapstor/cli — synapstor コマンド（init / serve / mcp / token / export / migrate）。
// 実行の入口は bin.ts。ここは他から（テストや将来のラッパーから）呼ぶための公開口で、import しても何も実行しない。
// `synapstor mcp` は serve へ HTTP で中継する薄いプロキシにし、DB を直接開かない（decisions §4）。
export { runCli, type CliIo } from './main.js'
export * from './commands.js'
export { CliError, loadProjectConfig, withCore } from './project.js'
export * from './snippets.js'
