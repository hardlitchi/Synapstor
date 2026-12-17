/**
 * =============================================================================
 * ワイヤーフレームの記法（```wireframe）
 * =============================================================================
 * vellum 由来ではない、Synapstor で足した記法（decisions §25、adr 0015）。
 *
 * 1 行に部品 1 つ（`部品 ラベル 属性…`）、字下げで入れ子にする。生の HTML / SVG を書かせないのは、
 * 書き手がエージェント（信頼できない書き手）で、画面に流すマークアップを許すと
 * サニタイズの穴と画面全体の CSS 改ざんを抱えるため。ここで作るのは構造だけで、
 * Web が決まった部品で組み立てる（文字は補間だけで出す）。
 *
 * 文法を新しく覚えさせる量を減らすため、決めたのは「部品の名前」だけにしてある。
 * 知らない部品名も捨てずに汎用の箱として残し、warning で知らせる（書き込みは止めない。§16）。
 *
 * サーバー（唯一の書き手プロセス）でも走るので、後戻りする正規表現を使わず 1 行ずつ線形に読み、
 * 再帰もしない（深さはスタックで数える）。巨大な入力は上限で打ち切る。
 */

import type { FenceIssue } from './fences.js'

/** 上限。超えた分は描かずに issue にする。サーバーの validate と Web が同じ値を見る。 */
export const WIREFRAME_LIMITS = {
  /** フェンスの中身（UTF-16 の文字数で見る。本文全体は bodyMaxBytes が別に効く）。 */
  maxChars: 32 * 1024,
  maxParts: 500,
  maxDepth: 12,
  labelMaxChars: 200,
  lineMaxChars: 1000,
} as const

/** 子を持てる部品。 */
export const WIRE_CONTAINERS = [
  'screen', 'header', 'footer', 'nav', 'sidebar', 'main', 'section', 'form',
  'row', 'col', 'grid', 'card', 'list', 'item', 'tabs', 'modal', 'table',
] as const

/** 子を持たない部品。 */
export const WIRE_LEAVES = [
  'title', 'text', 'input', 'textarea', 'select', 'checkbox', 'radio', 'toggle',
  'button', 'link', 'image', 'icon', 'avatar', 'badge', 'divider', 'spacer', 'note', 'tab', 'tr',
] as const

export type WireKind = (typeof WIRE_CONTAINERS)[number] | (typeof WIRE_LEAVES)[number]

const CONTAINER_SET = new Set<string>(WIRE_CONTAINERS)
const LEAF_SET = new Set<string>(WIRE_LEAVES)

/**
 * 値を持たない属性。ラベルの途中に書いても属性として扱う（引用符で囲めばラベルの文字になる）。
 * 増やすと既存の図のラベルの語が属性に化けるので、足すときは慎重に。
 */
export const WIRE_FLAGS = ['primary', 'secondary', 'danger', 'disabled', 'checked', 'active', 'required'] as const

/** `key=value` の属性として受け付けるもの。知らない key は落として warning。 */
/** href は持たない（図の中の部品は押せない絵。行き先を書きたければ本文のリンクで）。 */
export const WIRE_KEYS = ['type', 'placeholder', 'value', 'device', 'cols', 'icon', 'badge'] as const

/** 画面の想定幅。全画面で開くときの設計幅に使う。 */
export const WIRE_DEVICES = ['mobile', 'tablet', 'desktop'] as const
export type WireDevice = (typeof WIRE_DEVICES)[number]

const FLAG_SET = new Set<string>(WIRE_FLAGS)
const KEY_SET = new Set<string>(WIRE_KEYS)

export interface WireNode {
  /** 部品名（小文字）。知らないものもそのまま入る（known が false）。 */
  kind: string
  known: boolean
  /** 表示する文字。table の行（tr）は `|` で区切ったセルの並び。 */
  label: string
  flags: string[]
  attrs: Record<string, string>
  children: WireNode[]
  /** フェンスの中での行（0 始まり）。 */
  line: number
}

export interface WireframeDoc {
  /** 一番上の部品。ふつうは screen 1 つ。 */
  roots: WireNode[]
  /** 行は 1 始まり（FenceIssue の約束）。 */
  issues: FenceIssue[]
  parts: number
  /** 上限で打ち切ったとき true。Web は描いたうえで「一部を省略」と出す。 */
  truncated: boolean
}

