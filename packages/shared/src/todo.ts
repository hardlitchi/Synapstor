import { ACTOR_PATTERN, type Actor } from './actor.js'
import type { NodeMeta, NodeStatus } from './node.js'
import type { TaskLease } from './lease.js'
import { IMPORT_SOURCE_TAG } from './sharing.js'

/**
 * ダッシュボードの「ToDo」。kind task のうち、まだ終わっていないものを状況画面に並べる。
 *
 * 状態は新しい列を足さず、運用規約（/ops/agent-protocol）で既に使っているタグから読む:
 * `state:todo|doing|blocked|done`、`prio:p0-p3`、`project:<slug>`。エージェントは tags を
 * propose_mutation で書けるので、ツールを増やさずにどのベンダーからでも完了・保留を付けられる。
 * 人がやること（実機確認・設定の変更など）は `assignee:human`（人間共通）または
 * `assignee:human:<name>`（特定の人間宛て、decisions §30）で示す。「あなたの番」を承認待ちと
 * 並べて見せたいが、人の ToDo を表す既存の語が無かったため。
 *
 * 計算は core と Web の見本（mock）の両方で使うので、DB に依らない形でここに置く。
 */

export const TODO_STATES = ['blocked', 'doing', 'todo'] as const
export type TodoState = (typeof TODO_STATES)[number] | 'done'

/** 人がやる ToDo の印（チームの誰でもよい人間宛て）。 */
export const HUMAN_ASSIGNEE_TAG = 'assignee:human'
/** 特定の人間（`human:<name>`）宛ての ToDo の接頭辞。 */
export const HUMAN_ASSIGNEE_PREFIX = 'assignee:human:'

/**
 * 人の番の判断が「期限切れ」とみなされるまでの日数（decisions §58）。振り返り（KB の review-self-assessment §6
 * 「assignee:human のまま 7 日たったら決める」）から。自動で推奨案を採ることはせず、印を付けて目立たせるだけにする
 * （不可逆な判断を黙って進めないため）。
 */
export const DECISION_OVERDUE_DAYS = 7

/**
 * 人の番の task が期限を過ぎていれば、動いていない日数。そうでなければ null。
 * 優先度に依らない（p3 でも、人の判断で止まっていればエージェントは先へ進めない）。
 */
export function decisionOverdueDays(view: { for_human: boolean; state: TodoState; updated_at: string }, nowMs: number): number | null {
  if (!view.for_human || view.state === 'done') return null
  const days = Math.floor((nowMs - Date.parse(view.updated_at)) / (24 * 60 * 60 * 1000))
  return days >= DECISION_OVERDUE_DAYS ? days : null
}

/** 後で実施したいクイックメモの印。 */
export const QUICK_MEMO_TAG = 'quick-memo'

export interface TodoView {
  id: string
  path: string
  title: string | null
  tldr: string
  status: NodeStatus
  state: TodoState
  /** `prio:p0`〜`prio:p3` の p0〜p3。無ければ null。 */
  prio: string | null
  /** `project:<slug>` の slug。無ければ null。 */
  project: string | null
  /** `assignee:human` または `assignee:human:<name>` が付いている（人がやる）。 */
  for_human: boolean
  /** 特定の人間が指定されているときは `human:<name>`、共通（`assignee:human`）や未指定なら null。 */
  assignee?: Actor | null
  /** クイックメモ（quick-memo タグ付き）。 */
  is_quick_memo?: boolean
  /** いま担当しているエージェント（生きているリースの持ち主）。 */
  holder: TaskLease['actor'] | null
  updated_at: string
}

