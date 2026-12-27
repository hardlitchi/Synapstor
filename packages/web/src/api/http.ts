import type {
  MoveNodeResponse,
  SimilarityStatus,
  SimilarMapResponse,
  SimilarPairsResponse,
  SimilarResponse,
  AuthMeResponse,
  ConnectCodeResponse,
  CreateUserRequest,
  CreateUserResponse,
  DashboardSummary,
  PinsResponse,
  NodeUsageResponse,
  UsageResponse,
  LinkCardsResponse,
  LinkCardsRefreshResponse,
  DesignsResponse,
  HealthResponse,
  ListWorktreesResponse,
  Worktree,
  DiffResponse,
  GetNodeResponse,
  GetRevisionResponse,
  ListArchiveLogResponse,
  ListActivityResponse,
  GraphResponse,
  ListNodesResponse,
  ListFilesResponse,
  ListUnusedFilesResponse,
  PurgeFileResponse,
  LookupNodesResponse,
  ResolveNodeResponse,
  PurgeNodeResponse,
  ListPurgeLogResponse,
  ListProposalsResponse,
  MergePreviewResponse,
  ListRevisionsResponse,
  ListSessionsResponse,
  ListAuthEventsResponse,
  ListApiTokensResponse,
  ListOAuthGrantsResponse,
  ListPasskeysResponse,
  ListUsersResponse,
  RevokeOtherSessionsResponse,
  SuspendUserResponse,
  UpdateTokenOwnerResponse,
  IssueTicketRequest,
  LoginTicketResponse,
  PasskeyRegisteredResponse,
  PasskeySummary,
  MutationResult,
  ReleaseTaskResult,
  ReviewResult,
  TreeResponse,
  UploadFileResponse,
  UploadSettingsResponse,
  FileRecord,
  ExportPreview,
  ImportPlan,
  UserRecord,
} from '@synapstor/shared'
import { fileUrl } from '@synapstor/shared'

import { apiUrl, downloadPost, postForm, request, toQuery, upload } from './client'
import type { SynapstorApi } from './types'