/** 空白で区切る。`"…"` の中の空白は区切らず、`\"` で引用符を書ける。1 文字ずつ見るので線形。 */
function tokenize(text: string): { value: string; quoted: boolean }[] {
  const tokens: { value: string; quoted: boolean }[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === ' ' || ch === '\t') {
      i += 1
      continue
    }
    let value = ''
    // 語の頭が引用符のときだけラベルの文字とみなす。key="value" は引用符が値の側に付く 1 語
    const quoted = ch === '"'
    while (i < text.length && text[i] !== ' ' && text[i] !== '\t') {
      if (text[i] === '"') {
        i += 1
        while (i < text.length && text[i] !== '"') {
          if (text[i] === '\\' && i + 1 < text.length) i += 1
          value += text[i]
          i += 1
        }
        i += 1 // 閉じ引用符（無ければ行末まで）
      } else {
        value += text[i]
        i += 1
      }
    }
    tokens.push({ value, quoted })
  }
  return tokens
}

const KIND_TOKEN = /^[a-z][a-z0-9-]{0,31}$/
const KEY_VALUE = /^([a-z]{1,16})=(.*)$/s

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 原文を部品の木にする。どんな入力でも投げない。 */
export function parseWireframe(source: string): WireframeDoc {
  const issues: FenceIssue[] = []
  const roots: WireNode[] = []
  let parts = 0
  let truncated = false

  let text = String(source ?? '').replace(/\r\n?/g, '\n')
  if (text.length > WIREFRAME_LIMITS.maxChars) {
    text = text.slice(0, WIREFRAME_LIMITS.maxChars)
    truncated = true
    issues.push({ severity: 'warning', message: `wireframe is longer than ${WIREFRAME_LIMITS.maxChars} chars; the rest is not shown` })
  }

  /** いま開いている親の列。indent はその部品の行の字下げ。 */
  const stack: { node: WireNode; indent: number }[] = []
  const lines = text.split('\n')
  let warnedTabs = false

  for (let index = 0; index < lines.length; index++) {
    let raw = lines[index]!
    if (raw.trim() === '') continue
    if (raw.length > WIREFRAME_LIMITS.lineMaxChars) {
      raw = raw.slice(0, WIREFRAME_LIMITS.lineMaxChars)
      issues.push({ severity: 'warning', line: index + 1, message: `line is longer than ${WIREFRAME_LIMITS.lineMaxChars} chars; cut` })
    }
    // タブは 2 空白として数える（混ざると字下げの深さが見た目とずれるので一度だけ知らせる）
    let indent = 0
    let at = 0
    while (at < raw.length && (raw[at] === ' ' || raw[at] === '\t')) {
      if (raw[at] === '\t') {
        indent += 2
        if (!warnedTabs) {
          warnedTabs = true
          issues.push({ severity: 'warning', line: index + 1, message: 'use spaces for indentation; a tab counts as 2 spaces' })
        }
      } else indent += 1
      at += 1
    }
    const content = raw.slice(at)
    if (content.startsWith('#')) continue

    if (parts >= WIREFRAME_LIMITS.maxParts) {
      if (!truncated) issues.push({ severity: 'warning', line: index + 1, message: `more than ${WIREFRAME_LIMITS.maxParts} parts; the rest is not shown` })
      truncated = true
      break
    }

    const tokens = tokenize(content)
    const head = tokens.shift()
    if (!head) continue
    const kindText = head.value.toLowerCase()
    if (head.quoted || !KIND_TOKEN.test(kindText)) {
      issues.push({ severity: 'warning', line: index + 1, message: `line must start with a part name such as screen, row, text, button (got "${clip(head.value, 30)}")` })
      continue
    }

    const known = CONTAINER_SET.has(kindText) || LEAF_SET.has(kindText)
    if (!known) issues.push({ severity: 'warning', line: index + 1, message: `unknown part "${kindText}"; drawn as a plain box` })

    const labelWords: string[] = []
    const flags: string[] = []
    const attrs: Record<string, string> = {}
    for (const token of tokens) {
      if (token.quoted) {
        labelWords.push(token.value)
        continue
      }
      if (FLAG_SET.has(token.value)) {
        if (!flags.includes(token.value)) flags.push(token.value)
        continue
      }
      const pair = KEY_VALUE.exec(token.value)
      if (pair) {
        const key = pair[1]!
        if (KEY_SET.has(key)) attrs[key] = clip(pair[2]!, WIREFRAME_LIMITS.labelMaxChars)
        else issues.push({ severity: 'warning', line: index + 1, message: `unknown attribute "${key}"; ignored` })
        continue
      }
      labelWords.push(token.value)
    }
    let label = labelWords.join(' ')
    if (label.length > WIREFRAME_LIMITS.labelMaxChars) {
      label = clip(label, WIREFRAME_LIMITS.labelMaxChars)
      issues.push({ severity: 'warning', line: index + 1, message: `label is longer than ${WIREFRAME_LIMITS.labelMaxChars} chars; cut` })
    }
    if (attrs.device !== undefined && !(WIRE_DEVICES as readonly string[]).includes(attrs.device)) {
      issues.push({ severity: 'warning', line: index + 1, message: `device must be ${WIRE_DEVICES.join(', ')}` })
      delete attrs.device
    }

    const node: WireNode = { kind: kindText, known, label, flags, attrs, children: [], line: index }

    // 字下げが同じか浅い親を閉じる。残った一番上が親
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
    const parent = stack[stack.length - 1]
    if (!parent) {
      if (indent > 0 && roots.length > 0) {
        issues.push({ severity: 'warning', line: index + 1, message: 'indented line has no parent above it' })
      }
      roots.push(node)
    } else if (LEAF_SET.has(parent.node.kind)) {
      issues.push({
        severity: 'warning',
        line: index + 1,
        message: `"${parent.node.kind}" cannot contain parts; "${kindText}" is not shown (indent it less, or wrap both in row/col)`,
      })
      continue
    } else if (stack.length >= WIREFRAME_LIMITS.maxDepth) {
      issues.push({ severity: 'warning', line: index + 1, message: `nested deeper than ${WIREFRAME_LIMITS.maxDepth}; not shown` })
      continue
    } else {
      parent.node.children.push(node)
    }
    parts += 1
    stack.push({ node, indent })
  }

  if (roots.length === 0) issues.push({ severity: 'warning', message: 'wireframe is empty; start with a line such as "screen Login device=mobile"' })
  return { roots, issues, parts, truncated }
}