/** ダッシュボードの ToDo 欄。items は打ち切ることがあるので、件数は数えたものを別に返す。 */
export interface TodoSummary {
  items: TodoView[]
  /** 終わっていない task の総数（items が打ち切られても正しい数）。 */
  open: number
  blocked: number
  /** 人がやる task の数（viewer 指定時は「自分宛て + 人間共通」の数）。 */
  for_human: number
  /** 自分個人宛て（`assignee:human:<viewer>`）の数。 */
  for_viewer?: number
  /** 人間共通（`assignee:human`）の数。 */
  for_any_human?: number
  /**
   * 直近 7 日に終わった task（最大 5 件）。完了の累計は持たない: 引退（decisions §28）させるほど
   * 減り、そうでなければ増え続けるだけで、状況画面で次に何をするかを語らないため（2026-12-03 利用者の判断）。
   */
  recent_done: TodoView[]
}

const tagValue = (tags: string[], ns: string): string | null => {
  const tag = tags.find((t) => t.startsWith(`${ns}:`))
  return tag ? tag.slice(ns.length + 1) : null
}

/**
 * 人間宛ての `assignee:` タグを組み立てる。
 * 引数なし・`'human'` なら `'assignee:human'`、`'human:alice'` や `'alice'` なら `'assignee:human:alice'`。
 */
export function humanAssigneeTag(actorOrSlug?: string | null): string {
  if (!actorOrSlug || actorOrSlug === 'human') return HUMAN_ASSIGNEE_TAG
  const actor = actorOrSlug.startsWith('human:') ? actorOrSlug : `human:${actorOrSlug}`
  return `assignee:${actor}`
}

/** タグ配列から人間宛ての担当（共通か特定メンバーか）を読み取る。 */
export function parseHumanAssignee(tags: readonly string[]): { forHuman: boolean; assignee: Actor | null } {
  for (const tag of tags) {
    if (tag.startsWith(HUMAN_ASSIGNEE_PREFIX)) {
      const candidate = `human:${tag.slice(HUMAN_ASSIGNEE_PREFIX.length)}`
      if (ACTOR_PATTERN.test(candidate)) return { forHuman: true, assignee: candidate as Actor }
    }
  }
  if (tags.includes(HUMAN_ASSIGNEE_TAG)) return { forHuman: true, assignee: null }
  return { forHuman: false, assignee: null }
}

function normalizeViewerActor(viewer?: Actor | string | null): Actor | null {
  if (!viewer) return null
  const candidate = viewer.startsWith('human:') ? viewer : `human:${viewer}`
  return ACTOR_PATTERN.test(candidate) ? (candidate as Actor) : null
}

/**
 * 人間がやる ToDo のうち、指定した人間（`viewerActor`）の分＋人間共通（`assignee:human`）の分を返す。
 * `viewerActor` を省略した場合は、すべての人間宛て ToDo を返す。
 * 第 1 引数には `TodoView[]`、`TodoSummary`、または `listHumanTodos` メソッドを持つ `SynapstorCore` を渡せる。
 */
export function listHumanTodos(
  source: readonly TodoView[] | TodoSummary | { listHumanTodos(viewerActor?: Actor | string | null): TodoView[] },
  viewerActor?: Actor | string | null,
): TodoView[] {
  if (!Array.isArray(source)) {
    if ('listHumanTodos' in source && typeof source.listHumanTodos === 'function') {
      return source.listHumanTodos(viewerActor)
    }
    if ('items' in source && Array.isArray(source.items)) {
      return listHumanTodos(source.items, viewerActor)
    }
  }
  const views = source as readonly TodoView[]
  const viewer = normalizeViewerActor(viewerActor)
  return views.filter((v) => {
    if (!v.for_human) return false
    if (!viewer) return true
    return !v.assignee || v.assignee === viewer
  })
}

/**
 * task を ToDo として見せる形に。終わっている（`state:done`、または非推奨・保管済み）なら通常は null。
 * allowDone: true のときは終わったタスクも state: 'done' で返す。
 * 生きたリースがあれば、タグが todo のままでも「作業中」とみなす（claim してタグを書き忘れる
 * エージェントが多いので、リースのほうを信じる）。保留（blocked）はリースより優先する。
 */
