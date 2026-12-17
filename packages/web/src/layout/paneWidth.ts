/**
 * ペインの幅を決める計算だけを集めたもの（DOM に触らない）。
 * ドラッグ・キー操作・保存値の読み戻しが同じ丸めかたをしないと、
 * 「キーで広げたら保存されず、読み直すと縮む」のような食い違いが出るため、ここにまとめる。
 */

export interface PaneLimits {
  min: number
  max: number
}

/** 範囲に収めて整数 px に丸める。小数のまま保存すると、読み戻すたびに 1px ずれて見えることがあるため。 */
export function clampWidth(width: number, { min, max }: PaneLimits): number {
  const hi = Math.max(min, max)
  return Math.round(Math.min(hi, Math.max(min, width)))
}

/**
 * 保存しておいた値を読む。壊れた値・範囲外の値は既定に戻すのではなく範囲に収める。
 * ただし数として読めないもの（空・手で書き換えた文字列）は既定（null は「CSS の既定に任せる」）にする。
 */
export function parseStoredWidth(raw: string | null, fallback: number | null, limits: PaneLimits): number | null {
  if (raw === null || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return clampWidth(n, limits)
}

/**
 * ドラッグ中の幅。
 * - direction: 右へ動かすと広がるペイン（左にあるもの）は 1、狭まるペイン（右にあるもの）は -1。
 * - scale: 中央寄せの器は左右に同じだけ広がるので、つまみの移動量の 2 倍が幅の変化になる。
 */
export function dragWidth(startWidth: number, deltaX: number, direction: 1 | -1, scale: number, limits: PaneLimits): number {
  return clampWidth(startWidth + deltaX * direction * scale, limits)
}

/** キー操作での刻み。Shift で大きく動かす（WAI-ARIA の window splitter の慣例どおり）。 */
export const KEY_STEP = 16
export const KEY_STEP_LARGE = 64

/**
 * キー 1 回ぶんの新しい幅。対象外のキーは null。
 * 矢印は「つまみが動く向き」で解釈する（右のペインで → を押すと、つまみが右に寄ってペインは狭まる）。
 */
export function keyWidth(current: number, key: string, shift: boolean, direction: 1 | -1, limits: PaneLimits): number | null {
  const step = shift ? KEY_STEP_LARGE : KEY_STEP
  switch (key) {
    case 'ArrowRight':
      return clampWidth(current + step * direction, limits)
    case 'ArrowLeft':
      return clampWidth(current - step * direction, limits)
    case 'Home':
      return clampWidth(limits.min, limits)
    case 'End':
      return clampWidth(limits.max, limits)
    default:
      return null
  }
}
