import { ACTOR_PATTERN } from '@synapstor/shared'

/** URL の ?member= を読む。`human:<name>` の形でなければ絞り込みなしとして扱う（古い・手で直したリンクで画面を止めないため）。 */
export function memberFromQuery(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('human:') && ACTOR_PATTERN.test(value) ? value : null
}
