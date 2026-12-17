// 仕様の反映レベルと要件 ID（decisions §55）。core（書き込み時の warning・点検）と Web の見本が同じ判定を使うよう、DB に依らない純粋関数でここに置く。
// 仕様の正は Markdown のまま。形を与えるのは「要件 ID」と「受け入れ条件」の 2 つだけで、どこまで求めるかを反映レベルで案件ごとに変える。

/** off = 何も求めない（既定・今と同じ）、light = ID の書式と重複だけ、strict = 受け入れ条件と task の紐付けまで。 */
export const SPEC_LEVELS = ['off', 'light', 'strict'] as const
export type SpecLevel = (typeof SPEC_LEVELS)[number]

/** レベルを付けるタグの名前空間（`spec:strict`）。task・spec ノードに付ければ案件ごと、project ノードに付ければプロジェクトごと。 */
export const SPEC_TAG_PREFIX = 'spec:'
/** task が検証・実装する要件（`req:auth-12`。タグは小文字なので ID を小文字にして書く）。 */
export const REQ_TAG_PREFIX = 'req:'

/**
 * 要件 ID の形（`AUTH-12`、`REQ-001`）。パターンは固定にし、設定で正規表現を受けない（設定に書かれた正規表現での ReDoS を避けるため）。
 * 英大文字で始め、`-` の後ろは数字だけにして、`HTTP/2` や `UTF-8` のような語を拾いにくくする。
 */
