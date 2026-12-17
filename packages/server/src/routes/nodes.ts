// ノードの入口: 一覧・引き当て・木・作成・取得・変更の提案・保管・移動・復元・保護・完全な削除・担当の解放と、
// 保管・削除・更新の記録。/api の認証の後に載せる。業務の規則（ガバナンス・楽観ロック）はすべて core が持つ。
import { GetNodeQuery } from '@synapstor/shared'
import type { Hono } from 'hono'

import type { AppContext, AppEnv } from '../context.js'
import { isObject, parseQuery, readJson, requireHumanCookie, requireUlid } from './common.js'

export function mountNodes(app: Hono<AppEnv>, ctx: AppContext): void {
  const { core, recordAudit } = ctx
  app.get('/api/nodes', (c) => c.json(core.listNodes(c.get('auth').principal, c.req.query())))
  // :id より先に置く（後だと lookup が id として requireUlid に弾かれる）
  app.get('/api/nodes/lookup', (c) => c.json(core.lookupNodes(c.get('auth').principal, c.req.query())))
  app.get('/api/nodes/resolve', (c) => c.json(core.resolveNodePath(c.get('auth').principal, c.req.query())))
  app.get('/api/tree', (c) => c.json(core.listTree(c.get('auth').principal, c.req.query())))

  app.post('/api/nodes', async (c) => {
    const result = core.createNode(c.get('auth').principal, (await readJson(c)) as never)
    return c.json(result, 201)
  })

  app.post('/api/todos/quick', async (c) => {
    const result = core.createQuickTodo(c.get('auth').principal, (await readJson(c)) as never)
    return c.json(result, 201)
  })

  app.get('/api/nodes/:id', (c) => {
    const id = requireUlid(c.req.param('id'), 'ノード')
    const query = parseQuery(GetNodeQuery, c.req.query())
    return c.json(core.getNode(c.get('auth').principal, id, query.rev))
  })

  app.post('/api/nodes/:id/mutations', async (c) => {
    const id = requireUlid(c.req.param('id'), 'ノード')
    const body = (await readJson(c)) as Record<string, unknown>
    // ref は URL から。本文に ref が入っていても上書きする（別ノードへの書き込みに化けさせない）
    return c.json(core.proposeMutation(c.get('auth').principal, { ...(isObject(body) ? body : {}), ref: id } as never))
  })

  app.post('/api/nodes/:id/archive', async (c) => {
    const id = requireUlid(c.req.param('id'), 'ノード')
    const body = (await readJson(c)) as Record<string, unknown>
    return c.json(core.archiveNode(c.get('auth').principal, { ...(isObject(body) ? body : {}), ref: id } as never))
  })

  // まとめて移す（子のノードとリンクの書き換えを含む、decisions §31）。他人のノードの本文まで 1 操作で書き換えるので、
  // 「まとめる」（/api/similar/merge）と同じく人の Cookie だけ。人のトークンでも外からは使えない
  app.post('/api/nodes/:id/move', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const id = requireUlid(c.req.param('id'), 'ノード')
    const body = (await readJson(c)) as Record<string, unknown>
    return c.json(core.moveNode(auth.principal, id, (isObject(body) ? body : {}) as never))
  })

  // 保管（削除）の取り消し。承認と同じく人の Cookie だけ（decisions §7, §14）。消すのはエージェントにも
  // できるが、戻すかどうかは人が決める。人のトークンが漏れても、それだけで戻せないようにする
  app.post('/api/nodes/:id/restore', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth, { message: '保管済みのノードを戻すのは Web 画面からだけできます', hint: 'Open the Synapstor web UI and restore it there.' })
    const id = requireUlid(c.req.param('id'), 'ノード')
    const body = await readJson(c)
    return c.json(core.restoreNode(auth.principal, id, (isObject(body) ? body : {}) as never))
  })

  // 既にあるノードの保護を立てる・外す。承認・復元と同じく人の Cookie だけ（decisions §7）。保護は
  // エージェントの変更を人の承認の下に置くためのものなので、人のトークンが漏れても外せないようにする
  app.post('/api/nodes/:id/protect', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const id = requireUlid(c.req.param('id'), 'ノード')
    const body = await readJson(c)
    return c.json(core.setProtected(auth.principal, id, (isObject(body) ? body : {}) as never))
  })

  // 完全に消す（decisions §35）。戻せない操作なので、人の Cookie（Web）とチームのオーナーだけ（オーナーの確認は core）。
  // 人のトークンが漏れても消せないようにする。dry_run で影響を見せてから消す（書き込みの後始末は SAFE_METHODS の外なので共通の afterWrite）
  app.post('/api/nodes/:id/purge', async (c) => {
    const auth = c.get('auth')
    requireHumanCookie(auth)
    const id = requireUlid(c.req.param('id'), 'ノード')
    const body = await readJson(c)
    const result = core.purgeNode(auth.principal, id, (isObject(body) ? body : {}) as never)
    if (!result.dry_run) {
      // 墓標（purge_log）が正の記録。認証の記録にも残すのは、オーナーのセッションが盗まれたときに追えるように
      recordAudit(c, { kind: 'node.purge', outcome: 'ok', actor: auth.principal.actor, detail: `${result.plan.node.path} (${id})` })
    }
    return c.json(result)
  })
  app.get('/api/purge-log', (c) => c.json(core.listPurgeLog(c.get('auth').principal, c.req.query())))

  // 保管（削除）と復元の記録。誰が・いつ・なぜ消したか（戻したか）を新しい順に
  app.get('/api/archive-log', (c) => c.json(core.listArchiveLog(c.get('auth').principal, c.req.query())))
  // 最近の更新（decisions §34）。ノードごと／操作ごとに、新しい順
  app.get('/api/activity', (c) => c.json(core.listActivity(c.get('auth').principal, c.req.query())))

  // タスクの担当を外す。人（Cookie）なら誰の担当でも外せる（強制解放）。エージェントのトークンなら自分の担当だけ
  app.post('/api/nodes/:id/release', async (c) => {
    const id = requireUlid(c.req.param('id'), 'ノード')
    const body = (await readJson(c, true)) as Record<string, unknown>
    const reason = isObject(body) && typeof body.reason === 'string' ? body.reason : undefined
    return c.json(core.releaseTask(c.get('auth').principal, { ref: id, ...(reason !== undefined ? { reason } : {}) }))
  })
}
