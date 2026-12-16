// デザイン（decisions §42）の解決と CSS 変数の扱い（DOM に依らない部分）。
// 画面（stores/design.ts）と書き出し（share/exportHtml.ts）が同じ規則で引くため、ここに 1 つだけ置く。
import {
  DEFAULT_DESIGN_NAME,
  DESIGN_CSS_VARS,
  DESIGN_TAG_NS,
  designNameFromTags,
  designToCssVars,
  mergeDesigns,
  type Design,
  type DesignCssVar,
  type DesignView,
} from '@synapstor/shared'

export type DesignVars = Partial<Record<DesignCssVar, string>>

export interface ResolvedDesign {
  /** タグ `design:` に書かれていた値（タグが無ければ null）。名前規則に合わないものもそのまま（注記に出すため）。 */
  requested: string | null
  /** タグはあるが、名前規則に合わない・効くデザインが無い。既定で描いている。 */
  missing: boolean
  /** タグで選んで実際に効いているデザインの名前。 */
  applied: string | null
  /** 重ねた結果（default → ノードのデザイン）。 */
  design: Design
  vars: DesignVars
}

const EMPTY: Design = { version: 1 }

/**
 * ノードのタグから効くデザインを決める。重ね順は tokens.css → default → タグのデザイン（項目ごとの上書き）。
 * タグの値はパスに連結せず、一覧（GET /api/designs の active で検査済みのもの）の名前だけで引く。
 */
export function resolveDesign(designs: readonly DesignView[], tags: readonly string[]): ResolvedDesign {
  const byName = new Map(designs.map((view) => [view.name, view]))
  const base = byName.get(DEFAULT_DESIGN_NAME)?.design ?? EMPTY
  const prefix = `${DESIGN_TAG_NS}:`
  const raw = tags.find((tag) => tag.startsWith(prefix))
  const requested = raw === undefined ? null : raw.slice(prefix.length)
  const name = designNameFromTags(tags)
  const chosen = name !== null && name !== DEFAULT_DESIGN_NAME ? byName.get(name) : undefined
  // design:default は既定と同じなので「見つからない」にしない
  const missing = requested !== null && name !== DEFAULT_DESIGN_NAME && chosen === undefined
  const design = chosen ? mergeDesigns(base, chosen.design) : base
  return { requested, missing, applied: chosen ? chosen.name : null, design, vars: designToCssVars(design) }
}

/** スライドで効かせない変数。スライドは独自の大きさで組んでいるので、色と書体だけを当てる（大きさ・行間・余白ははみ出す）。 */
const SLIDE_SKIPPED: ReadonlySet<DesignCssVar> = new Set(['--design-body-size', '--design-body-leading', '--design-table-cell-padding'])

export function slideDesignVars(vars: DesignVars): DesignVars {
  return Object.fromEntries(Object.entries(vars).filter(([key]) => !SLIDE_SKIPPED.has(key as DesignCssVar))) as DesignVars
}

/** 紙の面（.sheet・スライドの台紙）に置く分。本文の外の余白まで紙の色にするためで、ほかの変数は .prose だけに置く。 */
export function paperVars(vars: DesignVars): DesignVars {
  return vars['--design-paper'] !== undefined ? { '--design-paper': vars['--design-paper'] } : {}
}

/**
 * style 属性に入れてよい値の文字。designToCssVars は #rrggbb・数値・tokens.css の var() しか返さないが、
 * 書き出しは送り手の手を離れるので、属性に入れる直前にもう一度文字の集合で確かめる（`;` `:` `"` `<` `url(` は通らない）。
 */
const SAFE_VALUE = /^[#a-zA-Z0-9.\-\s()]+$/

/** 書き出しの style 属性の中身（escape は呼び手）。変数名は対応表のものだけ、値は SAFE_VALUE に合うものだけ。 */
export function designStyleText(design: unknown, options: { slide?: boolean } = {}): string {
  const vars = designToCssVars(design)
  const picked = options.slide ? slideDesignVars(vars) : vars
  const allowed = new Set<string>(DESIGN_CSS_VARS)
  return Object.entries(picked)
    .filter(([key, value]) => allowed.has(key) && typeof value === 'string' && SAFE_VALUE.test(value) && !/url\s*\(/i.test(value))
    .map(([key, value]) => `${key}: ${value}`)
    .join('; ')
}