/** 部品の木をたどる（深さ優先・行の順）。再帰しない。 */
export function walkWireframe(roots: WireNode[], visit: (node: WireNode, depth: number) => void): void {
  const stack: { node: WireNode; depth: number }[] = roots.map((node) => ({ node, depth: 0 })).reverse()
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!
    visit(node, depth)
    for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i]!, depth: depth + 1 })
  }
}

/** fetch_node の collapse_blocks 用の 1 行。例: `wireframe: ログイン (mobile, 11 parts: 2 input, 2 button)` */
export function summarizeWireframe(source: string): string {
  const doc = parseWireframe(source)
  const first = doc.roots[0]
  const counts = new Map<string, number>()
  walkWireframe(doc.roots, (node) => {
    if (CONTAINER_SET.has(node.kind) && node.kind !== 'table') return
    counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1)
  })
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([kind, n]) => `${n} ${kind}`)
  const title = first ? clip(first.label || first.kind, 40) : 'empty'
  const device = first?.attrs.device ? `${first.attrs.device}, ` : ''
  const screens = doc.roots.length > 1 ? `, ${doc.roots.length} screens` : ''
  return `wireframe: ${title} (${device}${doc.parts} parts${top.length > 0 ? `: ${top.join(', ')}` : ''}${screens})`
}

/**
 * エージェント向けの短い文法（英語）。describe_schema が記法の一覧と一緒に返す。
 * 読まずに書かれる前提で、ここに無い書き方をしても warning で 1 往復で直せるようにしてある。
 */
export const WIREFRAME_HINT = [
  'One part per line: `<part> [label] [flags] [key=value]`; indent children by 2 spaces; `#` starts a comment; quote labels that contain flag words ("primary").',
  `Containers: ${WIRE_CONTAINERS.join(' ')}. Leaves: ${WIRE_LEAVES.join(' ')}.`,
  `Flags: ${WIRE_FLAGS.join(' ')}. Keys: type= placeholder= value= device=mobile|tablet|desktop (on screen) cols= (grid) icon= badge=. Parts are drawn as a picture: no links, images or colors.`,
  'row lays children side by side (wraps on phones), col stacks them; table holds `tr a | b | c` lines (first is the header). One fence = one screen.',
].join(' ')
