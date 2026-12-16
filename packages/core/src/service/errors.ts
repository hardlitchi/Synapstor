import { SynapstorError, type ValidationIssue } from '@synapstor/shared'
import type { ZodError, ZodTypeAny, z } from 'zod'

/**
 * サービス層が投げるエラーの組み立て。どれにも hint（次に何をすればよいか）を付ける。
 * hint は英語にしている: エージェントがそのまま読む文字列だから（画面の文言は日本語で別に持つ）。
 */

export function validationFailed(message: string, issues: ValidationIssue[], hint?: string): SynapstorError {
  return new SynapstorError(
    'VALIDATION_FAILED',
    message,
    hint ?? 'Fix the listed fields and retry. describe_schema lists kinds, limits and field rules.',
    { issues },
  )
}

export function issuesFromZod(error: ZodError, prefix = ''): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: [prefix, ...issue.path.map(String)].filter(Boolean).join('.') || '(root)',
    message: issue.message,
  }))
}

/** 入力を zod で検査し、落ちたら VALIDATION_FAILED にする。MCP / REST の層が先に検査していても二重に掛ける。 */
export function parseInput<S extends ZodTypeAny>(schema: S, input: unknown, label: string): z.infer<S> {
  const result = schema.safeParse(input)
  if (!result.success) throw validationFailed(`${label} の入力が不正です`, issuesFromZod(result.error))
  return result.data as z.infer<S>
}

export function notFound(what: string, ref: string, didYouMean: string[]): SynapstorError {
  return new SynapstorError(
    'NOT_FOUND',
    `${what}「${ref}」が見つかりません`,
    didYouMean.length > 0
      ? `Did you mean one of did_you_mean? Otherwise use search_index to find the right id or path.`
      : 'Use search_index to find the right id or path.',
    { did_you_mean: didYouMean },
  )
}

export function forbidden(message: string, hint: string): SynapstorError {
  return new SynapstorError('FORBIDDEN', message, hint)
}
