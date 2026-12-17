// @synapstor/mcp — MCP ツール定義（transport 非依存）。
// server パッケージは createMcpServer を /mcp（Streamable HTTP）に、cli は runStdioProxy を
// `synapstor mcp` に使う。ツールの実装は server.ts の 1 か所だけ。
export {
  coreToolDefinitions,
  createMcpServer,
  errorResult,
  SERVER_NAME,
  SERVER_VERSION,
  toolDefinitionsFor,
  type CreateMcpServerOptions,
  type ToolDefinition,
} from './server.js'
export {
  DEFAULT_SYNAPSTOR_URL,
  mcpEndpoint,
  runStdioProxy,
  UpstreamUnavailableError,
  type StdioProxyHandle,
  type StdioProxyOptions,
} from './proxy.js'
export { instructionsFor, normalizeRulesRef, onboardPromptFor, ONBOARD_PROMPT, SYNAPSTOR_INSTRUCTIONS, type InstructionsOptions } from './instructions.js'
export {
  errorText,
  fetchText,
  fitSearchItems,
  mutationText,
  SEARCH_TLDR_MIN_CHARS,
  SEARCH_TOKEN_BUDGET,
  searchFooter,
  searchText,
} from './format.js'
