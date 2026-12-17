/**
 * 「エージェントをつなぐ」（/connect）の中身。クライアントごとの登録の手順を、この serve の URL を埋めて組み立てる。
 *
 * 画面（ConnectView.vue）から切り離して純粋な関数にしているのは、URL の埋め込みと JSON の形を
 * vitest で確かめるため（web は UI テストを書かないが、DOM の要らない組み立ては検査する。decisions §19）。
 *
 * 書式の出どころは各クライアントの公式文書（2026-10-30 時点）。実際に動かして確かめたものは
 * docs/design/compat-report.md の 4 つ（Claude Code・Gemini CLI・Codex CLI・MCP Inspector）だけで、
 * それ以外は verified: false にして画面に「未検証」と出す。設定ファイルの書式は版で変わりやすく、
 * 確かめていないものを確かなように見せると、つながらないときに利用者が Synapstor の側を疑ってしまうため。
 */

export type ClientId =
  | 'claude-ai'
  | 'gemini-web'
  | 'claude-code'
  | 'gemini-cli'
  | 'antigravity'
  | 'vscode'
  | 'copilot-cli'
  | 'cursor'
  | 'codex'
  | 'inspector'

/**
 * Synapstor の OAuth でつなげるか（既定の設定で）。
 * - yes: 既定のまま使える（戻り先が claude.ai / claude.com か、ループバック）
 * - redirect-host: クライアントの戻り先のホストを SYNAPSTOR_OAUTH_REDIRECT_HOSTS に足せば使える
 * - no: クライアントが OAuth に対応していない（か、文書に書かれていない）
 */
export type OAuthSupport = 'yes' | 'redirect-host' | 'no'

export type AuthMode = 'oauth' | 'token'

export interface ConnectContext {
  /** クライアントに入れる MCP の URL（`<公開 URL>/mcp`）。 */
  mcpUrl: string
  /** この serve で OAuth が有効か（https の公開 URL があるときだけ）。 */
  oauthEnabled: boolean
}

export interface GuideStep {
  title: string
  /** 手順の前に添える説明。 */
  note?: string
  code?: { lang: 'bash' | 'json' | 'toml'; text: string }
}

export interface ClientGuide {
  id: ClientId
  name: string
  /** トークンを発行するときの actor（`agent:<名前>`）。版の作者とダッシュボードのセッションの持ち主になる。 */
  actor: string
  oauth: OAuthSupport
  /** OAuth の戻り先のホスト（oauth が redirect-host のとき、REDIRECT_HOSTS に足すもの）。 */
  redirectHost?: string
  /** 静的トークン（Bearer）でつなげるか。claude.ai のカスタムコネクタはヘッダーを付けられない。 */
  token: boolean
  verified: boolean
  /** Synapstor の OAuth の流れ（DCR → 同意 → トークン）をそのクライアントの戻り先の形で確かめたか（scripts/e2e.mjs）。確かめたものだけ OAuth を既定にする。 */
  oauthVerified?: boolean
  docsUrl: string
  /** 手順の後に添える注意。 */
  notes: (ctx: ConnectContext, mode: AuthMode) => string[]
  steps: (ctx: ConnectContext, mode: AuthMode) => GuideStep[]
}

/** 手順の例に入れるトークンの見本。本物のトークンを画面に出さない（画面共有や写真で漏れないように）。 */
export const TOKEN_PLACEHOLDER = 'syn_xxxxxxxx'

/** 公開 URL（パスなし）から MCP の URL を作る。末尾の / は 1 つにまとめる。 */
export function mcpUrlFor(origin: string): string {
  // localhost で開いていても、クライアントには 127.0.0.1 を渡す。serve の既定の待受は 127.0.0.1 だけで、
  // localhost を ::1（IPv6）に先に解決するクライアントは「接続拒否」になるため。ループバックの名前どうしなので
  // serve の Host の許可リストはどちらも通る
  return `${origin.replace(/\/+$/, '').replace(/^(https?:\/\/)localhost(?=[:/]|$)/i, '$1127.0.0.1')}/mcp`
}

/** トークンの発行のコマンド。Docker（compose）と、ホストに入れた CLI の 2 通り。 */
export function tokenCommands(actor: string): { docker: string; native: string } {
  return {
    docker: `docker compose exec synapstor synapstor token create --actor ${actor}`,
    native: `synapstor token create --actor ${actor}`,
  }
}