export function toTodoView(node: NodeMeta, lease: TaskLease | null, options: { allowDone?: boolean } = {}): TodoView | null {
  if (node.kind !== 'task' || (node.status !== 'draft' && node.status !== 'active')) return null
  // 取り込んだ task は送り手の作業。受け手の ToDo には数えない（decisions §26。読み物としてはノードの一覧に残る）
  if (node.tags.includes(IMPORT_SOURCE_TAG)) return null
  const tagged = tagValue(node.tags, 'state')
  const { forHuman, assignee } = parseHumanAssignee(node.tags)
  if (tagged === 'done') {
    if (!options.allowDone) return null
    const prio = tagValue(node.tags, 'prio')
    return {
      id: node.id,
      path: node.path,
      title: node.title ?? null,
      tldr: node.tldr,
      status: node.status,
      state: 'done',
      prio: prio && /^p[0-3]$/.test(prio) ? prio : null,
      project: tagValue(node.tags, 'project'),
      for_human: forHuman,
      assignee,
      is_quick_memo: node.tags.includes(QUICK_MEMO_TAG),
      holder: null,
      updated_at: node.updated_at,
    }
  }
  const live = lease?.live ? lease : null
  const state: TodoState = tagged === 'blocked' ? 'blocked' : tagged === 'doing' || live ? 'doing' : 'todo'
  const prio = tagValue(node.tags, 'prio')
  return {
    id: node.id,
    path: node.path,
    title: node.title ?? null,
    tldr: node.tldr,
    status: node.status,
    state,
    prio: prio && /^p[0-3]$/.test(prio) ? prio : null,
    project: tagValue(node.tags, 'project'),
    for_human: forHuman,
    assignee,
    is_quick_memo: node.tags.includes(QUICK_MEMO_TAG),
    holder: live?.actor ?? null,
    updated_at: node.updated_at,
  }
}

/** 保留 → 作業中 → 未着手、同じ状態の中は人の番 → 優先度（無しは最後）→ 新しい順。 */
export function compareTodos(a: TodoView, b: TodoView): number {
  const indexA = TODO_STATES.indexOf(a.state as (typeof TODO_STATES)[number])
  const indexB = TODO_STATES.indexOf(b.state as (typeof TODO_STATES)[number])
  return (
    (indexA === -1 ? 99 : indexA) - (indexB === -1 ? 99 : indexB) ||
    Number(b.for_human) - Number(a.for_human) ||
    (a.prio ?? 'p9').localeCompare(b.prio ?? 'p9') ||
    b.updated_at.localeCompare(a.updated_at)
  )
}

/** 見せる件数の上限。スマホの 1 画面で追える量を超えたら打ち切り、件数だけ正しく出す。 */
export const TODO_DASHBOARD_LIMIT = 50

export function summarizeTodos(
  views: TodoView[],
  options: { open?: number; recent_done?: TodoView[]; viewer?: Actor | string | null } = {},
): TodoSummary {
  const sorted = [...views].sort(compareTodos)
  const viewer = normalizeViewerActor(options.viewer)
  const forAnyHuman = sorted.filter((v) => v.for_human && !v.assignee).length
  const forViewer = viewer ? sorted.filter((v) => v.for_human && v.assignee === viewer).length : 0
  const forHuman = viewer ? forViewer + forAnyHuman : sorted.filter((v) => v.for_human).length
  return {
    items: sorted.slice(0, TODO_DASHBOARD_LIMIT),
    // views は呼び出し側で打ち切られていることがあるので、数えた総数があればそちらを信じる
    open: Math.max(options.open ?? 0, sorted.length),
    blocked: sorted.filter((v) => v.state === 'blocked').length,
    for_human: forHuman,
    for_viewer: forViewer,
    for_any_human: forAnyHuman,
    recent_done: options.recent_done ?? [],
  }
}