/** 本物の /api（docs/design/api.md）を呼ぶ実装。 */
export function createHttpApi(): SynapstorApi {
  const enc = encodeURIComponent

  return {
    label: 'serve',
    isMock: false,

    // 起動時の確認は 401 が「普通の結果」なので、全体の未ログイン通知は鳴らさない（呼び手が見る）
    me: () => request<AuthMeResponse>('GET', '/api/auth/me', undefined, { quiet401: true }),
    logout: () => request<null>('POST', '/api/auth/logout').then(() => undefined),
    issueLoginUrl: (body?: IssueTicketRequest) => request<LoginTicketResponse>('POST', '/api/auth/tickets', body),
    listUsers: () => request<ListUsersResponse>('GET', '/api/users'),
    registerUser: (body: CreateUserRequest) => request<CreateUserResponse>('POST', '/api/users', body),
    suspendUser: (actor, reason) => request<SuspendUserResponse>('POST', `/api/users/${enc(actor)}/suspend`, reason ? { reason } : {}),
    activateUser: (actor) => request<{ user: UserRecord }>('POST', `/api/users/${enc(actor)}/activate`),
    listTokens: () => request<ListApiTokensResponse>('GET', '/api/tokens'),
    updateTokenOwner: (id, owner) => request<UpdateTokenOwnerResponse>('POST', `/api/tokens/${enc(id)}/owner`, { owner }),
    listOAuthGrants: () => request<ListOAuthGrantsResponse>('GET', '/api/oauth/grants'),
    revokeOAuthGrant: (id) => request<null>('POST', `/api/oauth/grants/${enc(id)}/revoke`).then(() => undefined),
    listAuthEvents: (before) => request<ListAuthEventsResponse>('GET', `/api/auth/events${toQuery({ before })}`),

    // ログイン前に呼ぶので、401 で「ログインの案内」へ飛ばさない（呼び手がその場で伝える）
    passkeyLoginOptions: () => request<PublicKeyCredentialRequestOptionsJSON>('POST', '/api/auth/passkeys/login/options', undefined, { quiet401: true }),
    passkeyLoginVerify: (response) => request<unknown>('POST', '/api/auth/passkeys/login/verify', response, { quiet401: true }).then(() => undefined),
    passkeyRegisterOptions: () => request<PublicKeyCredentialCreationOptionsJSON>('POST', '/api/auth/passkeys/register/options'),
    passkeyRegisterVerify: (response, name) => request<PasskeyRegisteredResponse>('POST', '/api/auth/passkeys/register/verify', { response, ...(name ? { name } : {}) }),
    listPasskeys: () => request<ListPasskeysResponse>('GET', '/api/auth/passkeys'),
    renamePasskey: (id, name) => request<PasskeySummary>('POST', `/api/auth/passkeys/${enc(id)}/rename`, { name }),
    revokePasskey: (id) => request<null>('POST', `/api/auth/passkeys/${enc(id)}/revoke`).then(() => undefined),
    revokeOtherSessions: () => request<RevokeOtherSessionsResponse>('POST', '/api/auth/sessions/revoke-others'),

    listNodes: (params = {}) => request<ListNodesResponse>('GET', `/api/nodes${toQuery({ ...params })}`),
    tree: (parent, status) => request<TreeResponse>('GET', `/api/tree${toQuery({ parent, status: status ? [...status] : undefined })}`),
    lookupNodes: (params) => request<LookupNodesResponse>('GET', `/api/nodes/lookup${toQuery({ ...params })}`),
    resolveNode: (path) => request<ResolveNodeResponse>('GET', `/api/nodes/resolve${toQuery({ path })}`),
    getNode: (id, rev) => request<GetNodeResponse>('GET', `/api/nodes/${enc(id)}${toQuery({ rev })}`),
    createNode: (body) => request<MutationResult>('POST', '/api/nodes', body),
    createQuickTodo: (body) => request<MutationResult>('POST', '/api/todos/quick', body),
    mutateNode: (id, body) => request<MutationResult>('POST', `/api/nodes/${enc(id)}/mutations`, body),
    moveNode: (id, body) => request<MoveNodeResponse>('POST', `/api/nodes/${enc(id)}/move`, body),
    archiveNode: (id, body) => request<MutationResult>('POST', `/api/nodes/${enc(id)}/archive`, body),
    restoreNode: (id, body) => request<MutationResult>('POST', `/api/nodes/${enc(id)}/restore`, body),
    setProtected: (id, body) => request<MutationResult>('POST', `/api/nodes/${enc(id)}/protect`, body),
    listArchiveLog: (params = {}) => request<ListArchiveLogResponse>('GET', `/api/archive-log${toQuery({ ...params })}`),
    purgeNode: (id, body) => request<PurgeNodeResponse>('POST', `/api/nodes/${enc(id)}/purge`, body),
    listPurgeLog: (params = {}) => request<ListPurgeLogResponse>('GET', `/api/purge-log${toQuery({ ...params })}`),
    listActivity: (params = {}) => request<ListActivityResponse>('GET', `/api/activity${toQuery({ ...params, groups: params.groups?.join(',') })}`),
    releaseTask: (id, reason) => request<ReleaseTaskResult>('POST', `/api/nodes/${enc(id)}/release`, reason ? { reason } : {}),
    graph: (params = {}) => request<GraphResponse>('GET', `/api/graph${toQuery({ ...params })}`),
    listDesigns: () => request<DesignsResponse>('GET', '/api/designs'),
    healthReport: (params = {}) =>
      request<HealthResponse>('GET', `/api/health${toQuery({ ...params, rules: params.rules?.join(','), severity: params.severity?.join(',') })}`),
    similarStatus: () => request<SimilarityStatus>('GET', '/api/similar/status'),
    similar: (node, params = {}) => request<SimilarResponse>('GET', `/api/similar${toQuery({ node, ...params })}`),
    similarPairs: (params = {}) =>
      request<SimilarPairsResponse>('GET', `/api/similar/pairs${toQuery({ ...params, include_dismissed: params.include_dismissed ? 'true' : undefined })}`),
    similarMap: (params = {}) => request<SimilarMapResponse>('GET', `/api/similar/map${toQuery({ ...params })}`),
    dismissSimilar: (body) => request<{ ok: true }>('POST', '/api/similar/dismiss', body).then(() => undefined),
    mergeNodes: (body) => request<{ keep: MutationResult; drop: MutationResult }>('POST', '/api/similar/merge', body),

    listRevisions: (nodeId, params = {}) => request<ListRevisionsResponse>('GET', `/api/nodes/${enc(nodeId)}/revisions${toQuery({ ...params })}`),
    getRevision: (revisionId) => request<GetRevisionResponse>('GET', `/api/revisions/${enc(revisionId)}`),
    diff: (nodeId, from, to) => request<DiffResponse>('GET', `/api/nodes/${enc(nodeId)}/diff${toQuery({ from, to })}`),

    listProposals: (params = {}) => request<ListProposalsResponse>('GET', `/api/proposals${toQuery({ ...params })}`),
    mergePreview: (revisionId) => request<MergePreviewResponse>('GET', `/api/proposals/${enc(revisionId)}/merge-preview`),
    approveProposal: (revisionId, body) => request<ReviewResult>('POST', `/api/proposals/${enc(revisionId)}/approve`, body),
    rejectProposal: (revisionId, body) => request<ReviewResult>('POST', `/api/proposals/${enc(revisionId)}/reject`, body),

    listSessions: (params = {}) => request<ListSessionsResponse>('GET', `/api/sessions${toQuery({ ...params })}`),
    dashboard: () => request<DashboardSummary>('GET', '/api/dashboard'),
    uploadSettings: () => request<UploadSettingsResponse>('GET', '/api/settings/uploads'),
    updateUploadSettings: (body) => request<UploadSettingsResponse>('POST', '/api/settings/uploads', body),
    listPins: () => request<PinsResponse>('GET', '/api/pins'),
    pinNode: (nodeId) => request<PinsResponse>('POST', `/api/pins/${enc(nodeId)}`),
    unpinNode: (nodeId) => request<PinsResponse>('POST', `/api/pins/${enc(nodeId)}/unpin`),
    usage: (params = {}) => request<UsageResponse>('GET', `/api/usage${toQuery({ ...params })}`),
    nodeUsage: (nodeId, params = {}) => request<NodeUsageResponse>('GET', `/api/nodes/${enc(nodeId)}/usage${toQuery({ ...params })}`),
    recordRead: (nodeId) => request<{ counted: true }>('POST', `/api/nodes/${enc(nodeId)}/read`),
    // URL にはカンマが入りうるので、toQuery の「カンマで繋ぐ」ではなく url= を繰り返す
    listLinkCards: (urls) => request<LinkCardsResponse>('GET', `/api/link-cards?${urls.map((u) => `url=${encodeURIComponent(u)}`).join('&')}`),
    refreshLinkCards: (nodeId) => request<LinkCardsRefreshResponse>('POST', '/api/link-cards/refresh', { node_id: nodeId }),
    listWorktrees: (params = {}) => request<ListWorktreesResponse>('GET', `/api/worktrees${toQuery({ ...params })}`),
    markWorktreeGone: (id) => request<{ worktree: Worktree }>('POST', `/api/worktrees/${enc(id)}/gone`),
    refreshForge: () => request<{ repos: number; failed: number }>('POST', '/api/forge/refresh'),
    createConnectCode: (host) => request<ConnectCodeResponse>('POST', '/api/connect-codes', host ? { host } : {}),

    uploadFile: (file, name) => upload<UploadFileResponse>(`/api/files${toQuery({ name })}`, file),
    listFiles: (ids) => (ids.length === 0 ? Promise.resolve({ items: [] }) : request<ListFilesResponse>('GET', `/api/files${toQuery({ ids })}`)),
    nodeFiles: (nodeId) => request<ListFilesResponse>('GET', `/api/nodes/${enc(nodeId)}/files`),
    archiveFile: (id) => request<{ file: FileRecord }>('POST', `/api/files/${enc(id)}/archive`),
    listUnusedFiles: () => request<ListUnusedFilesResponse>('GET', '/api/files/unused'),
    purgeFile: (id, body) => request<PurgeFileResponse>('POST', `/api/files/${enc(id)}/purge`, body),
    // 中身は /api の外（/files/…）。本文に書く URL と同じ形にして、ブラウザのキャッシュを本文の表示と共有する
    fileHref: (file, options = {}) => apiUrl(`${fileUrl(file.id, file.name)}${options.download ? '?download=1' : ''}`),

    exportPreview: (body) => request<ExportPreview>('POST', '/api/export', { ...body, preview: true }),
    // 名前が返らなかったとき（古いプロキシが見出しを落とす）の控え。形式だけは合わせる
    exportDownload: (body) => downloadPost('/api/export', body, body.format === 'md' ? 'synapstor.md' : 'synapstor.synapstor.zip'),
    importFiles(files, options) {
      const form = new FormData()
      for (const file of files) form.append('file', file, file.name)
      if (options.dryRun) form.append('dry_run', '1')
      if (options.prefix) form.append('prefix', options.prefix)
      if (options.conflict) form.append('conflict', options.conflict)
      if (options.status) form.append('status', options.status)
      if (options.expect) form.append('expect', options.expect)
      return postForm<ImportPlan>('/api/import', form)
    },

    subscribe(onChange, { pollMs, onMode }) {
      let source: EventSource | null = null
      let timer: ReturnType<typeof setInterval> | null = null
      let stopped = false

      /**
       * SSE が開けないとき（古いプロキシが切る・未ログインで 401）はポーリングに落ちる。
       * EventSource は自分で再接続を繰り返すが、404 のように二度と開かない相手に
       * 繰り返させても無駄なので、最初の接続で失敗したら閉じて切り替える。
       */
      const fallback = () => {
        source?.close()
        source = null
        if (stopped || timer) return
        onMode?.('poll')
        timer = setInterval(() => onChange({ seq: null, kind: 'poll' }), pollMs)
      }

      if (typeof EventSource === 'undefined') {
        fallback()
      } else {
        let opened = false
        source = new EventSource(apiUrl('/api/events'), { withCredentials: true })
        const opened_ = () => {
          if (opened) return
          opened = true
          onMode?.('sse')
        }
        source.onopen = opened_
        // serve は名前つきの event（ready / change / session、api.md）で送る。名前つきの event は
        // onmessage には来ないので、名前ごとに聞く
        source.addEventListener('ready', opened_)
        source.addEventListener('change', (event) => {
          const seq = Number((event as MessageEvent<string>).lastEventId)
          onChange({ seq: Number.isFinite(seq) && seq > 0 ? seq : null, kind: 'change' })
        })
        source.addEventListener('session', () => onChange({ seq: null, kind: 'session' }))
        source.onerror = () => {
          // 一度つながったあとの切断は EventSource の再接続に任せる
          if (!opened) fallback()
        }
      }

      return () => {
        stopped = true
        source?.close()
        if (timer) clearInterval(timer)
      }
    },
  }
}