/** シェルに貼る引数を単引用符で囲む。URL に & などが入っても壊れないように。 */
function sq(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

const BEARER = `Bearer ${TOKEN_PLACEHOLDER}`

/** OAuth の同意画面で「書き込みの名前」を変えるよう促す。ループバックの既定の名前は claude-code なので。 */
function renameOnConsent(actor: string): string {
  return `同意画面の「書き込みの名前」を ${actor.replace(/^agent:/, '')} に変えると、ダッシュボードでどのクライアントか分かります（ループバックの戻り先の既定は claude-code）。`
}

export const CLIENTS: readonly ClientGuide[] = [
  {
    id: 'claude-ai',
    oauthVerified: true,
    name: 'Claude（claude.ai・Desktop・スマホ）',
    actor: 'agent:claude-web',
    oauth: 'yes',
    token: false,
    verified: false,
    docsUrl: 'https://support.claude.com/en/articles/11175166',
    notes: () => [
      'claude.ai の接続は Anthropic のサーバーから来るので、https の公開 URL に外から届く必要があります。',
      '組織のプランでは、カスタムコネクタの追加に管理者の権限が要ることがあります。',
      'Claude Desktop とスマホのアプリには、claude.ai で追加したコネクタがそのまま出ます。',
    ],
    steps: (ctx) => [
      { title: '設定 →「コネクタ」→「カスタムコネクタを追加」を開く' },
      {
        title: 'URL を入れて追加する',
        note: 'OAuth のクライアント ID・シークレットの欄は空のままにします（動的クライアント登録でつながります）。',
        code: { lang: 'bash', text: ctx.mcpUrl },
      },
      { title: '「接続」を押し、開いた Synapstor の同意画面で「許可する」を押す', note: 'ログインしていなければ、同意画面の「パスキーでログイン」から入ります。' },
    ],
  },
  {
    id: 'gemini-web',
    oauthVerified: true,
    name: 'Gemini（カスタムコネクタ）',
    actor: 'agent:gemini-web',
    oauth: 'yes',
    token: false,
    verified: false,
    docsUrl: 'https://gemini.google.com',
    notes: () => [
      'Gemini のカスタムコネクタは Google のサーバーから来るので、https の公開 URL に外から届く必要があります。',
      'SYNAPSTOR_OAUTH_REDIRECT_HOSTS を手動で指定している場合は、oauth-redirect.googleusercontent.com・oauth-redirect-sandbox.googleusercontent.com・oauth-redirect-test.googleusercontent.com（Gemini Enterprise は vertexaisearch.cloud.google.com）も含めます。空のままなら既定で許可されます。',
    ],
    steps: (ctx) => [
      { title: 'Gemini の設定からカスタムコネクタ（MCP サーバー）の追加を開く' },
      {
        title: 'URL を入れて追加する',
        note: 'OAuth のクライアント ID・シークレットの欄は空のままにします（動的クライアント登録でつながります）。',
        code: { lang: 'bash', text: ctx.mcpUrl },
      },
      { title: '接続を進め、開いた Synapstor の同意画面で「許可する」を押す', note: 'ログインしていなければ、同意画面の「パスキーでログイン」から入ります。' },
    ],
  },
  {
    id: 'claude-code',
    oauthVerified: true,
    name: 'Claude Code',
    actor: 'agent:claude-code',
    oauth: 'yes',
    token: true,
    verified: true,
    docsUrl: 'https://code.claude.com/docs/en/mcp',
    notes: (_ctx, mode) => [
      mode === 'oauth'
        ? '戻り先は http://localhost:<ポート>/callback です。SYNAPSTOR_OAUTH_ALLOW_LOOPBACK を off にしていると断られます。'
        : 'スコープは既定の local（自分だけ・このプロジェクトだけ）か --scope user にします。--scope project は .mcp.json にトークンが入り、リポジトリで共有されてしまいます。',
    ],
    steps: (ctx, mode) =>
      mode === 'oauth'
        ? [
            { title: '登録する', code: { lang: 'bash', text: `claude mcp add --transport http synapstor ${sq(ctx.mcpUrl)}` } },
            { title: '対話画面で /mcp → synapstor →「Authenticate」を選び、ブラウザの同意画面で「許可する」を押す' },
          ]
        : [
            {
              title: '登録する',
              code: { lang: 'bash', text: `claude mcp add --transport http synapstor ${sq(ctx.mcpUrl)} \\\n  --header "Authorization: ${BEARER}"` },
            },
            { title: 'つながったか確かめる（✓ Connected）', code: { lang: 'bash', text: 'claude mcp list' } },
          ],
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    actor: 'agent:gemini-cli',
    oauth: 'yes',
    token: true,
    verified: true,
    docsUrl: 'https://geminicli.com/docs/tools/mcp-server',
    notes: (_ctx, mode) =>
      mode === 'oauth'
        ? [
            'OAuth は未検証です。Gemini CLI は戻り先として http://localhost:7777/oauth/callback を待ち受けます。同じ端末で Synapstor を 7777 番で動かしていると取り合いになるので、その場合はトークンを使ってください。',
            renameOnConsent('agent:gemini-cli'),
          ]
        : ['既定のスコープは project ですが、信頼していないフォルダでは断られます。--scope user なら ~/.gemini/settings.json に書かれます。'],
    steps: (ctx, mode) =>
      mode === 'oauth'
        ? [
            { title: '登録する', code: { lang: 'bash', text: `gemini mcp add --scope user --transport http synapstor ${sq(ctx.mcpUrl)}` } },
            { title: '対話画面で認証する（ブラウザで同意画面が開く）', code: { lang: 'bash', text: '/mcp auth synapstor' } },
          ]
        : [
            {
              title: '登録する',
              code: { lang: 'bash', text: `gemini mcp add --scope user --transport http synapstor ${sq(ctx.mcpUrl)} \\\n  -H "Authorization: ${BEARER}"` },
            },
            { title: 'つながったか確かめる', code: { lang: 'bash', text: 'gemini mcp list' } },
            {
              title: '書かれる設定（~/.gemini/settings.json）',
              code: { lang: 'json', text: json({ mcpServers: { synapstor: { type: 'http', url: ctx.mcpUrl, headers: { Authorization: BEARER } } } }) },
            },
          ],
  },
  {
    id: 'antigravity',
    oauthVerified: true,
    name: 'Antigravity',
    actor: 'agent:antigravity',
    oauth: 'redirect-host',
    redirectHost: 'antigravity.google',
    token: true,
    verified: false,
    docsUrl: 'https://antigravity.google/docs/mcp',
    notes: (_ctx, mode) =>
      mode === 'oauth'
        ? [
            'Antigravity の戻り先は https://antigravity.google/oauth-callback です。Synapstor の .env に SYNAPSTOR_OAUTH_REDIRECT_HOSTS=claude.ai,claude.com,antigravity.google と書いて再起動します（書くと既定の claude.ai / claude.com を置き換えるので、両方を並べます）。',
            renameOnConsent('agent:antigravity'),
            '「The authorization code is invalid」「issued to a different client」と出たら、同意の途中で Antigravity が認証をやり直しています。前のコードは使えないので、開いている同意画面を閉じ、Authenticate を 1 回だけ押して、新しく開いた画面で許可したコードをすぐに貼ります。',
          ]
        : [
            '全体の設定は ~/.gemini/config/mcp_config.json、そのワークスペースだけなら <workspace>/.agents/mcp_config.json です。',
            'リモートは Streamable HTTP だけで、キーは serverUrl です（httpUrl は使えません）。',
          ],
    steps: (ctx, mode) =>
      mode === 'oauth'
        ? [
            { title: 'エージェントパネルの「…」→「MCP Servers」→「Manage MCP Servers」→「View raw config」で設定を開く' },
            { title: '次を書き足す', code: { lang: 'json', text: json({ mcpServers: { synapstor: { serverUrl: ctx.mcpUrl } } }) } },
            { title: '設定 →「Customizations」で synapstor の「Authenticate」を押し、同意画面で許可して、表示されたコードを設定の欄に貼る' },
          ]
        : [
            { title: 'エージェントパネルの「…」→「MCP Servers」→「Manage MCP Servers」→「View raw config」で設定を開く' },
            {
              title: '次を書き足す',
              code: { lang: 'json', text: json({ mcpServers: { synapstor: { serverUrl: ctx.mcpUrl, headers: { Authorization: BEARER } } } }) },
            },
            { title: 'MCP Servers の一覧に synapstor が出て、ツールが 8 個（プラグインがあればさらに）見えることを確かめる' },
          ],
  },
  {
    id: 'vscode',
    name: 'VS Code（GitHub Copilot）',
    actor: 'agent:vscode-copilot',
    oauth: 'yes',
    token: true,
    verified: false,
    docsUrl: 'https://code.visualstudio.com/docs/agents/reference/mcp-configuration',
    notes: (_ctx, mode) =>
      mode === 'oauth'
        ? [
            'VS Code は動的クライアント登録で OAuth を始めます（未検証）。同意画面の戻り先がループバック以外（例 vscode.dev）なら、そのホストを SYNAPSTOR_OAUTH_REDIRECT_HOSTS に足してください。',
            renameOnConsent('agent:vscode-copilot'),
          ]
        : [
            '${input:…} は起動時にトークンを尋ね、VS Code の秘密の保管場所に覚えます。.vscode/mcp.json にトークンそのものを書かないので、リポジトリに入れても漏れません。',
            'Copilot の「Global」に足した設定は ~/.copilot/mcp-config.json に書かれ、GitHub Copilot CLI と共有されます。',
          ],
    steps: (ctx, mode) =>
      mode === 'oauth'
        ? [
            {
              title: 'ワークスペースの .vscode/mcp.json に書く（コマンドパレットの「MCP: Add Server」→「HTTP」でも同じ）',
              code: { lang: 'json', text: json({ servers: { synapstor: { type: 'http', url: ctx.mcpUrl } } }) },
            },
            { title: '「MCP: List Servers」で synapstor を起動し、出てきた認証の確認で許可して同意画面に進む' },
          ]
        : [
            {
              title: 'ワークスペースの .vscode/mcp.json に書く',
              code: {
                lang: 'json',
                text: json({
                  inputs: [{ type: 'promptString', id: 'synapstor-token', description: 'Synapstor の接続トークン', password: true }],
                  servers: { synapstor: { type: 'http', url: ctx.mcpUrl, headers: { Authorization: 'Bearer ${input:synapstor-token}' } } },
                }),
              },
            },
            { title: '「MCP: List Servers」で synapstor を起動し、尋ねられたらトークンを貼る' },
            { title: 'チャットをエージェントのモードにして、ツールの一覧に synapstor が出ることを確かめる' },
          ],
  },
  {
    id: 'copilot-cli',
    name: 'GitHub Copilot CLI',
    actor: 'agent:copilot-cli',
    oauth: 'no',
    token: true,
    verified: false,
    docsUrl: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers',
    notes: () => [
      '公式文書に OAuth の記述が無いので、トークンでつなぎます。',
      '設定は ~/.copilot/mcp-config.json に書かれます。プロジェクトの .mcp.json / .github/mcp.json にも書けますが、トークンが入るのでリポジトリに入れないでください。',
    ],
    steps: (ctx) => [
      {
        title: '登録する（対話画面の /mcp add でも同じ）',
        code: { lang: 'bash', text: `copilot mcp add --transport http synapstor ${sq(ctx.mcpUrl)} \\\n  --header "Authorization: ${BEARER}"` },
      },
      { title: 'つながったか確かめる', code: { lang: 'bash', text: 'copilot mcp get synapstor' } },
      {
        title: '書かれる設定（~/.copilot/mcp-config.json）',
        code: { lang: 'json', text: json({ mcpServers: { synapstor: { type: 'http', url: ctx.mcpUrl, headers: { Authorization: BEARER }, tools: ['*'] } } }) },
      },
    ],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    actor: 'agent:cursor',
    oauth: 'yes',
    token: true,
    verified: false,
    docsUrl: 'https://cursor.com/docs/mcp',
    notes: (_ctx, mode) =>
      mode === 'oauth'
        ? [
            'デスクトップアプリの戻り先は http://localhost:8787/callback（ループバック）なので、既定の設定で受けます（未検証）。Web・クラウドのエージェントから使うなら www.cursor.com を SYNAPSTOR_OAUTH_REDIRECT_HOSTS に足します。',
            renameOnConsent('agent:cursor'),
          ]
        : ['${env:SYNAPSTOR_TOKEN} は Cursor を起動したシェルの環境変数から読みます。設定ファイルにトークンを書かずに済みます。'],
    steps: (ctx, mode) =>
      mode === 'oauth'
        ? [
            { title: '~/.cursor/mcp.json（そのプロジェクトだけなら .cursor/mcp.json）に書く', code: { lang: 'json', text: json({ mcpServers: { synapstor: { url: ctx.mcpUrl } } }) } },
            { title: 'Settings → MCP で synapstor の「Connect」（ログイン）を押し、同意画面で許可する' },
          ]
        : [
            {
              title: '~/.cursor/mcp.json（そのプロジェクトだけなら .cursor/mcp.json）に書く',
              code: { lang: 'json', text: json({ mcpServers: { synapstor: { url: ctx.mcpUrl, headers: { Authorization: 'Bearer ${env:SYNAPSTOR_TOKEN}' } } } }) },
            },
            { title: 'トークンを環境変数に入れてから Cursor を起動する', code: { lang: 'bash', text: `export SYNAPSTOR_TOKEN=${TOKEN_PLACEHOLDER}\ncursor .` } },
          ],
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    actor: 'agent:codex',
    oauth: 'yes',
    token: true,
    verified: true,
    docsUrl: 'https://developers.openai.com/codex/mcp',
    notes: (_ctx, mode) =>
      mode === 'oauth'
        ? ['OAuth（codex mcp login）は未検証です。戻り先はループバックです。', renameOnConsent('agent:codex')]
        : ['トークンは設定ファイル（~/.codex/config.toml）に書かず、環境変数 SYNAPSTOR_TOKEN から読ませます。'],
    steps: (ctx, mode) =>
      mode === 'oauth'
        ? [
            { title: '登録する', code: { lang: 'bash', text: `codex mcp add synapstor --url ${sq(ctx.mcpUrl)}` } },
            { title: 'ログインする（ブラウザで同意画面が開く）', code: { lang: 'bash', text: 'codex mcp login synapstor' } },
          ]
        : [
            { title: '登録する', code: { lang: 'bash', text: `codex mcp add synapstor --url ${sq(ctx.mcpUrl)} --bearer-token-env-var SYNAPSTOR_TOKEN` } },
            { title: 'トークンを環境変数に入れて起動する', code: { lang: 'bash', text: `export SYNAPSTOR_TOKEN=${TOKEN_PLACEHOLDER}\ncodex` } },
            {
              title: '書かれる設定（~/.codex/config.toml）',
              code: { lang: 'toml', text: `[mcp_servers.synapstor]\nurl = ${JSON.stringify(ctx.mcpUrl)}\nbearer_token_env_var = "SYNAPSTOR_TOKEN"` },
            },
          ],
  },
  {
    id: 'inspector',
    name: 'MCP Inspector（動作確認）',
    actor: 'agent:inspector',
    oauth: 'no',
    token: true,
    verified: true,
    docsUrl: 'https://modelcontextprotocol.io/docs/tools/inspector',
    notes: () => ['--strict はツールのスキーマの移植性の問題を表示し、重大なものがあれば終了コード 6 で止まります。'],
    steps: (ctx) => [
      {
        title: 'ツールの一覧を取る',
        code: {
          lang: 'bash',
          text: `npx -y @modelcontextprotocol/inspector --cli ${sq(ctx.mcpUrl)} --transport http \\\n  --header "Authorization: ${BEARER}" --method tools/list --strict`,
        },
      },
      {
        title: 'ツールを呼ぶ',
        code: {
          lang: 'bash',
          text: `npx -y @modelcontextprotocol/inspector --cli ${sq(ctx.mcpUrl)} --transport http \\\n  --header "Authorization: ${BEARER}" \\\n  --method tools/call --tool-name search_index --tool-arg query=認証 --tool-arg limit=5`,
        },
      },
    ],
  },
]

export function findClient(id: unknown): ClientGuide | undefined {
  return CLIENTS.find((client) => client.id === id)
}

/**
 * そのクライアントで選べるつなぎかた。先頭が既定。OAuth が serve で無効なら出さない（選んでも同意画面に届かないため）。
 * OAuth を確かめていないクライアントはトークンを先にする。最初に試す道が確かなほうなら、つながらないときに
 * クライアントの側か Synapstor の側かを切り分けやすいので。
 */
export function availableModes(client: ClientGuide, ctx: ConnectContext): AuthMode[] {
  const modes: AuthMode[] = []
  if (client.token) modes.push('token')
  if (client.oauth !== 'no' && ctx.oauthEnabled) {
    if (client.oauthVerified) modes.unshift('oauth')
    else modes.push('oauth')
  }
  return modes
}