export const REQUIREMENT_ID_SOURCE = '[A-Z][A-Z0-9]{1,15}-[0-9]{1,4}'
const ID = REQUIREMENT_ID_SOURCE
const HEADING_RE = new RegExp(`^(#{1,6})\\s+\\[?(${ID})\\]?(?=[\\s:：.)\\]]|$)`)
const LIST_RE = new RegExp(`^(\\s*)(?:[-*+]|\\d+[.)])\\s+(?:\\[[ xX]\\]\\s+)?(?:\\*\\*)?\\[?(${ID})\\]?(?:\\*\\*)?(?=[\\s:：.)]|$)`)
const ANY_HEADING_RE = /^(#{1,6})\s/
const LIST_ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/
const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/
/** 受け入れ条件の箇条書きの頭。`受け入れ:`・`AC:`・`Acceptance:`・`検証:`。 */
const ACCEPTANCE_RE = /^(?:\*\*)?(?:受け入れ(?:条件)?|検証|AC|Acceptance(?: criteria)?)(?:\*\*)?\s*[:：]/i
/** 受け入れ条件の見出し（`### 受け入れ条件`）。要件の節の下にあれば、その中身を受け入れ条件とみなす。 */
const ACCEPTANCE_HEADING_RE = /^#{1,6}\s+(?:受け入れ(?:条件)?|検証|Acceptance(?: criteria)?)\s*$/i
const GHERKIN_TAG_RE = new RegExp(`@(${ID})(?![A-Za-z0-9-])`, 'g')

export interface SpecRequirement {
  id: string
  /** 本文の行（0 始まり）。 */
  line: number
  /** 受け入れ条件があるか（節の中の ```gherkin、受け入れの箇条書き・見出し、または @ID の付いたシナリオ）。 */
  acceptance: boolean
  /** 子の要件を持つ見出し（グループ）。受け入れ条件は子に求め、グループ自身には求めない。 */
  group: boolean
}

/** 要件の書式の誤り（`- [AUTH-1]` のつもりの `- [auth-1]` など）。 */
export interface SpecMalformed {
  text: string
  line: number
}

export interface SpecExtract {
  requirements: SpecRequirement[]
  /** 同じノードの中で 2 度以上定義された ID。 */
  duplicates: string[]
  malformed: SpecMalformed[]
}

const MALFORMED_RE = /^(?:\s*(?:[-*+]|\d+[.)])\s+|#{1,6}\s+)\[([A-Za-z][A-Za-z0-9]{1,15}[-_][0-9]{1,4})\]/

interface Open {
  req: SpecRequirement
  /** 見出しなら # の数、箇条書きなら字下げ + 100（見出しより常に深い）。 */
  depth: number
  kind: 'heading' | 'list'
  hasChild: boolean
}

/**
 * 本文から要件を抜き出す。要件は「見出しの先頭」か「箇条書きの先頭」の ID だけ（文中の ID は参照とみなし、定義にしない）。
 * コードブロックの中は見ない（gherkin の @ID だけを拾う）。行数に線形。
 */
export function extractRequirements(body: string): SpecExtract {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const requirements: SpecRequirement[] = []
  const malformed: SpecMalformed[] = []
  const seen = new Map<string, number>()
  const duplicates = new Set<string>()
  const taggedInGherkin = new Set<string>()
  const stack: Open[] = []
  let fence: { marker: string; info: string } | null = null

  const markAcceptance = () => {
    const top = stack[stack.length - 1]
    if (top) top.req.acceptance = true
  }
  const define = (id: string, line: number, depth: number, kind: Open['kind']) => {
    const parent = stack[stack.length - 1]
    if (parent) parent.hasChild = true
    const req: SpecRequirement = { id, line, acceptance: false, group: false }
    requirements.push(req)
    seen.set(id, (seen.get(id) ?? 0) + 1)
    if ((seen.get(id) ?? 0) > 1) duplicates.add(id)
    stack.push({ req, depth, kind, hasChild: false })
  }
  const popTo = (depth: number) => {
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= depth) {
      const open = stack.pop()!
      if (open.hasChild && open.kind === 'heading') open.req.group = true
    }
  }

  lines.forEach((line, index) => {
    if (fence) {
      const close = line.trim()
      if (close.startsWith(fence.marker[0]!.repeat(fence.marker.length)) && close.replace(/[`~]/g, '') === '') {
        fence = null
        return
      }
      if (fence.info === 'gherkin') for (const m of line.matchAll(GHERKIN_TAG_RE)) taggedInGherkin.add(m[1]!)
      return
    }
    const fenceOpen = FENCE_RE.exec(line)
    if (fenceOpen) {
      fence = { marker: fenceOpen[1]!, info: (fenceOpen[2] ?? '').toLowerCase() }
      // 要件の節（または箇条書きの続き）の中の gherkin は、その要件の受け入れ条件
      if (fence.info === 'gherkin') markAcceptance()
      return
    }
    if (line.trim() === '') return

    const heading = ANY_HEADING_RE.exec(line)
    if (heading) {
      const depth = heading[1]!.length
      // 見出しは同じか浅い見出しの節と、すべての箇条書きを閉じる
      popTo(depth)
      const m = HEADING_RE.exec(line)
      if (m) {
        define(m[2]!, index, depth, 'heading')
        return
      }
      if (ACCEPTANCE_HEADING_RE.test(line)) {
        markAcceptance()
        return
      }
      if (MALFORMED_RE.test(line)) malformed.push({ text: line.trim().slice(0, 60), line: index })
      return
    }

    const item = LIST_ITEM_RE.exec(line)
    if (item) {
      const depth = 100 + item[1]!.replace(/\t/g, '    ').length
      // 同じか浅い字下げの箇条書きは前の箇条書きの要件を閉じる（見出しの要件は閉じない）
      while (stack.length > 0 && stack[stack.length - 1]!.kind === 'list' && stack[stack.length - 1]!.depth >= depth) popTo(stack[stack.length - 1]!.depth)
      const m = LIST_RE.exec(line)
      if (m) {
        define(m[2]!, index, depth, 'list')
        return
      }
      if (ACCEPTANCE_RE.test(item[2]!.trim())) {
        markAcceptance()
        return
      }
      if (MALFORMED_RE.test(line)) malformed.push({ text: line.trim().slice(0, 60), line: index })
      return
    }

    // 地の文（字下げの無い段落）は箇条書きの要件を閉じる。字下げされた行は箇条書きの続き
    if (!/^\s/.test(line)) {
      while (stack.length > 0 && stack[stack.length - 1]!.kind === 'list') popTo(stack[stack.length - 1]!.depth)
    }
    if (ACCEPTANCE_RE.test(line.trim())) markAcceptance()
  })
  popTo(0)

  for (const req of requirements) if (taggedInGherkin.has(req.id)) req.acceptance = true
  return { requirements, duplicates: [...duplicates], malformed }
}

/** タグの中のレベル（無い・知らない値なら null）。 */
export function specLevelOfTags(tags: readonly string[]): SpecLevel | null {
  for (const tag of tags) {
    if (!tag.startsWith(SPEC_TAG_PREFIX)) continue
    const value = tag.slice(SPEC_TAG_PREFIX.length)
    if ((SPEC_LEVELS as readonly string[]).includes(value)) return value as SpecLevel
  }
  return null
}

/**
 * レベルを決める。上が勝つ: ノードのタグ（案件・対応内容ごと）→ project ノードのタグ（プロジェクトごと）→ インスタンスの既定（`/ops/health`）→ off。
 * 祖先のパスはたどらない（どこで決まったかを 2 か所見れば分かるようにするため）。
 */
export function resolveSpecLevel(nodeTags: readonly string[], projectTags: readonly string[] | null, defaultLevel: SpecLevel | null): SpecLevel {
  return specLevelOfTags(nodeTags) ?? (projectTags ? specLevelOfTags(projectTags) : null) ?? defaultLevel ?? 'off'
}

/** 要件 ID を task のタグにした形（`AUTH-12` → `req:auth-12`）。 */
export function reqTagOf(id: string): string {
  return `${REQ_TAG_PREFIX}${id.toLowerCase()}`
}

export const SPEC_WRITE_CODES = ['SPEC_REQ_DUPLICATE', 'SPEC_REQ_MALFORMED', 'SPEC_REQ_NONE', 'SPEC_ACCEPTANCE_MISSING'] as const
export type SpecWriteCode = (typeof SPEC_WRITE_CODES)[number]

export interface SpecWriteWarning {
  severity: 'warning'
  code: SpecWriteCode
  message: string
  fix: string
}

/** 一覧を warning に出すときの上限。 */
const LIST_MAX = 10
function ids(list: readonly string[]): string {
  return list.length <= LIST_MAX ? list.join(', ') : `${list.slice(0, LIST_MAX).join(', ')}, …(+${list.length - LIST_MAX})`
}

/**
 * kind spec の書き込みに添える warning（英語。エージェントが読む）。拒否はしない: strict でも書き込みを止めると作業が詰まるため、
 * 門にしたいときは `synapstor health --fail-on warn` を PR の前に回す。
 */
export function checkSpecWrite(node: { kind: string; status: string; body: string }, level: SpecLevel): SpecWriteWarning[] {
  if (level === 'off' || node.kind !== 'spec' || node.status === 'archived' || node.status === 'deprecated') return []
  const out: SpecWriteWarning[] = []
  const w = (code: SpecWriteCode, message: string, fix: string) => out.push({ severity: 'warning', code, message, fix })
  const extract = extractRequirements(node.body)
  if (extract.duplicates.length > 0) w('SPEC_REQ_DUPLICATE', `requirement ids defined more than once: ${ids(extract.duplicates)}`, 'give each requirement its own id (ids are stable: do not renumber old ones)')
  if (extract.malformed.length > 0) {
    w('SPEC_REQ_MALFORMED', `requirement-like ids not in the form ${ID}: ${ids(extract.malformed.map((m) => m.text))}`, 'write ids as uppercase letters, "-", digits at the start of a heading or list item, e.g. "- AUTH-12: ..."')
  }
  if (level === 'strict') {
    if (extract.requirements.length === 0) {
      w('SPEC_REQ_NONE', `spec level is strict but no requirement ids were found`, 'start headings or list items with an id, e.g. "### AUTH-12 Login with passkey" (or lower the level with tag spec:light / spec:off)')
    } else {
      const missing = extract.requirements.filter((r) => !r.acceptance && !r.group).map((r) => r.id)
      if (missing.length > 0) {
        w('SPEC_ACCEPTANCE_MISSING', `requirements without acceptance criteria: ${ids(missing)}`, 'add a ```gherkin block or an "AC: ..." list item under each requirement, or tag a scenario with @<ID>')
      }
    }
  }
  return out
}
